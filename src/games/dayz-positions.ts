import { promises as fs } from 'node:fs';
import { posix, win32 } from 'node:path';
import { feedText } from './text';

/** A player's newest position from the DayZ admin log (`.ADM`). */
export type DayzPosition = {
  /** The DayZ ID the admin log names. */
  id: string;
  name: string;
  /** Metres from the west edge of the world. */
  east: number;
  /** Metres from the south edge of the world. */
  north: number;
  dead: boolean;
  at: number;
};

/** What one admin log line says about players. */
export type DayzAdminLine = {
  /** The line's clock, `HH:MM:SS` in the game server's local time. */
  clock: string;
  positions: Omit<DayzPosition, 'at'>[];
  /** The DayZ ID of a player the line reports as disconnected. */
  left: string | null;
  /** The opening line of the periodic player list. */
  playerList: boolean;
};

/** Positions further out than this are not on any world. */
const maxCoordinate = 100_000;
const clockPrefix = /^([0-9]{2}:[0-9]{2}:[0-9]{2}) \| /;
const number = String.raw`-?\d{1,6}(?:\.\d+)?`;
/** A player as the log writes one. A name with a quote is never matched. */
const entry = String.raw`Player "([^"]{1,64})"( \(DEAD\))? \(id=([A-Za-z0-9_-]{43}=) pos=<(${number}), (${number}), ${number}>\)`;
/** The player a line is about, right after the clock. */
const subject = new RegExp(`^${entry}`);
/**
 * A hit or a kill by another player. The words after the second player are
 * the ones the game writes there, so a line that only ends with a player is
 * not one.
 */
const pair = new RegExp(
  String.raw`^${entry}(?:\[HP: [0-9.]+\])? (?:hit|killed) by ${entry} (?:into|with) `,
);
/** The disconnect line, also of a player whose position is not set. */
const leaver =
  /^Player "[^"]{1,64}"(?: \(DEAD\))? \(id=([A-Za-z0-9_-]{43}=) pos=<[^<>]{0,160}>\) has been disconnected\s*$/;

function count(text: string, part: string) {
  return text.split(part).length - 1;
}

function position(
  match: RegExpExecArray,
  from: number,
): Omit<DayzPosition, 'at'> | null {
  const east = Number(match[from + 3]);
  const north = Number(match[from + 4]);
  const name = feedText(match[from]!, 128);
  return name &&
    Number.isFinite(east) &&
    Number.isFinite(north) &&
    Math.abs(east) <= maxCoordinate &&
    Math.abs(north) <= maxCoordinate
    ? { id: match[from + 2]!, name, east, north, dead: !!match[from + 1] }
    : null;
}

/**
 * The players and positions of one admin log line, or null for a line
 * without a clock. The log writes `pos=<east, north, height>` in metres. A
 * player who leaves before spawning is logged with an unusable position,
 * which is skipped.
 *
 * Players write chat text and choose their names, and the log copies both.
 * So a player counts only as the subject of a line, right after the clock,
 * or as the second player of a hit or a kill. A chat line names no player.
 * A line with more quotes or IDs than its shape has is skipped whole,
 * because a name that holds a quote can imitate another player.
 */
export function readDayzAdminLine(line: string): DayzAdminLine | null {
  if (line.length > 1024) return null;
  const clock = clockPrefix.exec(line)?.[1];
  if (!clock) return null;
  const text = line.slice(clock.length + 3);
  const none = { clock, positions: [], left: null };
  if (/^##### PlayerList log: \d+ players\s*$/.test(text))
    return { ...none, playerList: true };
  const quotes = count(text, '"');
  const ids = count(text, '(id=');
  if (quotes === 2 && ids === 1) {
    const left = leaver.exec(text)?.[1];
    if (left) return { ...none, left, playerList: false };
    const match = subject.exec(text);
    const found = match && position(match, 1);
    return { ...none, positions: found ? [found] : [], playerList: false };
  }
  if (quotes === 4 && ids === 2) {
    const match = pair.exec(text);
    const found = match ? [position(match, 1), position(match, 6)] : [];
    return {
      ...none,
      positions: found.filter((item) => item !== null),
      playerList: false,
    };
  }
  return { ...none, playerList: false };
}

/**
 * The time of a log clock: today in the host's local time, or yesterday
 * when that would be in the future. It is never later than `now`.
 */
export function dayzClockTime(clock: string, now: number): number {
  const [hours, minutes, seconds] = clock.split(':').map(Number);
  const at = new Date(now);
  at.setHours(hours!, minutes!, seconds!, 0);
  let time = at.getTime();
  if (time > now + 60_000) time -= 24 * 3_600_000;
  return Math.min(time, now);
}

/** A line just written whose clock is further off than this shows another zone. */
const clockToleranceMs = 120_000;
const quarterHourMs = 900_000;
const dayMs = 24 * 3_600_000;

/**
 * The newest position of each player. Nothing older is kept. A player
 * leaves on their disconnect line, or when no line has named them for
 * `maxAgeMs`.
 *
 * The log clock has no date and no zone. A game server in a container often
 * logs in another zone than this host. A line that was written just now
 * shows the difference, and later lines are read with it. Lines from before
 * that are read in the host's zone and age out when they do not fit.
 */
export class DayzPositions {
  readonly #players = new Map<string, DayzPosition>();
  readonly #maxAgeMs: number;
  readonly #maxPlayers: number;
  #listAt: number | null = null;
  /** How far the log clock is behind this host, in whole quarter hours. */
  #behindMs = 0;
  #lastAt = 0;

  constructor(options: { maxAgeMs?: number; maxPlayers?: number } = {}) {
    this.#maxAgeMs = options.maxAgeMs ?? 15 * 60_000;
    this.#maxPlayers = options.maxPlayers ?? 256;
  }

  /** Forget every player, for a new log file. */
  clear(): void {
    this.#players.clear();
    this.#listAt = null;
    this.#lastAt = 0;
  }

  #time(clock: string, now: number, written: boolean): number {
    const read = () =>
      Math.min(
        now,
        dayzClockTime(clock, now - this.#behindMs) + this.#behindMs,
      );
    let at = read();
    if (written && now - at > clockToleranceMs) {
      const behind = now - dayzClockTime(clock, now);
      this.#behindMs =
        (Math.round(behind / quarterHourMs) * quarterHourMs) % dayMs;
      at = read();
      // A clock that fits no zone is not used. The line was written now.
      if (now - at > clockToleranceMs) at = now;
    }
    return at;
  }

  /**
   * Apply one admin log line read at `now`. `written` says the line was
   * appended since the last read, so it is about as old as `now`.
   */
  line(text: string, now = Date.now(), written = false): void {
    const entry = readDayzAdminLine(text);
    if (!entry) return;
    const at = this.#time(entry.clock, now, written);
    // A log runs forward. A step back means the lines before it are from an
    // earlier day than their clock was read as.
    if (at < this.#lastAt - clockToleranceMs) this.clear();
    this.#lastAt = at;
    if (entry.playerList) this.#listAt = at;
    if (entry.left) this.#players.delete(entry.left);
    for (const position of entry.positions) {
      // Re-inserting keeps the map ordered by the newest line.
      this.#players.delete(position.id);
      this.#players.set(position.id, { ...position, at });
    }
    while (this.#players.size > this.#maxPlayers)
      this.#players.delete(this.#players.keys().next().value!);
  }

  /** The time of the newest periodic player list, or null. */
  get playerListAt(): number | null {
    return this.#listAt;
  }

  read(now = Date.now()): DayzPosition[] {
    for (const [id, player] of this.#players)
      if (now - player.at > this.#maxAgeMs) this.#players.delete(id);
    return [...this.#players.values()];
  }
}

/** What the server's own files say about its world and admin log. */
export type DayzWorld = {
  /** The world of the running mission, for example `chernarusplus`. */
  world: string | null;
  /** The world's edge length in metres. */
  worldSize: number | null;
  /** The server was started with `-adminlog`. */
  adminLog: boolean | null;
  /** `adminLogPlayerList` in the server configuration. */
  playerList: boolean | null;
};

const unknownWorld: DayzWorld = {
  world: null,
  worldSize: null,
  adminLog: null,
  playerList: null,
};

/** The executable and arguments of the command line a server log opens with. */
export function readDayzCommandLine(logHead: string): {
  executable: string;
  config: string | null;
  mission: string | null;
  adminLog: boolean;
} | null {
  const line = logHead
    .split(/\r?\n/, 40)
    .find((entry) => /^== "?[^"]*DayZServer[^"]*"? /i.test(entry));
  if (!line) return null;
  const executable = /^== "([^"]+)"|^== (\S+)/.exec(line);
  const argument = (name: string) =>
    new RegExp(`(?:"-${name}=([^"]+)"|\\s-${name}=(\\S+))`, 'i').exec(line);
  const config = argument('config');
  const mission = argument('mission');
  return {
    executable: executable![1] ?? executable![2]!,
    config: config ? (config[1] ?? config[2]!) : null,
    mission: mission ? (mission[1] ?? mission[2]!) : null,
    adminLog: /\s"?-adminlog\b/i.test(line),
  };
}

/** `template` of the mission class and `adminLogPlayerList` of a `serverDZ.cfg`. */
export function readDayzServerConfig(text: string): {
  template: string | null;
  playerList: boolean;
} {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\/\/.*$/, '').trim());
  let template: string | null = null;
  let playerList = false;
  for (const line of lines) {
    const mission = /^template\s*=\s*"([A-Za-z0-9_. -]{1,96})"\s*;/i.exec(line);
    if (mission) template ??= mission[1]!;
    const list = /^adminLogPlayerList\s*=\s*(\d+)\s*;/i.exec(line);
    if (list) playerList = list[1] === '1';
  }
  return { template, playerList };
}

/** The world a mission folder name ends with: `dayzOffline.enoch` is `enoch`. */
export function dayzMissionWorld(mission: string): string | null {
  const name =
    mission
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() ?? '';
  const world = /\.([A-Za-z0-9_-]{1,64})$/.exec(name)?.[1];
  return world ? world.toLowerCase() : null;
}

/**
 * The world's edge length from the header of a mission's `areaflags.map`:
 * four 32-bit numbers, the last two being the size in metres.
 */
export function readAreaFlagsWorldSize(header: Buffer): number | null {
  if (header.length < 16) return null;
  const width = header.readUInt32LE(8);
  const height = header.readUInt32LE(12);
  return width === height && width >= 1024 && width <= 81_920 ? width : null;
}

async function head(file: string, bytes: number): Promise<Buffer> {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function newestFile(
  directory: string,
  extension: string,
): Promise<string | null> {
  const path = directory.includes('\\') ? win32 : posix;
  let best: { file: string; at: number } | null = null;
  for (const name of await fs.readdir(directory)) {
    if (!name.toLowerCase().endsWith(extension)) continue;
    const file = path.join(directory, name);
    try {
      const stat = await fs.stat(file);
      if (stat.isFile() && (!best || stat.mtimeMs > best.at))
        best = { file, at: stat.mtimeMs };
    } catch {
      // Removed while listing.
    }
  }
  return best?.file ?? null;
}

/**
 * Read the world, its size and the admin log settings of the server whose
 * newest `.RPT` is in `logDirectory`. The log opens with the server's
 * command line, which names the executable and the configuration file. A
 * value that cannot be read is null. It never throws.
 */
export async function readDayzWorld(logDirectory: string): Promise<DayzWorld> {
  try {
    const log = await newestFile(logDirectory, '.rpt');
    if (!log) return unknownWorld;
    const command = readDayzCommandLine(
      (await head(log, 16 * 1024)).toString('utf8'),
    );
    if (!command) return unknownWorld;
    const path = command.executable.includes('\\') ? win32 : posix;
    const result: DayzWorld = { ...unknownWorld, adminLog: command.adminLog };
    // A relative executable does not say where the server is installed.
    if (!path.isAbsolute(command.executable)) return result;
    const root = path.dirname(command.executable);
    let mission = command.mission;
    if (command.config)
      try {
        const settings = readDayzServerConfig(
          (await head(path.resolve(root, command.config), 256 * 1024)).toString(
            'utf8',
          ),
        );
        result.playerList = settings.playerList;
        mission ??= settings.template;
      } catch {
        // The configuration cannot be read. The command line may name the mission.
      }
    if (!mission) return result;
    result.world = dayzMissionWorld(mission);
    try {
      const folder = /[\\/]/.test(mission)
        ? path.resolve(root, mission)
        : path.join(root, 'mpmissions', mission);
      result.worldSize = readAreaFlagsWorldSize(
        await head(path.join(folder, 'areaflags.map'), 16),
      );
    } catch {
      // A mission without the file has no known size.
    }
    return result;
  } catch {
    return unknownWorld;
  }
}
