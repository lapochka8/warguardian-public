import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { loadavg } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { z } from 'zod';
import {
  bohemiaConfigMaxBytes,
  type BohemiaHostBackups,
  type BohemiaHostConfig,
  type BohemiaHostLogs,
  type BohemiaJob,
} from '../../vendor/games/bohemia-host';
import {
  nativeUpdateBranches,
  type NativeUpdateBranch,
} from '../../vendor/games/native-host';
import {
  zomboidAgentActions,
  zomboidAgentResources,
  zomboidHostCommand,
  zomboidLogPageMax,
  zomboidSecretPlaceholder,
  type ZomboidHostCommand,
  type ZomboidHostMemory,
  type ZomboidHostReceipt,
  type ZomboidHostResource,
  type ZomboidHostStatus,
  type ZomboidWipeKind,
} from '../../vendor/games/zomboid-host';
import {
  setZomboidJavaModsAllowed,
  setZomboidLoader,
  setZomboidMemoryMb,
  zomboidJavaModsAllowed,
  zomboidLaunch,
  zomboidLaunchFile,
  zomboidLaunchFileMaxBytes,
  zomboidLoaderEnabled,
  zomboidMemoryMb,
} from '../../vendor/games/zomboid-java';
import { absolutePath } from '../config';
import { AgentError } from '../errors';
import { nodeBohemiaSystem, type BohemiaHostSystem } from './bohemia-host';

/**
 * The Project Zomboid game host on the machine of the WarGuardian Agent:
 * start and stop, the SteamCMD update, the server `.ini`, the memory limit,
 * logs, backups of the whole save and wipes. Every path comes from the
 * settings file of the server and from fixed names. Every process argument
 * is built here. No shell runs.
 *
 * The Agent starts Java itself with what the launch file of the game names,
 * so the process it watches is the game server and not a launcher. An
 * update and a wipe stop the server first, and start it again when it ran.
 * A server this Agent did not start is never stopped by it.
 */

/** The Steam app of the Project Zomboid dedicated server. */
export const zomboidServerAppId = 380870;

/** The Steam branch name of each update branch. */
const steamBranch: Record<NativeUpdateBranch, string> = {
  stable: 'public',
  unstable: 'unstable',
};

/** Names the Agent sets itself, refused in `launchArguments`. */
const managedArguments = new Set(['-servername', '-cachedir', '-statistic']);

/**
 * One extra launch parameter after the main class: `-port 16261` or
 * `-nosteam`. The name and its value are passed as two arguments, never
 * through a shell.
 */
const launchArgument = z
  .string()
  .regex(
    /^-[A-Za-z][A-Za-z0-9_.-]{0,60}(?: [^\r\n"]{1,512})?$/,
    'Use -name value or -name.',
  )
  .refine(
    (value) => !managedArguments.has(value.split(/[ =]/)[0]!.toLowerCase()),
    'The Agent sets the server name and the data folder itself.',
  );

/** Version 1 of the host settings file. Unknown keys are ignored. */
export const zomboidHostSettings = z.object({
  v: z.literal(1).default(1),
  /** The game installation, which holds `ProjectZomboid64.json`. */
  serverDirectory: absolutePath,
  /** The data folder of the server, usually named `Zomboid`. */
  dataDirectory: absolutePath,
  /** `-servername`: the name of the `.ini` and of the world. */
  serverName: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .default('servertest'),
  steamcmd: absolutePath.optional(),
  /** The branch an update installs. */
  branch: z.enum(nativeUpdateBranches).default('stable'),
  launchArguments: z.array(launchArgument).max(40).default([]),
  /** Start the server again when it ends without a stop from WarGuardian. */
  autoRestart: z.boolean().default(false),
});
export type ZomboidHostSettings = z.output<typeof zomboidHostSettings>;

const job = z.object({
  id: z.string().max(80),
  action: z.string().max(40),
  state: z.enum(['running', 'succeeded', 'failed', 'unknown']),
  message: z.string().max(400),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().nullable(),
});

/** Version 1 of the host state file. Every field has a default. */
export const zomboidHostState = z.object({
  v: z.literal(1).default(1),
  pid: z.number().int().positive().nullable().default(null),
  startedAt: z.number().int().nonnegative().nullable().default(null),
  job: job.nullable().default(null),
  history: z.array(job).max(20).default([]),
  /** The server was started here and not stopped since. */
  wanted: z.boolean().default(false),
  /** When the server was started again after it ended by itself. */
  restarts: z.array(z.number().int().nonnegative()).max(10).default([]),
});
export type ZomboidHostState = z.output<typeof zomboidHostState>;

const stopWaitMs = 90_000;
const terminateWaitMs = 15_000;
const startCheckMs = 20_000;
const updateTimeoutMs = 60 * 60_000;
/** A save holds one small file per map area, so the file limit is high. */
const backupLimitBytes = 8 * 1_073_741_824;
const backupLimitFiles = 400_000;
const backupKeep = 10;
const logFileLimit = 50;
const previousEnding = '.wg-previous';
/** The character files a map wipe keeps. */
const playerFiles = ['players.db', 'players.db-journal'];
const logName = /^[A-Za-z0-9_. -]{1,160}\.txt$/;
const consoleLog = 'server-console.txt';

const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const fail = (message: string, status = 409) =>
  new AgentError(status, 'host-refused', message);

/** The lines of the server `.ini` whose value never reaches the panel. */
const secretLine =
  /^([ \t]*(RCONPassword|Password|DiscordToken)[ \t]*=)([^\r\n]*)$/gm;

/** The config with each stored secret replaced, and the secrets by key. */
export function redactZomboidConfig(text: string): {
  text: string;
  secrets: Map<string, string>;
} {
  const secrets = new Map<string, string>();
  const redacted = text.replace(
    secretLine,
    (match, head: string, key: string, value: string) => {
      if (!value.trim()) return match;
      secrets.set(key, value);
      return `${head}${zomboidSecretPlaceholder}`;
    },
  );
  return { text: redacted, secrets };
}

/** Put each stored secret back where the editor kept the placeholder. */
export function restoreZomboidConfig(
  edited: string,
  secrets: ReadonlyMap<string, string>,
) {
  return edited.replace(
    secretLine,
    (match, head: string, key: string, value: string) => {
      if (value.trim() !== zomboidSecretPlaceholder) return match;
      const secret = secrets.get(key);
      if (secret === undefined) throw fail(`Enter a value for ${key}.`, 400);
      return `${head}${secret}`;
    },
  );
}

async function exists(path: string) {
  try {
    await fs.lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeAtomic(path: string, data: string | Buffer) {
  const temporary = `${path}.wg-${randomUUID()}.tmp`;
  await fs.writeFile(temporary, data, { mode: 0o600 });
  await fs.rename(temporary, path);
}

type Options = {
  serverId: string;
  settings: ZomboidHostSettings;
  /** Where the settings came from, so a new update branch can be saved. */
  settingsFile?: string;
  stateDirectory: string;
  system?: BohemiaHostSystem;
  startCheckMs?: number;
  stopWaitMs?: number;
  /** Ask the running server to write the world to disk, over its console. */
  save?: () => Promise<void>;
  /** Ask the running server to save and quit, over its console. */
  quit?: () => Promise<void>;
  /** A game server answers on this server's RCON port, started by anyone. */
  externalRunning?: () => boolean;
};

/** Reads the settings file. Null when there is none. */
export async function readZomboidHostSettings(
  file: string,
): Promise<ZomboidHostSettings | null> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const parsed = zomboidHostSettings.safeParse(value);
  if (!parsed.success)
    throw new AgentError(
      503,
      'not-configured',
      'The host settings file is not valid.',
    );
  return parsed.data;
}

export async function createZomboidHostController(options: Options) {
  const system = options.system ?? nodeBohemiaSystem;
  let settings = options.settings;
  const directory = options.stateDirectory;
  const stateFile = join(directory, 'state.json');
  const backupDirectory = join(directory, 'backups');
  await fs.mkdir(backupDirectory, { recursive: true, mode: 0o700 });
  const name = settings.serverName;
  const data = settings.dataDirectory;
  const launchFile = join(settings.serverDirectory, zomboidLaunchFile);
  const configFile = join(data, 'Server', `${name}.ini`);
  const worlds = join(data, 'Saves', 'Multiplayer');
  const world = join(worlds, name);
  const logDirectory = join(data, 'Logs');

  const state = await load();
  if (state.job?.state === 'running') {
    state.job = {
      ...state.job,
      state: 'unknown',
      message: 'The Agent restarted during this job. Check the server.',
      finishedAt: system.now(),
    };
    await save();
  }
  let active: Promise<void> | null = null;
  let child: ChildProcess | null = null;

  async function load(): Promise<ZomboidHostState> {
    try {
      const parsed = zomboidHostState.safeParse(
        JSON.parse(await fs.readFile(stateFile, 'utf8')),
      );
      if (parsed.success) return parsed.data;
      throw fail('The host state file is unreadable. It was kept.', 503);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return zomboidHostState.parse({});
      throw error;
    }
  }
  async function save() {
    await writeAtomic(stateFile, JSON.stringify(state));
  }

  const running = () => state.pid !== null && system.alive(state.pid);
  const external = () => !running() && (options.externalRunning?.() ?? false);

  function startJob(action: string, work: () => Promise<string>) {
    if (active || state.job?.state === 'running')
      throw fail('Another host job is running.');
    const record: BohemiaJob = {
      id: randomUUID(),
      action,
      state: 'running',
      message: 'Running',
      startedAt: system.now(),
      finishedAt: null,
    };
    state.job = record;
    const finish = async (ok: boolean, message: string) => {
      state.job = {
        ...record,
        state: ok ? 'succeeded' : 'failed',
        message: message.slice(0, 400),
        finishedAt: system.now(),
      };
      state.history = [state.job, ...state.history].slice(0, 20);
      await save();
    };
    active = save()
      .then(work)
      .then(
        (message) => finish(true, message),
        (error: unknown) =>
          finish(
            false,
            error instanceof Error ? error.message : 'The job failed.',
          ),
      )
      .finally(() => {
        active = null;
      });
    return record;
  }

  // The launch file.
  async function readLaunchFile(): Promise<string> {
    let text: string;
    try {
      const stat = await fs.stat(launchFile);
      if (stat.size > zomboidLaunchFileMaxBytes) throw new Error('too large');
      text = await fs.readFile(launchFile, 'utf8');
    } catch {
      throw fail('The game folder has no launch file.');
    }
    return text;
  }

  async function writeLaunchFile(before: string, next: string) {
    if (next === before) return;
    await writeAtomic(launchFile + previousEnding, before);
    await writeAtomic(launchFile, next);
  }

  // Process control.
  async function startProcess() {
    if (running()) throw fail('The server is already running.');
    if (external())
      throw fail(
        'A server that WarGuardian did not start is running. Stop it first.',
      );
    const launch = zomboidLaunch(await readLaunchFile(), system.platform);
    if (!launch) throw fail('The launch file could not be read.');
    const root = settings.serverDirectory;
    const java = join(
      root,
      'jre64',
      'bin',
      system.platform === 'win32' ? 'java.exe' : 'java',
    );
    const args = [
      ...launch.vmArgs,
      '-cp',
      launch.classpath.join(system.platform === 'win32' ? ';' : ':'),
      launch.mainClass,
      '-statistic',
      '0',
      '-servername',
      name,
      `-cachedir=${data}`,
      ...settings.launchArguments.flatMap((argument) => {
        const space = argument.indexOf(' ');
        return space < 0
          ? [argument]
          : [argument.slice(0, space), argument.slice(space + 1)];
      }),
    ];
    child = system.spawn(java, args, {
      cwd: root,
      // The server outlives the Agent, also across its self-update.
      detached: true,
      // The Steam libraries of the game load from its own folders.
      ...(system.platform === 'linux'
        ? {
            env: {
              LD_LIBRARY_PATH: [
                join(root, 'linux64'),
                join(root, 'natives'),
                root,
                join(root, 'jre64', 'lib'),
                ...(process.env.LD_LIBRARY_PATH
                  ? [process.env.LD_LIBRARY_PATH]
                  : []),
              ].join(delimiter),
            },
          }
        : {}),
    });
    const pid = child.pid;
    if (!pid) throw fail('The server did not start.');
    child.once('exit', () => {
      child = null;
    });
    child.unref?.();
    state.pid = pid;
    state.startedAt = system.now();
    state.wanted = true;
    await save();
    const until = system.now() + (options.startCheckMs ?? startCheckMs);
    while (system.now() < until) {
      if (!system.alive(pid)) {
        state.pid = null;
        state.startedAt = null;
        await save();
        throw fail('The server stopped right after it started. Read its log.');
      }
      await system.sleep(500);
    }
    return 'Started.';
  }

  async function waitForExit(pid: number, ms: number) {
    const until = system.now() + ms;
    while (system.now() < until) {
      if (!system.alive(pid)) return true;
      await system.sleep(500);
    }
    return !system.alive(pid);
  }

  async function stopProcess() {
    // A stop from here is wanted, so the watch does not start it again.
    state.wanted = false;
    const pid = state.pid;
    if (pid === null || !system.alive(pid)) {
      if (external())
        throw fail(
          'WarGuardian did not start this server, so it cannot stop it.',
        );
      state.pid = null;
      state.startedAt = null;
      await save();
      return 'Already stopped.';
    }
    // The server saves the world and quits. The process is ended only if
    // it stays.
    await options.quit?.().catch(() => undefined);
    let gone = await waitForExit(
      pid,
      options.quit ? (options.stopWaitMs ?? stopWaitMs) : 0,
    );
    if (!gone) {
      try {
        system.terminate(pid);
      } catch {
        // The process ended in between.
      }
      gone = await waitForExit(pid, terminateWaitMs);
    }
    if (!gone) throw fail('The server did not stop.');
    state.pid = null;
    state.startedAt = null;
    await save();
    return 'Stopped.';
  }

  /**
   * Start the server again when it ended by itself: at most three times in
   * ten minutes, so a server that cannot start is left alone.
   */
  async function watch() {
    if (
      !settings.autoRestart ||
      !state.wanted ||
      active ||
      state.job?.state === 'running' ||
      running() ||
      external()
    )
      return false;
    const now = system.now();
    state.restarts = state.restarts.filter((at) => now - at < 600_000);
    if (state.restarts.length >= 3) {
      state.wanted = false;
      await save();
      return false;
    }
    state.restarts.push(now);
    startJob('auto-restart', startProcess);
    return true;
  }
  const watchTimer = settings.autoRestart
    ? setInterval(() => void watch().catch(() => undefined), 15_000)
    : undefined;
  watchTimer?.unref();

  /** Stop the server for a job, run it, then start again if it ran. */
  async function whileStopped(work: () => Promise<string>) {
    if (external())
      throw fail(
        'A server that WarGuardian did not start is running. Stop it first.',
      );
    const wasRunning = running();
    if (wasRunning) await stopProcess();
    const message = await work();
    if (!wasRunning) return message;
    await startProcess();
    return `${message} Server started.`;
  }

  async function update(branch: NativeUpdateBranch | undefined) {
    const steamcmd = settings.steamcmd;
    if (!steamcmd) throw fail('Set steamcmd in the host settings first.');
    if (branch !== undefined && branch !== settings.branch) {
      settings = { ...settings, branch };
      if (options.settingsFile)
        await writeAtomic(options.settingsFile, JSON.stringify(settings));
    }
    return whileStopped(async () => {
      // SteamCMD puts the launch file of the game back, so the memory limit
      // and the Java mod loader are written into the new file.
      const before = await readLaunchFile().catch(() => null);
      const code = await new Promise<number | null>((resolve, reject) => {
        const job = system.spawn(
          steamcmd,
          [
            '+force_install_dir',
            settings.serverDirectory,
            '+login',
            'anonymous',
            '+app_update',
            String(zomboidServerAppId),
            '-beta',
            steamBranch[settings.branch],
            'validate',
            '+quit',
          ],
          { cwd: settings.serverDirectory, detached: false, output: true },
        );
        const timer = setTimeout(() => {
          job.kill();
          reject(fail('The update took too long and was stopped.'));
        }, updateTimeoutMs);
        job.stdout?.resume();
        job.stderr?.resume();
        job.once('error', () => {
          clearTimeout(timer);
          reject(fail('SteamCMD could not be started.'));
        });
        job.once('exit', (exit) => {
          clearTimeout(timer);
          resolve(exit);
        });
      });
      if (code !== 0) throw fail(`SteamCMD ended with code ${code}.`);
      if (before === null) return 'Updated.';
      const kept = await keepLaunchSettings(before).catch(() => false);
      return kept
        ? 'Updated.'
        : 'Updated. Check the memory limit and the Java mods.';
    });
  }

  /** Write the memory limit and the loader of `before` into the launch file. */
  async function keepLaunchSettings(before: string) {
    const current = await readLaunchFile();
    let next: string | null = current;
    const memory = zomboidMemoryMb(before);
    if (memory !== null && zomboidMemoryMb(current) !== memory)
      next = setZomboidMemoryMb(next, memory) ?? next;
    if (zomboidLoaderEnabled(before)) {
      next = next === null ? null : setZomboidLoader(next, true);
      if (next !== null && zomboidJavaModsAllowed(before))
        next = setZomboidJavaModsAllowed(next, true);
    }
    if (next === null) return false;
    await writeLaunchFile(current, next);
    return true;
  }

  // Config.
  async function readConfig() {
    let raw = '';
    try {
      raw = await fs.readFile(configFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (Buffer.byteLength(raw) > bohemiaConfigMaxBytes)
      throw fail('The config file is larger than 48 KiB.', 413);
    const view: BohemiaHostConfig = {
      revision: digest(raw),
      file: `${name}.ini`,
      text: redactZomboidConfig(raw).text,
    };
    return { raw, view };
  }

  // Logs: the console log and the files of the last start.
  async function readLogs(chosenName: string | null): Promise<BohemiaHostLogs> {
    const found: BohemiaHostLogs['files'] = [];
    const add = async (folder: string, entry: string) => {
      const stat = await fs.stat(join(folder, entry)).catch(() => null);
      if (stat?.isFile())
        found.push({
          name: entry,
          kind: 'log',
          bytes: stat.size,
          modifiedAt: Math.floor(stat.mtimeMs),
        });
    };
    await add(data, consoleLog);
    for (const entry of await fs.readdir(logDirectory).catch(() => []))
      if (logName.test(entry) && entry !== consoleLog)
        await add(logDirectory, entry);
    const files = [
      ...found.slice(0, 1).filter((file) => file.name === consoleLog),
      ...found
        .filter((file) => file.name !== consoleLog)
        .sort(
          (a, b) => b.modifiedAt - a.modifiedAt || (a.name < b.name ? 1 : -1),
        )
        .slice(0, logFileLimit - 1),
    ];
    const chosen = chosenName ?? files[0]?.name ?? null;
    if (chosen !== null && !files.some((file) => file.name === chosen))
      throw fail('That log file is not available.', 404);
    let text = '';
    let truncated = false;
    if (chosen) {
      const handle = await fs.open(
        join(chosen === consoleLog ? data : logDirectory, chosen),
        'r',
      );
      try {
        const { size } = await handle.stat();
        const length = Math.min(size, zomboidLogPageMax - 4_096);
        truncated = size > length;
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, size - length);
        text = buffer.toString('utf8');
      } finally {
        await handle.close();
      }
      const { secrets } = redactZomboidConfig(
        await fs.readFile(configFile, 'utf8').catch(() => ''),
      );
      for (const secret of secrets.values())
        if (secret.length >= 3) text = text.split(secret).join('[redacted]');
    }
    return {
      files,
      name: chosen,
      text: text.slice(0, zomboidLogPageMax),
      truncated,
    };
  }

  // Backups: the world, the settings files of the server and its database.
  async function backupSources() {
    const serverFiles = (
      await fs.readdir(join(data, 'Server')).catch(() => [] as string[])
    ).filter(
      (entry) =>
        (entry === `${name}.ini` || entry.startsWith(`${name}_`)) &&
        !entry.endsWith(previousEnding),
    );
    return {
      folders: [
        { from: world, to: join('Saves', name) },
        { from: `${world}_player`, to: join('Saves', `${name}_player`) },
      ],
      files: [
        ...serverFiles.map((entry) => ({
          from: join(data, 'Server', entry),
          to: join('Server', entry),
        })),
        { from: join(data, 'db', `${name}.db`), to: join('db', `${name}.db`) },
      ],
    };
  }

  /** Copy a folder with plain files and folders only, within the limits. */
  async function copyTree(
    from: string,
    to: string,
    count: { files: number; bytes: number },
  ) {
    let entries;
    try {
      entries = await fs.readdir(from, { withFileTypes: true });
    } catch {
      return;
    }
    await fs.mkdir(to, { recursive: true, mode: 0o700 });
    for (const entry of entries) {
      const source = join(from, entry.name);
      const target = join(to, entry.name);
      if (entry.isDirectory()) await copyTree(source, target, count);
      else if (entry.isFile()) await copyFile(source, target, count);
    }
  }

  async function copyFile(
    source: string,
    target: string,
    count: { files: number; bytes: number },
  ) {
    const stat = await fs.stat(source).catch(() => null);
    if (!stat?.isFile()) return;
    count.files += 1;
    count.bytes += stat.size;
    if (count.files > backupLimitFiles || count.bytes > backupLimitBytes)
      throw fail('The backup is larger than 8 GiB or 400000 files.');
    await fs.mkdir(join(target, '..'), { recursive: true, mode: 0o700 });
    await fs.copyFile(source, target);
  }

  const backupMeta = z.object({
    name: z.string().max(80).default(''),
    createdAt: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative().default(0),
    files: z.number().int().nonnegative().default(0),
  });

  async function listBackups(): Promise<BohemiaHostBackups> {
    const names = await fs.readdir(backupDirectory).catch(() => [] as string[]);
    const backups = [];
    for (const id of names) {
      if (!/^[a-z0-9-]{1,80}$/.test(id)) continue;
      try {
        const meta = backupMeta.parse(
          JSON.parse(
            await fs.readFile(join(backupDirectory, id, 'meta.json'), 'utf8'),
          ),
        );
        backups.push({ id, ...meta });
      } catch {
        // A folder without a readable description is not a finished backup.
      }
    }
    return {
      backups: backups.sort((a, b) => b.createdAt - a.createdAt).slice(0, 50),
    };
  }

  async function createBackup(label: string) {
    // A running server writes the world to disk first.
    if (running() || external()) await options.save?.().catch(() => undefined);
    const id = `${new Date(system.now())
      .toISOString()
      .replace(/[^0-9]/g, '')
      .slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const target = join(backupDirectory, id);
    const count = { files: 0, bytes: 0 };
    try {
      const sources = await backupSources();
      for (const source of sources.folders)
        await copyTree(source.from, join(target, source.to), count);
      for (const source of sources.files)
        await copyFile(source.from, join(target, source.to), count);
      if (!count.files) throw fail('There is nothing to back up yet.');
      await writeAtomic(
        join(target, 'meta.json'),
        JSON.stringify({
          name: label,
          createdAt: system.now(),
          bytes: count.bytes,
          files: count.files,
        }),
      );
    } catch (error) {
      await fs.rm(target, { recursive: true, force: true });
      throw error;
    }
    const { backups } = await listBackups();
    for (const old of backups.slice(backupKeep))
      await fs.rm(join(backupDirectory, old.id), {
        recursive: true,
        force: true,
      });
    return `Backed up ${count.files} files.`;
  }

  /**
   * Put a backup back. The world of the backup replaces the current one,
   * which stays on the host as `<name>.wg-previous` until the next restore.
   */
  async function restoreBackup(id: string) {
    const source = join(backupDirectory, id);
    if (!(await exists(join(source, 'meta.json'))))
      throw fail('That backup does not exist.', 404);
    if (running() || external()) throw fail('Stop the server first.');
    const count = { files: 0, bytes: 0 };
    const sources = await backupSources();
    for (const part of sources.folders) {
      if (!(await exists(join(source, part.to)))) continue;
      if (await exists(part.from)) {
        const kept = part.from + previousEnding;
        await fs.rm(kept, { recursive: true, force: true });
        await fs.rename(part.from, kept);
      }
      await copyTree(join(source, part.to), part.from, count);
    }
    // The file names of a backup are those the server had when it was made.
    for (const folder of ['Server', 'db']) {
      const entries = await fs
        .readdir(join(source, folder), { withFileTypes: true })
        .catch(() => []);
      for (const entry of entries)
        if (
          entry.isFile() &&
          (entry.name === `${name}.ini` ||
            entry.name === `${name}.db` ||
            entry.name.startsWith(`${name}_`))
        )
          await copyFile(
            join(source, folder, entry.name),
            join(data, folder, entry.name),
            count,
          );
    }
    return `Restored ${count.files} files.`;
  }

  /**
   * Start a new world. `map` keeps the character files of the players,
   * `full` removes them too. The server builds the world on its next start.
   */
  async function wipe(kind: ZomboidWipeKind) {
    if (!(await exists(world))) throw fail('The world was not found.');
    return whileStopped(async () => {
      let removed = 0;
      if (kind === 'full') {
        await fs.rm(world, { recursive: true, force: true });
        await fs.rm(`${world}_player`, { recursive: true, force: true });
        removed = 1;
      } else
        for (const entry of await fs.readdir(world).catch(() => [])) {
          if (playerFiles.includes(entry)) continue;
          await fs.rm(join(world, entry), { recursive: true, force: true });
          removed += 1;
        }
      return removed ? 'Wiped.' : 'Nothing to wipe.';
    });
  }

  async function memory(): Promise<ZomboidHostMemory> {
    return { megabytes: zomboidMemoryMb(await readLaunchFile()) };
  }

  async function setMemory(megabytes: number) {
    const text = await readLaunchFile();
    const next = setZomboidMemoryMb(text, megabytes);
    if (next === null) throw fail('The launch file could not be read.');
    await writeLaunchFile(text, next);
    return running() ? 'Saved. Restart to apply.' : 'Saved.';
  }

  async function status(): Promise<ZomboidHostStatus> {
    const alive = running();
    let memoryBytes: number | null = null;
    if (alive && system.platform === 'linux')
      try {
        const text = await fs.readFile(`/proc/${state.pid}/status`, 'utf8');
        const kb = /VmRSS:\s+(\d+)\s+kB/.exec(text);
        if (kb) memoryBytes = Number(kb[1]) * 1024;
      } catch {
        // The process may have exited.
      }
    let freeDiskBytes: number | null = null;
    try {
      const disk = await fs.statfs(data);
      freeDiskBytes = disk.bavail * disk.bsize;
    } catch {
      // Not reported on this file system.
    }
    return {
      configured: true,
      running: alive || external(),
      managed: alive,
      pid: alive ? state.pid : null,
      startedAt: alive ? state.startedAt : null,
      memoryBytes,
      loadAverage: system.platform === 'linux' ? (loadavg()[0] ?? null) : null,
      freeDiskBytes,
      steamcmd: !!settings.steamcmd,
      job: state.job,
      restartPending: false,
      platform: system.platform,
      updateBranch: settings.branch,
    };
  }

  const receipt = (
    message: string,
    record: BohemiaJob | null = null,
  ): ZomboidHostReceipt => ({ ok: true, message, job: record });

  return {
    async read(resource: ZomboidHostResource, params: URLSearchParams) {
      if (!zomboidAgentResources.has(resource))
        throw fail('Not available through the WarGuardian Agent.', 400);
      switch (resource) {
        case 'status':
          return status();
        case 'config':
          return (await readConfig()).view;
        case 'logs': {
          const chosen = params.get('name');
          if (chosen !== null && !logName.test(chosen))
            throw fail('That log file is not available.', 404);
          return readLogs(chosen);
        }
        case 'backups':
          return listBackups();
        case 'memory':
          return memory();
        default:
          throw fail('Not available through the WarGuardian Agent.', 400);
      }
    },
    async execute(value: unknown): Promise<ZomboidHostReceipt> {
      const parsed = zomboidHostCommand.safeParse(value);
      if (!parsed.success || !zomboidAgentActions.has(parsed.data.action))
        throw new AgentError(
          400,
          'invalid-operation',
          'The host command is not valid.',
        );
      const command: ZomboidHostCommand = parsed.data;
      switch (command.action) {
        case 'start':
          return receipt('Starting', startJob('start', startProcess));
        case 'stop':
          return receipt('Stopping', startJob('stop', stopProcess));
        case 'restart':
          return receipt(
            'Restarting',
            startJob('restart', async () => {
              await stopProcess();
              return startProcess();
            }),
          );
        case 'update':
          return receipt(
            'Updating',
            startJob('update', () => update(command.branch)),
          );
        case 'save-config': {
          const { raw } = await readConfig();
          if (digest(raw) !== command.revision)
            throw fail('The config file changed. Reload it before saving.');
          const text = restoreZomboidConfig(
            command.text,
            redactZomboidConfig(raw).secrets,
          );
          if (Buffer.byteLength(text) > bohemiaConfigMaxBytes)
            throw fail('The config file is larger than 48 KiB.', 413);
          await fs.mkdir(join(data, 'Server'), { recursive: true });
          if (raw) await writeAtomic(configFile + previousEnding, raw);
          await writeAtomic(configFile, text);
          return receipt(running() ? 'Saved. Restart to apply.' : 'Saved.');
        }
        case 'set-memory':
          return receipt(await setMemory(command.megabytes));
        case 'wipe':
          return receipt(
            'Wiping',
            startJob('wipe', async () => {
              const saved = await createBackup(`Before ${command.kind} wipe`)
                .then(() => '')
                .catch(() => ' No backup was made: the save is too large.');
              return `${await wipe(command.kind)}${saved}`;
            }),
          );
        case 'backup':
          return receipt(
            'Backing up',
            startJob('backup', () => createBackup(command.name)),
          );
        case 'restore':
          return receipt(
            'Restoring',
            startJob('restore', () => restoreBackup(command.id)),
          );
        case 'remove-backup': {
          const target = join(backupDirectory, command.id);
          if (!(await exists(join(target, 'meta.json'))))
            throw fail('That backup does not exist.', 404);
          await fs.rm(target, { recursive: true, force: true });
          return receipt('Removed.');
        }
        default:
          throw new AgentError(
            400,
            'invalid-operation',
            'The host command is not valid.',
          );
      }
    },
    /** For tests: wait for the running job. */
    async idle() {
      await active;
    },
    /** One pass of the crash watch. The timer calls it every 15 seconds. */
    watch,
    async close() {
      clearInterval(watchTimer);
      await active?.catch(() => {});
    },
    /** The name of the folder a path names, for log lines. */
    describe: () => basename(settings.serverDirectory),
  };
}
export type ZomboidHostController = Awaited<
  ReturnType<typeof createZomboidHostController>
>;
