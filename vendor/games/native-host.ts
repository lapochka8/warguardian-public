import { isBohemiaWorkshopGame } from './bohemia-workshop';

/**
 * What the game host of each game can do beyond the shared parts (start,
 * stop, config, logs and backups). The Game Host screen shows a part only
 * for a game that has it.
 *
 * - `mods`: Steam Workshop mods, on the Mods screen.
 * - `update`: update the game installation with SteamCMD.
 * - `wipe`: remove the map, or the map and the player data.
 * - `plugins`: plugin files of a plugin framework.
 * - `pluginCatalogue`: a public plugin directory that the panel can search
 *   and install from.
 * - `fileAccess`: a rented server can be managed over the host's FTP login,
 *   without the WarGuardian Agent.
 * - `fileConfig`: over file access, the config file can be edited.
 * - `worldOptions`: the rules of the game world, read from a file of the
 *   server and shown as a form on the Settings tab.
 * - `banImport`: the bans the game server holds itself can be copied into
 *   the server bans.
 * - `keptWorlds`: over file access a wipe keeps the earlier world on the
 *   host, and Backups lists those worlds to put one back.
 * - `modRestart`: over file access the host tells which Workshop mods of
 *   the server have an update, so the server can restart for it.
 * - `logEvents`: the game writes its chat, connections and deaths to log
 *   files, which are read over file access.
 * - `memory`: the memory limit of the game process is a setting of its
 *   launch file.
 */
export type NativeHostFeatures = {
  mods: boolean;
  update: boolean;
  wipe: boolean;
  plugins: boolean;
  pluginCatalogue: boolean;
  fileAccess: boolean;
  fileConfig: boolean;
  worldOptions: boolean;
  banImport: boolean;
  keptWorlds: boolean;
  modRestart: boolean;
  logEvents: boolean;
  memory: boolean;
};

/**
 * What a wipe removes. A game lists the kinds it has:
 *
 * - `map`: the map. Players keep what the game stores per player.
 * - `blueprints`: the blueprints of every player. The map stays.
 * - `full`: the map and the player data.
 */
export const nativeWipeKinds = ['map', 'blueprints', 'full'] as const;
export type NativeWipeKind = (typeof nativeWipeKinds)[number];

const gameWipeKinds: Readonly<Record<string, readonly NativeWipeKind[]>> = {
  rust: nativeWipeKinds,
  'project-zomboid': ['map', 'full'],
};

/**
 * Whether the game forces a wipe on the first Thursday of each month, so
 * the wipes offer that day. Rust does.
 */
export function nativeGameMonthlyWipe(gameId: string | null | undefined) {
  return gameId === 'rust';
}

/** The wipe kinds of a game whose host has a wipe. */
export function nativeHostWipeKinds(
  gameId: string | null | undefined,
): readonly NativeWipeKind[] {
  return (gameId && gameWipeKinds[gameId]) || [];
}

/**
 * The branches a game update can install, the default first. A game with
 * one branch lists none, and its update offers no choice.
 */
export const nativeUpdateBranches = ['stable', 'unstable'] as const;
export type NativeUpdateBranch = (typeof nativeUpdateBranches)[number];

const gameUpdateBranches: Readonly<
  Record<string, readonly NativeUpdateBranch[]>
> = {
  'project-zomboid': nativeUpdateBranches,
};

/** The update branches of a game, or none when it has one branch. */
export function nativeHostUpdateBranches(
  gameId: string | null | undefined,
): readonly NativeUpdateBranch[] {
  return (gameId && gameUpdateBranches[gameId]) || [];
}

const none: NativeHostFeatures = {
  mods: false,
  update: false,
  wipe: false,
  plugins: false,
  pluginCatalogue: false,
  fileAccess: false,
  fileConfig: false,
  worldOptions: false,
  banImport: false,
  keptWorlds: false,
  modRestart: false,
  logEvents: false,
  memory: false,
};

/** The host features of a game, or null for a game without a game host. */
export function nativeHostFeatures(
  gameId: string | null | undefined,
): NativeHostFeatures | null {
  if (isBohemiaWorkshopGame(gameId ?? undefined))
    return { ...none, mods: true };
  if (gameId === 'rust')
    return {
      mods: false,
      update: true,
      wipe: true,
      plugins: true,
      pluginCatalogue: true,
      fileAccess: true,
      fileConfig: true,
      worldOptions: false,
      banImport: false,
      keptWorlds: false,
      modRestart: false,
      logEvents: false,
      memory: false,
    };
  // The game server downloads its Workshop items itself, so file access is
  // all its mods need.
  if (gameId === 'project-zomboid')
    return {
      ...none,
      mods: true,
      update: true,
      memory: true,
      fileAccess: true,
      worldOptions: true,
      banImport: true,
      wipe: true,
      keptWorlds: true,
      modRestart: true,
      logEvents: true,
    };
  return null;
}
