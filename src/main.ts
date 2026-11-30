import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve, win32 } from 'node:path';
import { isSea } from 'node:sea';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import {
  abortableSleep,
  consoleLogger,
  createServerClient,
  createServerLoop,
} from './agent';
import { agentTarget, buildInfo } from './build-info';
import { rconAccessList } from './access';
import {
  agentHomeVariable,
  agentLocations,
  loadServers,
  parseAgentConfig,
  readAgentConfig,
  serverPanel,
  type ServerConfig,
} from './config';
import {
  discoverServers,
  printablePath,
  readDiscoveryFile,
  writeDiscoveryFile,
  type DiscoveredInstance,
} from './discovery';
import { enroll, type EnrollOutcome } from './enroll';
import { AgentError, errorMessage, redact } from './errors';
import {
  harmlessCommand,
  privilegeProblem,
  privilegedExitCode,
  processPrivileged,
  trustedCopy,
} from './privilege';
import { agentProfileId } from './protocol';
import {
  bohemiaHostLocations,
  createBattlEyeProfile,
} from './profiles/battleye';
import type { Prompt } from './host-setup';
import { holdReforgerProfile } from './profile-lock';
import { createSquadFamilyProfile } from './profiles/squad-family';
import { createRustProfile } from './profiles/rust';
import { createZomboidProfile } from './profiles/project-zomboid';
import type { ProfileHandler } from './profiles/types';
import { createWardogsProfile } from './profiles/wardogs';
import {
  abandonFailedUpdate,
  createUpdater,
  detectLayout,
  fetchUpdate,
  restartExitCode,
  selectVersion,
  supervise,
  supervisedVariable,
  updateKeysFor,
  type UpdateLayout,
} from './update';

/** The command that exchanges a one-time code. install.sh and the installer call it. */
const setupCommand = 'enroll';

const usage = `Usage: warguardian-agent <command>

Commands:
  run [--config FILE] [--env-file FILE]... [--server ID] [--skip-profile PROFILE]...
  ${setupCommand} CODE|--code-stdin [--panel URL] [--config FILE] [--instance ID] [--discovered FILE] [--json]
  discover [--json] [--output FILE]
  access [--config FILE]
  config [--config FILE]
  setup [CODE] [--server ID] [--answers FILE] [--save-answers FILE] [--defaults] [--no-editor]
  version [--json]

Every command accepts --home DIR: one folder for the settings and the state.
`;

/**
 * `run` found no server to start. The shared systemd unit does not restart
 * on this code (`RestartPreventExitStatus=78`).
 */
export const notConfiguredExitCode = 78;

async function createHandler(
  server: ServerConfig,
  locations: { configFile: string; stateDirectory: string },
): Promise<ProfileHandler> {
  const tools = ('tools' in server ? server.tools : undefined) ?? {
    server: true,
    mods: true,
  };
  const host =
    tools.server || tools.mods
      ? { host: bohemiaHostLocations(server.serverId, locations), tools }
      : {};
  switch (server.profile) {
    case 'wardogs':
      return createWardogsProfile(server);
    case 'battleye':
      return createBattlEyeProfile(server, host);
    case 'squad-family':
      return createSquadFamilyProfile(server);
    case 'rust':
      return createRustProfile(server, host);
    case 'project-zomboid':
      return createZomboidProfile(server, {
        host: bohemiaHostLocations(server.serverId, locations),
      });
    case 'arma-reforger': {
      const { createReforgerProfile } =
        await import('./profiles/arma-reforger');
      return createReforgerProfile(server);
    }
  }
}

/** Arguments after the executable, for both `node bundle.cjs` and the single executable. */
function userArguments(): string[] {
  return process.argv.slice(2);
}

/**
 * Hold a kernel lock on the Reforger profile for the life of the process:
 * on Linux by replacing it with `flock`, on Windows with a named pipe. The
 * game keeps running if the agent stops.
 */
async function lockReforgerProfile(
  server: Extract<ServerConfig, { profile: 'arma-reforger' }>,
  args: string[],
): Promise<void> {
  if (args.includes('--host-lock-held')) return;
  if (!server.host) return;
  if (process.platform === 'win32') {
    await holdReforgerProfile(server.host.profile);
    return;
  }
  if (typeof process.execve !== 'function')
    throw new AgentError(
      400,
      'unsupported',
      'Arma Reforger host management needs Node.js with execve.',
    );
  const script = isSea() ? [] : [process.argv[1]!];
  process.execve(
    '/usr/bin/flock',
    [
      '/usr/bin/flock',
      '--nonblock',
      '--no-fork',
      `${resolve(server.host.profile)}.warguardian.lock`,
      process.execPath,
      ...script,
      ...args,
      '--host-lock-held',
    ],
    process.env,
  );
  throw new AgentError(
    409,
    'locked',
    'The Arma Reforger profile lock could not be acquired.',
  );
}

/** Secret values from the environment, removed from logged errors. */
function environmentSecrets(): string[] {
  return Object.entries(process.env)
    .filter(
      ([name, value]) => /(?:PASSWORD|TOKEN|SECRET|KEY)$/.test(name) && value,
    )
    .map(([, value]) => value!);
}

/**
 * A pending update that cannot start its servers returns to the previous
 * version at once. Failures before the updater starts, such as arguments or
 * a configuration this version cannot read, or no server to run, would
 * otherwise repeat on every restart, or stop the service, without a rollback.
 */
async function abandonUpdate(
  reason: string,
  layout: UpdateLayout | null,
): Promise<boolean> {
  if (!layout || !updateKeysFor(buildInfo)) return false;
  try {
    return await abandonFailedUpdate({
      layout,
      stateDirectory: agentLocations().stateDirectory,
      running: buildInfo.version,
      log: (message) => {
        consoleLogger.error(reason);
        consoleLogger.error(message);
      },
    });
  } catch {
    return false;
  }
}

/** The layout of a `--home` install, or null without `--home`. */
function homeLayout(): UpdateLayout | null {
  if (!process.env[agentHomeVariable]?.trim()) return null;
  const { configFile, stateDirectory } = agentLocations();
  return {
    kind: 'home',
    root: dirname(configFile),
    version: buildInfo.version,
    stateDirectory,
    windows: process.platform === 'win32',
  };
}

/**
 * The layout this process updates. With `--home` only a child of the parent
 * process updates itself, because the parent starts the next version.
 */
function currentLayout(): UpdateLayout | null {
  const home = homeLayout();
  if (home) return process.env[supervisedVariable] ? home : null;
  return detectLayout(process.execPath, process.platform);
}

/** True when `run --home` stays as the parent that starts each version. */
function supervisesHome(): boolean {
  return (
    !process.env[supervisedVariable] && isSea() && !!updateKeysFor(buildInfo)
  );
}

/**
 * `run --home`: start the selected version, or this copy, as a child and
 * start the next one after each update. A stop signal goes to the child.
 */
async function runHome(args: string[], layout: UpdateLayout): Promise<number> {
  const windows = process.platform === 'win32';
  let child: ChildProcess | undefined;
  let stopping = false;
  let version = buildInfo.version;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // A terminal sends Ctrl+C to the child as well. On Windows it always does.
    if (!windows) child?.kill('SIGTERM');
  };
  const signals = ['SIGINT', 'SIGTERM', ...(windows ? ['SIGBREAK'] : [])];
  for (const signal of signals) process.on(signal, stop);
  try {
    return await supervise({
      select: async () => {
        const selected = await selectVersion({
          root: layout.root,
          stateDirectory: agentLocations().stateDirectory,
          installed: buildInfo.version,
          windows,
        });
        version = selected?.version ?? buildInfo.version;
        return selected?.binary ?? process.execPath;
      },
      start: (binary) =>
        new Promise<number>((resolve, reject) => {
          child = spawn(binary, ['run', ...args], {
            stdio: 'inherit',
            windowsHide: true,
            env: { ...process.env, [supervisedVariable]: '1' },
          });
          child.once('exit', (code) => resolve(code ?? (stopping ? 0 : 1)));
          child.once('error', reject);
          if (stopping && !windows) child.kill('SIGTERM');
        }),
      failed: async (binary, error) => {
        consoleLogger.error(
          `Version ${version} could not start: ${errorMessage(error, 'unknown error')}`,
        );
        if (binary === process.execPath) return false;
        return abandonFailedUpdate({
          layout,
          stateDirectory: agentLocations().stateDirectory,
          running: version,
          log: (message) => consoleLogger.error(message),
        }).catch(() => false);
      },
      log: (message) => consoleLogger.error(message),
      stopping: () => stopping,
    });
  } finally {
    for (const signal of signals) process.removeListener(signal, stop);
  }
}

async function run(args: string[], layout = currentLayout()): Promise<number> {
  const home = homeLayout();
  if (home && supervisesHome()) return runHome(args, home);
  let code: number;
  try {
    code = await runServers(args, layout);
  } catch (error) {
    const reason = redact(
      errorMessage(error, 'The agent could not start.'),
      environmentSecrets(),
    );
    if (await abandonUpdate(reason, layout)) return restartExitCode;
    throw error;
  }
  if (
    code === notConfiguredExitCode &&
    (await abandonUpdate('No server runs in this version.', layout))
  )
    return restartExitCode;
  return code;
}

/**
 * Windows: WinSW starts the installed executable in the program folder with
 * `service`. It runs the version self-update selected, from `versions`, or
 * itself. Only the installer writes the program folder and the WinSW
 * configuration.
 */
async function serviceCommand(args: string[]): Promise<number> {
  if (process.platform !== 'win32')
    throw new AgentError(
      400,
      'unsupported',
      'The service command runs on Windows.',
    );
  const { stateDirectory } = agentLocations();
  if (detectLayout(process.execPath, 'win32', stateDirectory)) return run(args);
  const root = win32.dirname(process.execPath);
  const installed: UpdateLayout = {
    kind: 'windows',
    root,
    version: buildInfo.version,
    stateDirectory,
  };
  const selected = await selectVersion({
    root,
    stateDirectory,
    installed: buildInfo.version,
  });
  if (!selected) return run(args, installed);
  // WinSW sends Ctrl+C to the whole console on stop. The selected version
  // handles it, and this process reports its exit code.
  const ignore = () => undefined;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const)
    process.on(signal, ignore);
  try {
    return await new Promise<number>((resolve) => {
      const child = spawn(selected.binary, ['run', ...args], {
        stdio: 'inherit',
        windowsHide: true,
      });
      child.once('exit', (code) => resolve(code ?? 1));
      child.once('error', (error) => {
        consoleLogger.error(
          `Version ${selected.version} could not start: ${errorMessage(error, 'unknown error')}`,
        );
        void abandonUpdate(`Version ${selected.version} could not start.`, {
          ...installed,
          version: selected.version,
        }).then((returned) => resolve(returned ? restartExitCode : 1));
      });
    });
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const)
      process.removeListener(signal, ignore);
  }
}

async function runServers(
  args: string[],
  layout: UpdateLayout | null,
): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      'env-file': { type: 'string', multiple: true },
      server: { type: 'string' },
      'skip-profile': { type: 'string', multiple: true },
      'host-lock-held': { type: 'boolean' },
    },
    allowPositionals: false,
  });
  const skipped = new Set<string>();
  for (const profile of values['skip-profile'] ?? []) {
    if (!agentProfileId.safeParse(profile).success)
      throw new AgentError(
        400,
        'not-configured',
        `Unknown profile: ${profile}.`,
      );
    skipped.add(profile);
  }
  const locations = agentLocations();
  const { config } = await loadServers({
    configFile: values.config ?? locations.configFile,
    configExplicit: !!values.config,
    envFiles: values['env-file'] ?? [],
    env: process.env,
  });
  const configured = values.server
    ? config.servers.filter((server) => server.serverId === values.server)
    : config.servers;
  const selected = configured.filter((server) => !skipped.has(server.profile));
  if (!selected.length) {
    consoleLogger.error(
      values.server && !configured.length
        ? `Server ${values.server} is not configured.`
        : configured.length
          ? 'No server runs in this service. Arma Reforger servers run in their own service.'
          : `No server is set up. Run: warguardian-agent ${setupCommand} WG-XXXXX-XXXXX`,
    );
    return notConfiguredExitCode;
  }
  const reforger = selected.filter(
    (server) => server.profile === 'arma-reforger',
  );
  if (reforger.length && selected.length > 1)
    throw new AgentError(
      400,
      'not-configured',
      'Run each Arma Reforger server in its own service with --server ID.',
    );
  if (reforger[0]?.profile === 'arma-reforger')
    await lockReforgerProfile(reforger[0], ['run', ...args]);

  const controller = new AbortController();
  let exitCode = 0;
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const target = agentTarget();
  // Self-update runs only with both pinned keys: the panel's manifest key
  // and the offline release key that signs each build.
  const keys = updateKeysFor(buildInfo);
  let updater: ReturnType<typeof createUpdater> | null = null;
  if (layout && target && keys && config.update.enabled) {
    updater = createUpdater({
      layout,
      stateDirectory: locations.stateDirectory,
      running: buildInfo.version,
      target,
      panel: serverPanel(config, selected[0]!),
      keys,
      log: (message) => consoleLogger.info(message),
      restart: () => {
        exitCode = restartExitCode;
        controller.abort();
      },
    });
    if (!(await updater.start())) return restartExitCode;
  }

  const handlers: ProfileHandler[] = [];
  const loops: Promise<void>[] = [];
  for (const server of selected) {
    let handler: ProfileHandler;
    try {
      handler = await createHandler(server, {
        configFile: values.config ?? locations.configFile,
        stateDirectory: locations.stateDirectory,
      });
    } catch (error) {
      consoleLogger.error(
        `${server.serverId}: ${errorMessage(error, 'the profile could not start')}`,
      );
      continue;
    }
    handlers.push(handler);
    handler.start();
    const loop = createServerLoop({
      serverId: server.serverId,
      client: createServerClient(
        serverPanel(config, server),
        server.serverId,
        server.secret,
        { version: buildInfo.version },
      ),
      handler,
      secrets: () => [server.secret],
      onHealthy: () => void updater?.healthy().catch(() => undefined),
    });
    loops.push(loop.run(controller.signal));
  }
  if (!loops.length)
    throw new AgentError(
      400,
      'not-configured',
      'No server profile could start.',
    );
  consoleLogger.info(
    `WarGuardian Agent ${buildInfo.version} started for ${handlers.length} server(s). No inbound listener is open.`,
  );

  // Without a service to restart it, the Agent does not replace itself. It
  // checks the signed release list and says when a newer version exists.
  if (!updater && target && keys && config.update.enabled) {
    const panel = serverPanel(config, selected[0]!);
    void (async () => {
      let announced = '';
      let wait = 5 * 60_000 + Math.floor(Math.random() * 60_000);
      while (!controller.signal.aborted) {
        await abortableSleep(wait, controller.signal);
        if (controller.signal.aborted) break;
        try {
          const newer = await fetchUpdate({
            panel,
            target,
            running: buildInfo.version,
            keys,
          });
          if (newer && newer.version !== announced) {
            announced = newer.version;
            consoleLogger.info(
              `WarGuardian Agent ${newer.version} is available. This copy is ${buildInfo.version} and does not update itself. Run the installer again to update it.`,
            );
          }
        } catch {
          // The next check tries again.
        }
        wait = 6 * 3_600_000 + Math.floor(Math.random() * 600_000);
      }
    })();
  }

  if (updater) {
    const scheduled = updater;
    void (async () => {
      let wait = 5 * 60_000 + Math.floor(Math.random() * 60_000);
      while (!controller.signal.aborted) {
        await abortableSleep(wait, controller.signal);
        if (controller.signal.aborted) break;
        try {
          await scheduled.check();
        } catch (error) {
          consoleLogger.error(
            `Update check failed: ${errorMessage(error, 'unknown error')}`,
          );
        }
        wait = 6 * 3_600_000 + Math.floor(Math.random() * 600_000);
      }
    })();
  }

  await Promise.all(loops);
  updater?.close();
  await Promise.allSettled(handlers.map((handler) => handler.close()));
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  consoleLogger.info('WarGuardian Agent stopped.');
  return exitCode;
}

/**
 * The first line of stdin, so the code never appears in a process list.
 * At most 256 characters are read.
 */
export async function readSetupCode(
  stream: NodeJS.ReadableStream,
): Promise<string> {
  let text = '';
  for await (const chunk of stream) {
    text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    if (text.includes('\n') || text.length > 256) break;
  }
  return (text.split(/\r?\n/, 1)[0] ?? '').trim().slice(0, 256);
}

/** The local paths of the RCON files set up for the server, for the operator. */
function setupPaths(outcome: EnrollOutcome): string[] {
  return outcome.paths.map(({ label, path }) => `${label}: ${path}`);
}

async function enrollCommand(args: string[], io: MainOptions): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      panel: { type: 'string' },
      config: { type: 'string' },
      instance: { type: 'string' },
      discovered: { type: 'string' },
      json: { type: 'boolean' },
      'code-stdin': { type: 'boolean' },
    },
    allowPositionals: true,
  });
  if (positionals.length !== (values['code-stdin'] ? 0 : 1))
    throw new AgentError(400, 'invalid-code', 'Pass one setup code.');
  const code = values['code-stdin']
    ? await readSetupCode(io.stdin ?? process.stdin)
    : positionals[0]!;
  const locations = agentLocations();
  const panel = values.panel ?? (buildInfo.panel || undefined);
  const outcome = await enroll({
    code,
    configFile: values.config ?? locations.configFile,
    stateDirectory: locations.stateDirectory,
    ...(panel ? { panel } : {}),
    ...(values.instance ? { instance: values.instance } : {}),
    ...(values.discovered
      ? { discovered: await readDiscoveryFile(values.discovered) }
      : {}),
    version: buildInfo.version,
  });
  if (values.json) {
    // One line for install.sh. It holds no secret and no local path.
    console.log(
      JSON.stringify({
        serverId: outcome.serverId,
        profile: outcome.profile,
        missing: outcome.missing,
        serviceServers: outcome.serviceServers,
        ...(outcome.instance ? { instance: outcome.instance } : {}),
      }),
    );
    for (const line of setupPaths(outcome)) console.error(line);
    if (outcome.problem) console.error(outcome.problem);
    return 0;
  }
  console.log(`Set up ${outcome.serverId} (${outcome.profile}).`);
  for (const line of setupPaths(outcome)) console.log(line);
  if (outcome.missing.length)
    console.log(
      `Set ${outcome.missing.join(', ')} for ${outcome.serverId} in the agent configuration.`,
    );
  if (outcome.problem) console.log(outcome.problem);
  return 0;
}

async function discoverCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { json: { type: 'boolean' }, output: { type: 'string' } },
  });
  const found = await discoverServers();
  if (values.output) {
    // install.sh runs this as root, then passes the file to `enroll` and
    // grants the service account read access to the files printed here for
    // the server that `enroll` set up, once it has checked each file against
    // the game process: one `<id> <process ID> <file>` line per file.
    await writeDiscoveryFile(values.output, found);
    for (const item of found) console.error(describe(item));
    for (const item of found)
      for (const file of item.rconFiles ?? [])
        if (printablePath(file))
          console.log(`${item.id} ${item.pid ?? 0} ${file}`);
    return 0;
  }
  if (values.json) {
    console.log(
      JSON.stringify(
        found.map((item) => ({
          id: item.id,
          rconConfigured: item.rconConfigured,
          ...item.summary,
        })),
      ),
    );
    return 0;
  }
  if (!found.length) console.log('No supported game server is running.');
  for (const item of found) console.log(describe(item));
  return 0;
}

/** One line about a discovered server, for the operator. */
function describe(item: DiscoveredInstance): string {
  return [
    item.id,
    item.summary.gameId,
    `rcon port ${item.summary.rconPort ?? 'not found'}`,
    item.rconConfigured ? 'password found' : 'password not found',
    ...(item.problem ? [item.problem] : []),
  ].join('  ');
}

/**
 * The game files the configured servers read, one `file <path>` or
 * `folder <path>` line each. The Windows installer grants the service
 * account read access to exactly these.
 */
async function accessCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { config: { type: 'string' } },
  });
  const config =
    (await readAgentConfig(values.config ?? agentLocations().configFile)) ??
    parseAgentConfig({});
  for (const entry of await rconAccessList(config))
    console.log(`${entry.kind} ${entry.path}`);
  return 0;
}

async function exists(path: string): Promise<boolean> {
  return fs.access(path).then(
    () => true,
    () => false,
  );
}

/**
 * Where the Agent keeps its files and what is on for each server. Local
 * output only: it prints paths and no secret.
 */
async function configCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { config: { type: 'string' } },
  });
  const locations = agentLocations();
  const configFile = values.config ?? locations.configFile;
  const config = await readAgentConfig(configFile);
  const home = homeLayout();
  const layout = home
    ? supervisesHome()
      ? home
      : currentLayout()
    : detectLayout(process.execPath, process.platform);
  const updates =
    config && !config.update.enabled
      ? 'off (update.enabled is false)'
      : layout && updateKeysFor(buildInfo)
        ? home
          ? `on (new versions go to ${join(home.root, 'versions')})`
          : 'on'
        : 'notice only (this copy does not update itself)';
  const rows: [string, string][] = [
    ['Version', buildInfo.version],
    ['Settings', `${configFile}${config ? '' : ' (not found)'}`],
    ['State', locations.stateDirectory],
    ['WarGuardian', config?.panel ?? 'not set'],
    ['Updates', updates],
  ];
  for (const [name, value] of rows) console.log(`${name.padEnd(12)}${value}`);
  if (!config?.servers.length) {
    console.log(
      `No server is set up. Run: warguardian-agent ${setupCommand} --code-stdin`,
    );
    return 0;
  }
  for (const server of config.servers) {
    const game = 'game' in server ? server.game : server.profile;
    let tools = '';
    if (server.profile === 'battleye' || server.profile === 'rust') {
      const { settingsFile } = bohemiaHostLocations(server.serverId, {
        configFile,
        stateDirectory: locations.stateDirectory,
      });
      const on = server.tools ?? { server: true, mods: true };
      const file = await exists(settingsFile);
      const state = (group: 'server' | 'mods') =>
        !on[group] ? 'off' : file ? 'on' : 'off (no host settings file)';
      tools = `server tools ${state('server')}  mod tools ${state('mods')}  ${settingsFile}`;
    }
    console.log([server.serverId, game, tools].filter(Boolean).join('  '));
  }
  return 0;
}

/** Asks on the terminal. The answer to a hidden question is not shown. */
function terminalPrompt(): {
  prompt: Prompt;
  hidden: Prompt;
  /** Runs an editor on the terminal while the questions wait. */
  edit: (command: string, args: string[]) => Promise<void>;
  close: () => void;
} {
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const lines = createInterface({
    input: process.stdin,
    output,
    terminal: process.stdin.isTTY === true,
  });
  const closed = new Promise<never>((_resolve, reject) =>
    lines.once('close', () =>
      reject(new AgentError(400, 'not-configured', 'Setup was stopped.')),
    ),
  );
  closed.catch(() => undefined);
  const prompt: Prompt = (question) =>
    Promise.race([lines.question(question), closed]);
  return {
    prompt,
    hidden: async (question) => {
      process.stdout.write(question);
      muted = true;
      try {
        return await prompt('');
      } finally {
        muted = false;
        process.stdout.write('\n');
      }
    },
    edit: async (command, args) => {
      const raw = process.stdin.isTTY === true && process.stdin.isRaw;
      if (raw) process.stdin.setRawMode(false);
      lines.pause();
      try {
        const result = spawnSync(command, args, {
          stdio: 'inherit',
          windowsHide: false,
        });
        if (result.error || result.status !== 0)
          throw new AgentError(
            400,
            'not-configured',
            'The editor could not be started. Run setup with --no-editor.',
          );
      } finally {
        if (raw) process.stdin.setRawMode(true);
        lines.resume();
      }
    },
    close: () => {
      lines.close();
      // On Windows a console read can outlive the questions and keep the
      // process running after setup has finished.
      process.stdin.pause();
      process.stdin.unref?.();
    },
  };
}

/**
 * `setup`: the guided setup. It sets up a server with a code when none is
 * set up or a code is given, then walks through the game host tools of the
 * server: the server tools, the mod tools and each value of the host
 * settings file. `--answers FILE` takes the answers from a file instead, and
 * `--defaults` leaves both groups of tools off, so no question is asked.
 * `--save-answers FILE` writes the answers for use on other hosts.
 * `--ask-only` asks and saves the answers without changing this host.
 */
async function setupGuide(args: string[], io: MainOptions): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      panel: { type: 'string' },
      config: { type: 'string' },
      instance: { type: 'string' },
      discovered: { type: 'string' },
      server: { type: 'string' },
      answers: { type: 'string' },
      'save-answers': { type: 'string' },
      'ask-only': { type: 'boolean' },
      defaults: { type: 'boolean' },
      'code-stdin': { type: 'boolean' },
      'no-editor': { type: 'boolean' },
      profile: { type: 'string' },
      current: { type: 'string' },
    },
    allowPositionals: true,
  });
  if (positionals.length > 1)
    throw new AgentError(400, 'invalid-code', 'Pass one setup code.');
  const {
    applyHostSetup,
    askHostSetup,
    findEditor,
    hostProfileOf,
    readHostSetupAnswers,
    savedHostSettings,
  } = await import('./host-setup');
  const interactive =
    io.prompt !== undefined ||
    (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const write = (line: string) => console.log(line);
  const terminal = io.prompt
    ? { prompt: io.prompt, hidden: io.prompt, close: () => undefined }
    : interactive && !values.answers && !values.defaults
      ? terminalPrompt()
      : null;
  // The host settings file opens in an editor when the terminal has one.
  const found =
    terminal && 'edit' in terminal && !values['no-editor']
      ? await findEditor()
      : null;
  const editing = (draftFile: string) =>
    found && terminal && 'edit' in terminal
      ? {
          draftFile,
          editor: {
            name: found.name,
            open: (file: string) =>
              terminal.edit(found.command, [...found.args, file]),
          },
        }
      : {};
  try {
    const discovered = values.discovered
      ? await readDiscoveryFile(values.discovered)
      : await discoverServers();

    // Questions only, for an installer that applies the answers as another account.
    if (values['ask-only']) {
      if (!terminal || !values['save-answers'])
        throw new AgentError(
          400,
          'not-configured',
          'Use --ask-only in a terminal with --save-answers FILE.',
        );
      const instance = discovered.find((item) => item.id === values.instance);
      const profile =
        values.profile === 'battleye' || values.profile === 'rust'
          ? values.profile
          : instance?.profile === 'battleye' || instance?.profile === 'rust'
            ? instance.profile
            : null;
      if (!profile)
        throw new AgentError(
          400,
          'not-configured',
          'The game host tools exist for Arma 3, DayZ and Rust servers.',
        );
      const answers = await askHostSetup({
        prompt: terminal.prompt,
        write,
        profile,
        found: {
          ...instance?.host,
          ...(values.current ? await savedHostSettings(values.current) : {}),
        },
        ...editing(`${values['save-answers']}.edit.json`),
      });
      await fs.writeFile(
        values['save-answers'],
        `${JSON.stringify(answers, null, 2)}\n`,
        { mode: 0o600 },
      );
      return 0;
    }

    // Read first, so a file that cannot be used stops setup before any change.
    const fileAnswers = values.answers
      ? await readHostSetupAnswers(values.answers)
      : null;
    const locations = agentLocations();
    const configFile = values.config ?? locations.configFile;
    let config = await readAgentConfig(configFile);
    let serverId = values.server;
    write(`WarGuardian Agent ${buildInfo.version} setup`);
    write(`Settings: ${configFile}`);

    // A server is set up with a code when none is, or when a code is given.
    const codeGiven = values['code-stdin'] || positionals.length === 1;
    if (codeGiven || (!config?.servers.length && !serverId)) {
      let panel = values.panel ?? config?.panel ?? (buildInfo.panel || '');
      let code = positionals[0];
      if (values['code-stdin'])
        code = await readSetupCode(io.stdin ?? process.stdin);
      if (!code) {
        if (!terminal)
          throw new AgentError(
            400,
            'invalid-code',
            'Pass the setup code: --code-stdin, or run setup in a terminal.',
          );
        write('');
        write('Connect this host');
        if (!panel) panel = 'https://warguardian.app';
        const typed = (
          await terminal.prompt(`  WarGuardian address [${panel}]: `)
        ).trim();
        if (typed) panel = typed;
        code = (
          await terminal.hidden('  Setup code from the setup card (hidden): ')
        ).trim();
      }
      const outcome = await enroll({
        code,
        configFile,
        stateDirectory: locations.stateDirectory,
        ...(panel ? { panel } : {}),
        ...(values.instance ? { instance: values.instance } : {}),
        discovered,
        version: buildInfo.version,
      });
      serverId = outcome.serverId;
      write(`  Set up ${outcome.serverId} (${outcome.profile}).`);
      for (const line of setupPaths(outcome)) write(`  ${line}`);
      if (outcome.missing.length)
        write(
          `  Add ${outcome.missing.join(', ')} for ${outcome.serverId} in ${configFile}.`,
        );
      if (outcome.problem) write(`  ${outcome.problem}`);
      config = await readAgentConfig(configFile);
    }
    if (!config?.servers.length)
      throw new AgentError(400, 'not-configured', 'No server is set up.');

    const candidates = config.servers.filter(
      (server) =>
        hostProfileOf(server) && (!serverId || server.serverId === serverId),
    );
    if (!candidates.length) {
      write('This server has no game host tools. Setup is complete.');
      return 0;
    }
    let server = candidates[0]!;
    if (candidates.length > 1) {
      if (!terminal)
        throw new AgentError(
          400,
          'not-configured',
          'Several servers are set up. Pass --server ID.',
        );
      write('');
      candidates.forEach((item, index) =>
        write(`  ${index + 1}. ${item.serverId}`),
      );
      for (;;) {
        const picked = Number(
          (await terminal.prompt('  Which server? [1]: ')).trim() || '1',
        );
        if (Number.isInteger(picked) && candidates[picked - 1]) {
          server = candidates[picked - 1]!;
          break;
        }
      }
    }
    const profile = hostProfileOf(server)!;
    const { settingsFile } = bohemiaHostLocations(server.serverId, {
      configFile,
      stateDirectory: locations.stateDirectory,
    });
    const answers = fileAnswers
      ? fileAnswers
      : terminal
        ? await askHostSetup({
            prompt: terminal.prompt,
            write,
            profile,
            found: {
              ...discovered.find((item) => item.id === server.instance)?.host,
              ...(await savedHostSettings(settingsFile)),
            },
            ...('tools' in server && server.tools
              ? { current: server.tools }
              : {}),
            ...editing(`${settingsFile}.edit.json`),
          })
        : { v: 1 as const, serverTools: false, modTools: false };
    const outcome = await applyHostSetup({
      config,
      configFile,
      stateDirectory: locations.stateDirectory,
      serverId: server.serverId,
      answers,
      discovered,
    });
    if (values['save-answers'])
      await fs.writeFile(
        values['save-answers'],
        `${JSON.stringify(answers, null, 2)}\n`,
        { mode: 0o600 },
      );
    write('');
    write(`${outcome.serverId}`);
    write(`  Server tools: ${outcome.tools.server ? 'on' : 'off'}`);
    write(`  Mod tools: ${outcome.tools.mods ? 'on' : 'off'}`);
    if (outcome.file)
      write(
        `  Host settings: ${outcome.file}${outcome.written ? ' (written)' : ''}`,
      );
    write('Restart the Agent to use these settings.');
    return 0;
  } finally {
    terminal?.close();
  }
}

/**
 * `--home DIR` anywhere on the command line, moved to the environment so
 * that a version this process starts keeps it.
 */
export function takeHome(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): string[] {
  const index = argv.indexOf('--home');
  if (index < 0) return argv;
  const value = argv[index + 1];
  if (!value || value.startsWith('--'))
    throw new AgentError(400, 'not-configured', 'Pass a folder after --home.');
  env[agentHomeVariable] = value;
  return [...argv.slice(0, index), ...argv.slice(index + 2)];
}

function versionCommand(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: { json: { type: 'boolean' } },
  });
  if (values.json)
    console.log(
      JSON.stringify({ version: buildInfo.version, target: agentTarget() }),
    );
  else console.log(`WarGuardian Agent ${buildInfo.version}`);
  return 0;
}

/** The executable, and the bundle when Node.js runs one, may run privileged. */
async function runningCopyTrusted(): Promise<boolean> {
  if (!(await trustedCopy(process.execPath))) return false;
  if (isSea()) return true;
  return !!process.argv[1] && trustedCopy(process.argv[1]);
}

export type MainOptions = {
  stdin?: NodeJS.ReadableStream;
  /** Answers the questions of `setup`, in place of the terminal. */
  prompt?: (question: string) => Promise<string>;
  /** True when this process runs as root or an elevated administrator. */
  privileged?: () => Promise<boolean>;
  /** True when this copy of the agent may run privileged commands. */
  trusted?: () => Promise<boolean>;
};

export async function main(
  input: string[] = userArguments(),
  io: MainOptions = {},
): Promise<number> {
  const argv = takeHome(input);
  const [command, ...rest] = argv;
  // A privileged run would follow files the service account controls.
  if (
    !harmlessCommand(command) &&
    (await (io.privileged ?? (() => processPrivileged()))())
  ) {
    const problem = privilegeProblem({
      platform: process.platform,
      command,
      trusted: await (io.trusted ?? runningCopyTrusted)(),
      questionsOnly: command === 'setup' && rest.includes('--ask-only'),
    });
    if (problem) {
      console.error(problem);
      return privilegedExitCode;
    }
  }
  switch (command) {
    case undefined:
    case 'run':
      return run(command === undefined ? [] : rest);
    case 'service':
      return serviceCommand(rest);
    case setupCommand:
      return enrollCommand(rest, io);
    case 'discover':
      return discoverCommand(rest);
    case 'access':
      return accessCommand(rest);
    case 'config':
      return configCommand(rest);
    case 'setup':
      return setupGuide(rest, io);
    case 'version':
    case '--version':
      return versionCommand(rest);
    case 'help':
    case '--help':
      console.log(usage);
      return 0;
    default:
      if (command.startsWith('--')) return run(argv);
      console.error(usage);
      return 2;
  }
}

/** Entry point of the bundle and the single executable. */
export function start(): void {
  main().then(
    (code) => {
      process.exitCode = code;
      // A Windows console can stall the end of the process after setup has
      // run an editor, so the process ends at once there.
      if (
        code === restartExitCode ||
        (process.platform === 'win32' && process.stdin.isTTY === true)
      )
        process.exit(code);
    },
    (error) => {
      console.error(
        `WarGuardian Agent: ${redact(errorMessage(error, 'could not start'), environmentSecrets())}`,
      );
      process.exitCode = 1;
    },
  );
}
