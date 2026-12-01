import { z } from 'zod';

/**
 * Java mods of a Project Zomboid server (build 42 on). A Java mod is a
 * Workshop mod whose `mod.info` names a JAR. The game loads it only when the
 * ZombieBuddy loader runs as a Java agent, which one entry of `vmArgs` in
 * `ProjectZomboid64.json` in the game installation turns on. Everything here
 * is pure, so file access and the WarGuardian Agent apply the same rules.
 *
 * Only a Linux server starts from that file. The Windows server starts from
 * `StartServer64.bat` and ignores it.
 */

/** The launch file of a 64-bit server, in the folder of the installation. */
export const zomboidLaunchFile = 'ProjectZomboid64.json';
export const zomboidLaunchFileMaxBytes = 65_536;

/** The loader's JAR, in the folder of the installation. */
export const zomboidLoaderJar = 'ZombieBuddy.jar';
/** The mod ID of the loader, as `require=` names it. */
export const zomboidLoaderModId = 'ZombieBuddy';

/** The Workshop item of the loader, and its JAR inside the item. */
export const zomboidLoaderWorkshopId = '3619862853';
export const zomboidLoaderJarPath = 'mods/ZombieBuddy/libs/ZombieBuddy.jar';
export const zomboidLoaderJarMaxBytes = 33_554_432;

/** The `vmArgs` entry that loads the loader, as its author documents it. */
export const zomboidLoaderArgument = `-javaagent:${zomboidLoaderJar}`;

/**
 * The loader option that loads every Java mod of the mod list without
 * asking. Without it the loader asks on the console for each new JAR, which
 * nobody answers on a server, so the mod stays blocked.
 */
const allowAllOption = 'policy=allow-all';

const launchFile = z.looseObject({ vmArgs: z.array(z.string()).max(200) });

function isLoaderArgument(argument: string) {
  const agent = /^-javaagent:([^=]+)/.exec(argument)?.[1];
  return (
    agent !== undefined &&
    agent.replace(/\\/g, '/').split('/').pop() === zomboidLoaderJar
  );
}

/** The options of a loader entry, as its comma-separated `key=value` list. */
function loaderOptions(argument: string) {
  const at = argument.indexOf('=');
  return at < 0
    ? []
    : argument
        .slice(at + 1)
        .split(',')
        .filter((option) => option !== '');
}

function withLoaderPolicy(argument: string, allowed: boolean) {
  const at = argument.indexOf('=');
  const options = loaderOptions(argument).filter(
    (option) => !option.startsWith('policy='),
  );
  if (allowed) options.push(allowAllOption);
  const agent = at < 0 ? argument : argument.slice(0, at);
  return options.length ? `${agent}=${options.join(',')}` : agent;
}

function parseLaunchFile(text: string) {
  let value: unknown;
  try {
    // A leading byte order mark is not JSON.
    value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
  // The file's own object keeps the order of its keys.
  return launchFile.safeParse(value).success
    ? (value as { vmArgs: string[] } & Record<string, unknown>)
    : null;
}

/**
 * Whether the launch file loads the loader. Null when the text is not a
 * launch file.
 */
export function zomboidLoaderEnabled(text: string): boolean | null {
  const file = parseLaunchFile(text);
  return file ? file.vmArgs.some(isLoaderArgument) : null;
}

/**
 * The launch file with the loader turned on or off. An entry that already
 * loads it is kept as the host wrote it. Every other setting stays, and so
 * do the indentation and the line endings. Null when the text is not a
 * launch file.
 */
export function setZomboidLoader(
  text: string,
  enabled: boolean,
): string | null {
  const file = parseLaunchFile(text);
  if (!file) return null;
  const present = file.vmArgs.some(isLoaderArgument);
  if (present === enabled) return text;
  return withVmArgs(
    text,
    file,
    enabled
      ? [...file.vmArgs, zomboidLoaderArgument]
      : file.vmArgs.filter((argument) => !isLoaderArgument(argument)),
  );
}

/**
 * Whether the loader loads every Java mod without asking. False without the
 * loader. Null when the text is not a launch file.
 */
export function zomboidJavaModsAllowed(text: string): boolean | null {
  const file = parseLaunchFile(text);
  if (!file) return null;
  return file.vmArgs.some(
    (argument) =>
      isLoaderArgument(argument) &&
      loaderOptions(argument).includes(allowAllOption),
  );
}

/**
 * The launch file with the loader told to load every Java mod, or to ask
 * again. The other options of its entry stay. Null when the text is not a
 * launch file or does not load the loader.
 */
export function setZomboidJavaModsAllowed(
  text: string,
  allowed: boolean,
): string | null {
  const file = parseLaunchFile(text);
  if (!file || !file.vmArgs.some(isLoaderArgument)) return null;
  if (zomboidJavaModsAllowed(text) === allowed) return text;
  return withVmArgs(
    text,
    file,
    file.vmArgs.map((argument) =>
      isLoaderArgument(argument)
        ? withLoaderPolicy(argument, allowed)
        : argument,
    ),
  );
}

function withVmArgs(
  text: string,
  file: Record<string, unknown>,
  vmArgs: readonly string[],
) {
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? '\t';
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const body = JSON.stringify({ ...file, vmArgs }, null, indent);
  return body.replace(/\n/g, newline) + (/\n\s*$/.test(text) ? newline : '');
}

/** The memory limits the memory setting takes, in megabytes. */
export const zomboidMemoryMinMb = 1_024;
export const zomboidMemoryMaxMb = 131_072;

const memoryArgument = /^-Xm([xs])(\d{1,9})([kKmMgG]?)$/;

function megabytes(amount: string, unit: string) {
  const value = Number(amount);
  const scale =
    unit === 'g' || unit === 'G'
      ? 1_024
      : unit === 'm' || unit === 'M'
        ? 1
        : unit === 'k' || unit === 'K'
          ? 1 / 1_024
          : 1 / 1_048_576;
  return Math.floor(value * scale);
}

/**
 * The memory limit of the game process in megabytes: the last `-Xmx` entry
 * of `vmArgs`. Null when the launch file names none or cannot be read.
 */
export function zomboidMemoryMb(text: string): number | null {
  const file = parseLaunchFile(text);
  if (!file) return null;
  let found: number | null = null;
  for (const argument of file.vmArgs) {
    const match = memoryArgument.exec(argument);
    if (match && match[1] === 'x') found = megabytes(match[2]!, match[3]!);
  }
  return found;
}

/**
 * The launch file with the memory limit set to `megabytes`. A starting
 * size (`-Xms`) above the new limit is lowered to it, because Java does not
 * start otherwise. Every other setting stays. Null when the text is not a
 * launch file or the value is outside the limits.
 */
export function setZomboidMemoryMb(
  text: string,
  megabytesWanted: number,
): string | null {
  const file = parseLaunchFile(text);
  if (
    !file ||
    !Number.isSafeInteger(megabytesWanted) ||
    megabytesWanted < zomboidMemoryMinMb ||
    megabytesWanted > zomboidMemoryMaxMb
  )
    return null;
  if (zomboidMemoryMb(text) === megabytesWanted) return text;
  const limit = `-Xmx${megabytesWanted}m`;
  let placed = false;
  const vmArgs: string[] = [];
  for (const argument of file.vmArgs) {
    const match = memoryArgument.exec(argument);
    if (!match) vmArgs.push(argument);
    else if (match[1] === 's')
      vmArgs.push(
        megabytes(match[2]!, match[3]!) > megabytesWanted
          ? `-Xms${megabytesWanted}m`
          : argument,
      );
    else if (!placed) {
      vmArgs.push(limit);
      placed = true;
    }
  }
  if (!placed) vmArgs.push(limit);
  return withVmArgs(text, file, vmArgs);
}

const launchParts = z.looseObject({
  mainClass: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$/.]{0,200}$/),
  classpath: z.array(z.string().min(1).max(400)).min(1).max(100),
  vmArgs: z.array(z.string().min(1).max(2_000)).max(200),
  windows: z
    .record(
      z.string(),
      z.looseObject({ vmArgs: z.array(z.string().max(2_000)).max(50) }),
    )
    .optional(),
});

/**
 * What the launch file tells Java to run: the options, the class path and
 * the main class. On Windows the options of the newest Windows entry are
 * added, as the game's own launcher does. Null when the text is not a
 * launch file.
 */
export function zomboidLaunch(
  text: string,
  platform: 'linux' | 'win32',
): { vmArgs: string[]; classpath: string[]; mainClass: string } | null {
  const file = parseLaunchFile(text);
  const parsed = file ? launchParts.safeParse(file) : null;
  if (!parsed?.success) return null;
  const windows = parsed.data.windows ?? {};
  const newest = Object.keys(windows)
    .filter((key) => /^\d{1,3}$/.test(key))
    .sort((a, b) => Number(b) - Number(a))[0];
  return {
    vmArgs: [
      ...parsed.data.vmArgs,
      ...(platform === 'win32' && newest ? windows[newest]!.vmArgs : []),
    ],
    classpath: parsed.data.classpath,
    mainClass: parsed.data.mainClass.replace(/\//g, '.'),
  };
}
