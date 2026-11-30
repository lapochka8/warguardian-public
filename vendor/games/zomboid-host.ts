import { z } from 'zod';
import {
  bohemiaConfigMaxBytes,
  bohemiaHostBackups,
  bohemiaHostConfig,
  bohemiaHostLogs,
  bohemiaHostPaths,
  bohemiaHostReceipt,
  bohemiaHostStatus,
  hostLogName,
} from './bohemia-host';
import { nativeUpdateBranches } from './native-host';
import { zomboidMemoryMaxMb, zomboidMemoryMinMb } from './zomboid-java';
import { steamWorkshopId } from './bohemia-workshop';
import { nativeAccountsView } from './native-accounts';
import {
  nativeWorldOptionValues,
  nativeWorldOptionsView,
} from './native-world-options';
import { zomboidModId, zomboidModList } from './zomboid-mods';

/**
 * The game host contract of a Project Zomboid server. Its host is reached
 * through file access or through the WarGuardian Agent.
 *
 * Over file access the game server downloads Workshop items itself, so a
 * mod list is three lines of the server `.ini`, and both a list and the
 * Java loader load on the next start. A restart is a save and a quit over
 * the server's console, after which the hosting provider starts it again.
 *
 * The Agent starts and stops the game process itself, updates the game
 * with SteamCMD, keeps backups of the whole save and reads the logs. It
 * builds every process argument and file path itself and takes no raw
 * command, path or argument.
 */

export const zomboidHostResources = [
  'status',
  'mods',
  'world-options',
  'accounts',
  'backups',
  'config',
  'logs',
  'memory',
] as const;
export type ZomboidHostResource = (typeof zomboidHostResources)[number];

/** The reads the Agent answers. The others need file access. */
export const zomboidAgentResources: ReadonlySet<ZomboidHostResource> = new Set([
  'status',
  'backups',
  'config',
  'logs',
  'memory',
]);
/** The reads file access answers. */
export const zomboidFileResources: ReadonlySet<ZomboidHostResource> = new Set([
  'status',
  'mods',
  'world-options',
  'accounts',
  'backups',
  'memory',
]);

const revision = z.string().regex(/^[a-f0-9]{64}$/);
const confirmation = z.string().trim().min(1).max(120);
/** A backup of the Agent, or a world that a wipe kept (`wg-<UTC time>`). */
const backupId = z.string().regex(/^[a-z0-9-]{1,80}$/);
/** The placeholder that keeps a stored password of the config unchanged. */
export const zomboidSecretPlaceholder = '[unchanged secret]';
/** The largest log page. */
export const zomboidLogPageMax = 131_072;

/**
 * What a wipe of a Project Zomboid world removes. `map` keeps the
 * characters of the players, `full` removes them too. The earlier world
 * stays on the host under another name.
 */
export const zomboidWipeKinds = ['map', 'full'] as const;
export type ZomboidWipeKind = (typeof zomboidWipeKinds)[number];

/** The ending of a kept world folder: `<server name>.wg-<UTC time>`. */
export const zomboidKeptWorldId = z.string().regex(/^wg-\d{14}$/);

export const zomboidHostCommand = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('save-mods'),
    revision,
    mods: zomboidModList,
  }),
  /** Change options of the sandbox file. They load on the next start. */
  z.strictObject({
    action: z.literal('save-world-options'),
    revision,
    values: nativeWorldOptionValues,
  }),
  /** Turn the Java mod loader on or off in the launch file. */
  z.strictObject({ action: z.literal('set-loader'), enabled: z.boolean() }),
  /** Let the loader load every Java mod of the mod list, or ask again. */
  z.strictObject({
    action: z.literal('allow-java-mods'),
    allowed: z.boolean(),
  }),
  /** Copy the Steam ID bans the server holds into the server bans. */
  z.strictObject({ action: z.literal('import-bans') }),
  /** Start a new world. The earlier one is kept under another name. */
  z.strictObject({
    action: z.literal('wipe'),
    kind: z.enum(zomboidWipeKinds),
    confirmation,
  }),
  /**
   * Put a kept world back over file access, where the current world is
   * kept in its place. Through the Agent: put a backup back.
   */
  z.strictObject({ action: z.literal('restore'), id: backupId, confirmation }),
  /**
   * Save the world and quit. Over file access the hosting provider starts
   * the server again. The Agent starts it itself.
   */
  z.strictObject({ action: z.literal('restart'), confirmation }),
  /** The memory limit of the game process. It applies on the next start. */
  z.strictObject({
    action: z.literal('set-memory'),
    megabytes: z.number().int().min(zomboidMemoryMinMb).max(zomboidMemoryMaxMb),
  }),
  // The Agent only.
  z.strictObject({ action: z.literal('start') }),
  z.strictObject({ action: z.literal('stop'), confirmation }),
  /** Update the game with SteamCMD, on the branch named or the saved one. */
  z.strictObject({
    action: z.literal('update'),
    confirmation,
    branch: z.enum(nativeUpdateBranches).optional(),
  }),
  z.strictObject({
    action: z.literal('save-config'),
    revision,
    text: z.string().max(bohemiaConfigMaxBytes),
  }),
  z.strictObject({
    action: z.literal('backup'),
    name: z.string().trim().max(80),
  }),
  z.strictObject({
    action: z.literal('remove-backup'),
    id: backupId,
    confirmation,
  }),
]);
export type ZomboidHostCommand = z.infer<typeof zomboidHostCommand>;
export type ZomboidHostAction = ZomboidHostCommand['action'];

export const zomboidHostActions: readonly ZomboidHostAction[] =
  zomboidHostCommand.options.map((option) => option.shape.action.value);

/** The actions the Agent runs. The others need file access. */
export const zomboidAgentActions: ReadonlySet<ZomboidHostAction> = new Set([
  'start',
  'stop',
  'restart',
  'update',
  'save-config',
  'set-memory',
  'wipe',
  'backup',
  'restore',
  'remove-backup',
]);
/** The actions file access runs. */
export const zomboidFileActions: ReadonlySet<ZomboidHostAction> = new Set([
  'save-mods',
  'save-world-options',
  'set-loader',
  'allow-java-mods',
  'import-bans',
  'wipe',
  'restore',
  'restart',
  'set-memory',
]);

export const zomboidHostConfirmedActions: ReadonlySet<ZomboidHostAction> =
  new Set(['restart', 'wipe', 'restore', 'stop', 'update', 'remove-backup']);

/** The permission each host action needs. */
export function zomboidHostPermission(action: ZomboidHostAction) {
  if (
    action === 'save-mods' ||
    action === 'save-world-options' ||
    action === 'save-config'
  )
    return 'configuration.manage' as const;
  // The launch file decides what the game process runs.
  if (
    action === 'set-loader' ||
    action === 'allow-java-mods' ||
    action === 'set-memory'
  )
    return 'host.manage' as const;
  if (action === 'import-bans') return 'bans.add' as const;
  if (action === 'wipe') return 'host.files' as const;
  if (action === 'update') return 'host.update' as const;
  if (action === 'restore' || action === 'backup' || action === 'remove-backup')
    return 'host.backups' as const;
  return 'host.control' as const;
}

/** The permission each read needs. Status takes any host permission. */
export function zomboidHostReadPermission(resource: ZomboidHostResource) {
  if (resource === 'backups') return 'host.backups' as const;
  return resource === 'status' || resource === 'logs' || resource === 'memory'
    ? ('host.view' as const)
    : ('configuration.manage' as const);
}

/** One mod inside a downloaded Workshop item. */
export const zomboidItemMod = z.object({
  id: zomboidModId,
  name: z.string().max(160).optional(),
  requires: z.array(zomboidModId).max(50),
  java: z.boolean(),
  maps: z.array(zomboidModId).max(20),
});
export type ZomboidItemMod = z.infer<typeof zomboidItemMod>;

export const zomboidHostMods = z.object({
  /** The digest of the `.ini` this list was read from. */
  revision,
  prefixed: z.boolean(),
  items: z
    .array(
      z.object({
        id: steamWorkshopId,
        /**
         * False until the game server has downloaded the item. Null when
         * file access names no game folder, so nobody can tell.
         */
        downloaded: z.boolean().nullable(),
        /** The mods of the item that the server loads, in load order. */
        modIds: z.array(zomboidModId).max(50),
        /** Every mod the item holds. Empty until it is downloaded. */
        mods: z.array(zomboidItemMod).max(50),
      }),
    )
    .max(300),
  /**
   * Workshop items the game server has downloaded that the list does not
   * name, so an item added to a draft shows what the server already has.
   * Absent when file access names no game folder.
   */
  downloadedItems: z.array(steamWorkshopId).max(2_000).optional(),
  /** Loaded mods and maps that no listed Workshop item holds. */
  otherMods: z.array(zomboidModId).max(600),
  otherMaps: z.array(zomboidModId).max(100),
  /**
   * The Java loader: on in the launch file, and its JAR present. `enabled`
   * is null without a launch file. `allowAll` is whether it loads every
   * Java mod of the list without asking.
   */
  loader: z.object({
    enabled: z.boolean().nullable(),
    jar: z.boolean(),
    allowAll: z.boolean(),
  }),
});
export type ZomboidHostMods = z.infer<typeof zomboidHostMods>;

export const zomboidHostStatus = bohemiaHostStatus;
export type ZomboidHostStatus = z.infer<typeof zomboidHostStatus>;

/** The memory limit of the launch file. Null when it names none. */
export const zomboidHostMemory = z.object({
  megabytes: z.number().int().positive().nullable(),
});
export type ZomboidHostMemory = z.infer<typeof zomboidHostMemory>;

export const zomboidHostReadSchemas = {
  status: zomboidHostStatus,
  mods: zomboidHostMods,
  'world-options': nativeWorldOptionsView,
  accounts: nativeAccountsView,
  backups: bohemiaHostBackups,
  config: bohemiaHostConfig,
  logs: bohemiaHostLogs,
  memory: zomboidHostMemory,
} as const satisfies Record<ZomboidHostResource, z.ZodType>;

/** The Agent read of one resource. Only `logs` takes a query: the file. */
export function zomboidHostReadPath(
  resource: ZomboidHostResource,
  log?: string,
): string {
  if (resource === 'logs' && log !== undefined) {
    hostLogName.parse(log);
    return `${bohemiaHostPaths.prefix}logs?name=${encodeURIComponent(log)}`;
  }
  return `${bohemiaHostPaths.prefix}${resource}`;
}

export const zomboidHostReceipt = bohemiaHostReceipt;
export type ZomboidHostReceipt = z.infer<typeof zomboidHostReceipt>;
