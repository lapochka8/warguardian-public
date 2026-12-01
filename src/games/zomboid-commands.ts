import type { ZomboidOperation } from '../protocol';

/**
 * Project Zomboid console lines. The Agent builds each line from a typed
 * operation whose values the operation schema has checked: an account name
 * holds no quote, space or leading hyphen, and a text holds no quote,
 * backslash, `;` or flag. The forms are those of a 42.22 dedicated server.
 */

export const zomboidReadCommands = Object.freeze({
  players: 'players',
  options: 'showoptions',
} as const);

/** Asks the server to write the world to disk. It answers `World saved`. */
export const zomboidSave = 'save';
/** Ends the server process after it saved. It sends no reply. */
export const zomboidQuit = 'quit';

const weather = {
  rain: 'startrain',
  'rain-stop': 'stoprain',
  storm: 'startstorm',
  clear: 'stopweather',
} as const;

type Change = Exclude<ZomboidOperation, { op: 'players' | 'options' }>;

/** The console line of one change. */
export function zomboidLine(op: Change): string {
  switch (op.op) {
    case 'kickUser':
      return `kickuser "${op.user}" -r "${op.reason}"`;
    // The IP flag is never sent.
    case 'banUser':
      return `banuser "${op.user}" -r "${op.reason}"`;
    case 'unbanUser':
      return `unbanuser ${op.user}`;
    case 'banSteamId':
      return `banid ${op.steamId}`;
    case 'unbanSteamId':
      return `unbanid ${op.steamId}`;
    case 'broadcast':
      return `servermsg "${op.message}"`;
    case 'save':
      return zomboidSave;
    case 'weather':
      return weather[op.state];
    case 'giveItem':
      return `additem "${op.user}" "${op.item}" ${op.count}`;
    case 'teleportUser':
      return `teleport "${op.user}" "${op.to}"`;
    case 'godMode':
      return `godmodplayer "${op.user}" -${op.on ? 'true' : 'false'}`;
    case 'giveXp':
      return `addxp "${op.user}" ${op.skill}=${op.amount}`;
    case 'spawnHorde':
      return `createhorde ${op.count} "${op.user}"`;
    case 'accessLevel':
      return `setaccesslevel "${op.user}" "${op.level}"`;
    case 'addAccount':
      return op.password === undefined
        ? `adduser "${op.user}"`
        : `adduser "${op.user}" "${op.password}"`;
    case 'removeAccount':
      return `removeuserfromwhitelist "${op.user}"`;
    case 'setOption':
      return `changeoption ${op.key} "${op.value}"`;
  }
}

/**
 * Whether the reply to `players` lists this account. The server prints one
 * `-<account>` line per connected player.
 */
export function zomboidPlayerListed(reply: string, user: string): boolean {
  return reply.split(/\r?\n/).some((line) => line === `-${user}`);
}

/** The settings of the RCON console, which no option change may name. */
export const zomboidProtectedOption = /^rcon(?:password|port)$/i;

/** `Name=value` from a Project Zomboid server `.ini`. */
export function zomboidIniValue(text: string, name: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0 && line.slice(0, at).trim() === name)
      return line.slice(at + 1).trim();
  }
  return null;
}
