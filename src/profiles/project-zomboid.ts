import { join } from 'node:path';
import {
  zomboidHostResources,
  type ZomboidHostResource,
} from '../../vendor/games/zomboid-host';
import type { ZomboidServerConfig } from '../config';
import { AgentError } from '../errors';
import { ReplyMissing, gameUnavailable } from '../games/battleye-session';
import { checkedPassword, rconHost, readText } from '../games/game-config';
import {
  SourceRconSession,
  type SourceRconSessionOptions,
} from '../games/source-rcon';
import {
  zomboidIniValue,
  zomboidLine,
  zomboidPlayerListed,
  zomboidProtectedOption,
  zomboidQuit,
  zomboidReadCommands,
  zomboidSave,
} from '../games/zomboid-commands';
import type { ZomboidHostController } from '../games/zomboid-host';
import {
  nativeFeedLineMaxChars,
  nativePaths,
  parseNativeOperation,
  zomboidOperation,
  type AgentCommand,
  type NativeEventFeed,
  type NativeIdentityFeed,
  type NativeOperationResult,
  type ZomboidOperation,
} from '../protocol';
import { EventBuffer, cursorOf } from './events';
import { followNewestLog } from './log-tail';
import {
  errorResponse,
  jsonResponse,
  replyMissing,
  unsupportedRoute,
  type CommandResponse,
  type ProfileHandler,
} from './types';

/** Where the host settings and state of one server live. */
export type ZomboidHostLocations = {
  settingsFile: string;
  stateDirectory: string;
};

export type ZomboidProfileOptions = {
  /** Game host management. Without it, host routes are unsupported. */
  host?: ZomboidHostLocations;
  session?: Omit<SourceRconSessionOptions, 'endpoint' | 'onMessage'>;
  reconnectMs?: number;
  /** How often the log files are read for new lines. */
  logIntervalMs?: number;
};

const hostPrefix = '/native/v1/host/';
const hostCommandPath = '/native/v1/host/command';

/**
 * The log files that hold the connections, the chat and the kills. A
 * server start begins new files, named by its time and one of these kinds.
 */
export const zomboidLogKinds = ['user', 'chat', 'pvp'] as const;

function invalidOperation(): AgentError {
  return new AgentError(
    400,
    'invalid-operation',
    'The operation is not valid for this server.',
  );
}

/**
 * One log line as a feed line: JSON with the kind of the file and the line.
 * A line too long for the feed is left out, because a cut line would be
 * read as another event.
 */
export function zomboidFeedLine(
  kind: (typeof zomboidLogKinds)[number],
  line: string,
): string | null {
  const text = JSON.stringify({ k: kind, l: line });
  return text.length <= nativeFeedLineMaxChars ? text : null;
}

/**
 * Project Zomboid over one local Source RCON connection, and its log files.
 * The Agent builds every console line from a typed operation and never
 * takes a raw command. A kick reads the player list in the same connection
 * first. The server prints no chat and no events on its console, so the
 * Agent reads the new lines of its log files and serves them as the event
 * feed.
 */
export function createZomboidProfile(
  server: ZomboidServerConfig,
  options: ZomboidProfileOptions = {},
): ProfileHandler {
  const events = new EventBuffer<{ at: number; text: string }>({
    maxItems: 2_000,
    maxBytes: 2 * 1024 * 1024,
  });
  let password = '';
  let settings: ReturnType<typeof readSettings> | null = null;

  /** The host settings, read once. Null without a host or a file. */
  function readSettings() {
    const locations = options.host;
    return (async () => {
      if (!locations) return null;
      const { readZomboidHostSettings } = await import('../games/zomboid-host');
      return readZomboidHostSettings(locations.settingsFile);
    })();
  }
  const hostSettings = () => {
    settings ??= readSettings();
    settings.catch(() => {
      settings = null;
    });
    return settings;
  };

  async function endpoint() {
    let configured: string | null = null;
    let port: number | undefined = server.rconPort;
    if (!server.rconPassword || !port) {
      // The server `.ini`: the one this entry names, or the one of the host
      // settings.
      const found = server.serverConfig
        ? null
        : await hostSettings().catch(() => null);
      const file =
        server.serverConfig ??
        (found
          ? join(found.dataDirectory, 'Server', `${found.serverName}.ini`)
          : null);
      if (file) {
        const text = await readText(file);
        configured = zomboidIniValue(text, 'RCONPassword');
        const listed = Number(zomboidIniValue(text, 'RCONPort'));
        if (
          !port &&
          Number.isSafeInteger(listed) &&
          listed > 0 &&
          listed < 65_536
        )
          port = listed;
      }
    }
    if (!port)
      throw new AgentError(
        503,
        'not-configured',
        'Set rconPort for this server.',
      );
    password = checkedPassword(server.rconPassword ?? configured ?? undefined);
    return { host: rconHost(server.rconHost, undefined), port, password };
  }

  const session = new SourceRconSession({ ...options.session, endpoint });
  let reconnect: NodeJS.Timeout | undefined;
  let host: Promise<ZomboidHostController> | null = null;
  let followers: { close(): void }[] = [];

  /** Send one line in a fresh look at the connection. Use inside `exclusive`. */
  async function command(line: string) {
    return session.commandInSession(line, await session.connectInSession());
  }

  /**
   * A read. When the connection turns out to be dead, the Agent connects
   * again once and repeats the read, which changes nothing on the server.
   */
  async function readLive(line: string): Promise<string> {
    try {
      return await command(line);
    } catch (error) {
      if (!(error instanceof ReplyMissing)) throw error;
    }
    try {
      return await command(line);
    } catch (error) {
      if (error instanceof ReplyMissing) throw gameUnavailable();
      throw error;
    }
  }

  /** Send a change. A missing reply is reported, never sent again. */
  async function send(line: string): Promise<NativeOperationResult> {
    try {
      return { outcome: 'sent', reply: await command(line) };
    } catch (error) {
      if (error instanceof ReplyMissing) throw replyMissing();
      throw error;
    }
  }

  /** The host controller, created on first use from the settings file. */
  function hostController(): Promise<ZomboidHostController> {
    const locations = options.host;
    if (!locations)
      throw new AgentError(503, 'not-configured', 'Host settings missing.');
    host ??= (async () => {
      const { createZomboidHostController } =
        await import('../games/zomboid-host');
      const found = await hostSettings();
      if (!found)
        throw new AgentError(503, 'not-configured', 'Host settings missing.');
      return createZomboidHostController({
        serverId: server.serverId,
        settings: found,
        settingsFile: locations.settingsFile,
        stateDirectory: locations.stateDirectory,
        save: () =>
          session.exclusive(async () => {
            await command(zomboidSave);
          }),
        // The server writes the world to disk, then ends itself.
        quit: () =>
          session.exclusive(async () => {
            await command(zomboidSave).catch(() => undefined);
            await command(zomboidQuit).catch(() => undefined);
          }),
        externalRunning: () => session.connected,
      });
    })();
    host.catch(() => {
      host = null;
    });
    return host;
  }

  function run(op: ZomboidOperation): Promise<NativeOperationResult> {
    switch (op.op) {
      case 'players':
      case 'options': {
        const line = zomboidReadCommands[op.op];
        return session.exclusive(async () => ({
          outcome: 'read' as const,
          reply: await readLive(line),
          observedAt: Date.now(),
        }));
      }
      case 'kickUser': {
        const line = zomboidLine(op);
        return session.exclusive(async (): Promise<NativeOperationResult> => {
          const roster = await readLive(zomboidReadCommands.players);
          if (!zomboidPlayerListed(roster, op.user))
            return { outcome: 'target-changed' };
          return send(line);
        });
      }
      case 'setOption': {
        // A changed RCON password or port cuts this connection.
        if (zomboidProtectedOption.test(op.key)) throw invalidOperation();
        const line = zomboidLine(op);
        return session.exclusive(() => send(line));
      }
      default: {
        const line = zomboidLine(op);
        return session.exclusive(() => send(line));
      }
    }
  }

  /** Follow the newest log file of each kind in the data folder. */
  async function followLogs() {
    const found = await hostSettings().catch(() => null);
    if (!found) return;
    followers = zomboidLogKinds.map((kind) =>
      followNewestLog({
        directory: join(found.dataDirectory, 'Logs'),
        extension: `_${kind}.txt`,
        intervalMs: options.logIntervalMs ?? 5_000,
        onLine: (line) => {
          const text = line ? zomboidFeedLine(kind, line) : null;
          if (text) events.push({ at: Date.now(), text });
        },
      }),
    );
  }

  return {
    profile: 'project-zomboid',
    secrets: () => (password ? [password] : []),
    start() {
      const attempt = () => {
        if (!session.connected)
          void session
            .exclusive(() => session.connectInSession())
            .catch(() => undefined);
      };
      attempt();
      // The host controller watches for a crash from the start.
      if (options.host) {
        void Promise.resolve()
          .then(hostController)
          .catch(() => undefined);
        void followLogs().catch(() => undefined);
      }
      reconnect = setInterval(attempt, options.reconnectMs ?? 15_000);
      reconnect.unref();
    },
    async close() {
      clearInterval(reconnect);
      for (const follower of followers) follower.close();
      session.close();
      if (host)
        await host.then(
          (controller) => controller.close(),
          () => undefined,
        );
    },
    async handle(agentCommand: AgentCommand): Promise<CommandResponse> {
      const path = agentCommand.path.split('?')[0];
      try {
        if (
          agentCommand.method === 'POST' &&
          agentCommand.path === nativePaths.op
        ) {
          const op = parseNativeOperation(zomboidOperation, agentCommand.body);
          if (!op) throw invalidOperation();
          return jsonResponse(200, await run(op));
        }
        if (agentCommand.method === 'GET' && path === nativePaths.events) {
          const page = events.read(cursorOf(agentCommand.path));
          return jsonResponse(200, {
            cursor: page.cursor,
            lines: page.items,
            dropped: page.dropped,
          } satisfies NativeEventFeed);
        }
        if (path?.startsWith(hostPrefix)) {
          const resource = path.slice(hostPrefix.length);
          if (
            agentCommand.method === 'POST' &&
            agentCommand.path === hostCommandPath
          ) {
            let body: unknown;
            try {
              body = JSON.parse(agentCommand.body ?? '');
            } catch {
              throw invalidOperation();
            }
            return jsonResponse(
              200,
              await (await hostController()).execute(body),
            );
          }
          if (
            agentCommand.method === 'GET' &&
            (zomboidHostResources as readonly string[]).includes(resource)
          )
            return jsonResponse(
              200,
              await (
                await hostController()
              ).read(
                resource as ZomboidHostResource,
                new URLSearchParams(agentCommand.path.split('?')[1] ?? ''),
              ),
            );
          return unsupportedRoute();
        }
        if (agentCommand.method === 'GET' && path === nativePaths.identity) {
          // The Steam ID of an account comes with its connection line in
          // the event feed.
          return jsonResponse(200, {
            cursor: events.stream,
            entries: [],
            dropped: 0,
          } satisfies NativeIdentityFeed);
        }
        return unsupportedRoute();
      } catch (error) {
        return errorResponse(error);
      }
    },
  };
}
