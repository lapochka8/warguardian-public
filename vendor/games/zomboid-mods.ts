import { z } from 'zod';
import { steamWorkshopId } from './bohemia-workshop';

/**
 * Mod rules of a Project Zomboid dedicated server, shared by the panel and
 * the WarGuardian Agent. Everything here is pure.
 *
 * - The server downloads Workshop items itself. `WorkshopItems=` in the
 *   server `.ini` lists their Steam published file IDs.
 * - One Workshop item holds one or more mods. `Mods=` lists the mod IDs to
 *   load, in load order. Build 42 writes each as `\ModID`.
 * - A map mod also names its map folder in `Map=`. The game reads that list
 *   first to last, and the base map stays last.
 * - The three lists are separated by semicolons and load on the next start.
 */

/** The Steam app IDs: the game's Workshop and its dedicated server. */
export const zomboidSteamApps = Object.freeze({
  workshop: 108600,
  server: 380870,
});

/** The map every server ends its `Map=` list with. */
export const zomboidBaseMap = 'Muldraugh, KY';

/**
 * A mod ID or a map folder as `mod.info` and the `.ini` name it: printable
 * text without a semicolon, a backslash or surrounding spaces.
 */
export const zomboidModId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\s;\\\p{Cc}](?:[^;\\\p{Cc}]*[^\s;\\\p{Cc}])?$/u, 'Use a mod ID.');

const names = (limit: number) =>
  z
    .array(zomboidModId)
    .max(limit)
    .refine(
      (values) => new Set(values).size === values.length,
      'A name cannot repeat.',
    );

/** One Workshop item of a server's list, in load order. */
export const zomboidMod = z
  .object({
    id: steamWorkshopId,
    name: z.string().max(160).optional(),
    /** Absent means enabled. A disabled item stays out of all three lists. */
    enabled: z.boolean().optional(),
    /** The mods of this item that the server loads, in load order. */
    modIds: names(50),
    /** The map folders of this item, when it is a map mod. */
    maps: names(20).optional(),
  })
  .strict();
export type ZomboidMod = z.infer<typeof zomboidMod>;

export const zomboidModListLimit = 300;

/** A list without a repeated Workshop item or a repeated mod ID. */
export const zomboidModList = z
  .array(zomboidMod)
  .max(zomboidModListLimit)
  .refine(
    (mods) => new Set(mods.map((mod) => mod.id)).size === mods.length,
    'A mod list cannot contain the same Workshop ID twice.',
  )
  .refine((mods) => {
    const ids = mods.flatMap((mod) => mod.modIds);
    return new Set(ids).size === ids.length;
  }, 'A mod list cannot contain the same mod ID twice.');

/** Whether a game version writes `Mods=` entries as `\ModID` (build 42 on). */
export function zomboidPrefixesMods(version: string | null | undefined) {
  const major = /^\s*(\d{1,4})(?:\.|$)/.exec(version ?? '')?.[1];
  return major !== undefined && Number(major) >= 42;
}

export type ZomboidIniMods = {
  workshopItems: string[];
  mods: string[];
  maps: string[];
};

/**
 * The three `.ini` lists of a mod list. `keep` holds entries the list does
 * not own, such as mods placed on the host by hand: kept mods load after the
 * listed ones and kept maps follow the listed maps. The base map is last
 * unless a kept map list already places it.
 */
export function zomboidIniMods(
  mods: readonly ZomboidMod[],
  keep: { mods?: readonly string[]; maps?: readonly string[] } = {},
): ZomboidIniMods {
  const enabled = mods.filter((mod) => mod.enabled !== false);
  const unique = (values: readonly string[]) => [...new Set(values)];
  const maps = unique([
    ...enabled.flatMap((mod) => mod.maps ?? []),
    ...(keep.maps ?? []),
  ]);
  if (!maps.includes(zomboidBaseMap)) maps.push(zomboidBaseMap);
  return {
    workshopItems: enabled.map((mod) => mod.id),
    mods: unique([
      ...enabled.flatMap((mod) => mod.modIds),
      ...(keep.mods ?? []),
    ]),
    maps,
  };
}

const iniKeys = {
  workshopItems: 'WorkshopItems',
  mods: 'Mods',
  maps: 'Map',
} as const;

function listOf(value: string) {
  return value
    .split(';')
    .map((entry) => entry.trim().replace(/^\\/, ''))
    .filter((entry) => entry !== '');
}

function iniLine(text: string, key: string) {
  return new RegExp(`^[ \\t]*${key}[ \\t]*=(.*)$`, 'm').exec(text);
}

/**
 * The three lists as a server `.ini` holds them. A missing key reads as an
 * empty list. `prefixed` tells whether `Mods=` uses the build 42 form, and is
 * null when the list is empty.
 */
export function readZomboidIniMods(
  text: string,
): ZomboidIniMods & { prefixed: boolean | null } {
  const value = (key: string) => iniLine(text, key)?.[1]?.trim() ?? '';
  const mods = value(iniKeys.mods);
  return {
    workshopItems: listOf(value(iniKeys.workshopItems)),
    mods: listOf(mods),
    maps: listOf(value(iniKeys.maps)),
    prefixed: mods === '' ? null : /(?:^|;)\s*\\/.test(mods),
  };
}

/**
 * The `.ini` text with the three lists replaced. Every other line, the line
 * endings and the order of the keys stay as they are. A missing key is added
 * at the end.
 */
export function writeZomboidIniMods(
  text: string,
  lists: ZomboidIniMods,
  options: { prefixed: boolean },
): string {
  const values: Record<string, string> = {
    [iniKeys.workshopItems]: z
      .array(steamWorkshopId)
      .parse(lists.workshopItems)
      .join(';'),
    [iniKeys.mods]: names(Number.MAX_SAFE_INTEGER)
      .parse(lists.mods)
      .map((id) => (options.prefixed ? `\\${id}` : id))
      .join(';'),
    [iniKeys.maps]: names(Number.MAX_SAFE_INTEGER).parse(lists.maps).join(';'),
  };
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  let result = text;
  for (const [key, value] of Object.entries(values)) {
    const found = iniLine(result, key);
    if (found) {
      const carriage = found[0].endsWith('\r') ? '\r' : '';
      result =
        result.slice(0, found.index) +
        `${key}=${value}${carriage}` +
        result.slice(found.index + found[0].length);
    } else {
      const gap = result === '' || result.endsWith('\n') ? '' : newline;
      result += `${gap}${key}=${value}${newline}`;
    }
  }
  return result;
}

/**
 * The mod IDs and map folders a Workshop page names. Authors list them by
 * convention as `Mod ID: Name` and `Map Folder: Name` lines. The page is a
 * hint: the item's `mod.info` files are the record.
 */
export function zomboidModsFromDescription(text: string): {
  modIds: string[];
  maps: string[];
} {
  const collect = (label: string) => {
    const found: string[] = [];
    const pattern = new RegExp(
      `^[ \\t]*(?:\\[[^\\]\\n]*\\][ \\t]*)*${label}[ \\t]*:[ \\t]*(.+?)[ \\t]*$`,
      'gim',
    );
    for (const match of text.matchAll(pattern)) {
      const value = match[1]!
        .replace(/\[\/?[a-z*]+(?:=[^\]]*)?\]/gi, '')
        .trim();
      if (zomboidModId.safeParse(value).success && !found.includes(value))
        found.push(value);
    }
    return found;
  };
  return { modIds: collect('Mod ?ID'), maps: collect('Map ?Folder') };
}

/**
 * One `mod.info` file: the mod's ID, its name and the mod IDs it requires.
 * `java` is true for a Java mod, which names a JAR. Null when the file
 * names no usable ID.
 */
export function readZomboidModInfo(
  text: string,
): { id: string; name?: string; requires: string[]; java: boolean } | null {
  const value = (key: string) =>
    new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*(.*?)[ \\t]*$`, 'im').exec(
      text,
    )?.[1];
  const id = zomboidModId.safeParse(value('id'));
  if (!id.success) return null;
  const name = value('name')?.slice(0, 160);
  const requires = (value('require') ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/^\\/, ''))
    .filter((entry) => zomboidModId.safeParse(entry).success);
  return {
    id: id.data,
    ...(name ? { name } : {}),
    requires: [...new Set(requires)],
    java: !!value('javaJarFile'),
  };
}

/**
 * The mod list with every listed item that holds a required mod placed
 * before the first item that requires it. `requires` maps a mod ID to the
 * mod IDs it needs. Returns the required mod IDs that no item provides.
 * A cycle keeps the given order for the items in it.
 */
export function orderZomboidMods(
  mods: readonly ZomboidMod[],
  requires: ReadonlyMap<string, readonly string[]>,
): { mods: ZomboidMod[]; missing: string[] } {
  const owner = new Map<string, ZomboidMod>();
  for (const mod of mods) for (const id of mod.modIds) owner.set(id, mod);
  const ordered: ZomboidMod[] = [];
  const state = new Map<ZomboidMod, 'open' | 'done'>();
  const missing: string[] = [];
  const visit = (mod: ZomboidMod) => {
    if (state.has(mod)) return;
    state.set(mod, 'open');
    for (const id of mod.modIds)
      for (const needed of requires.get(id) ?? []) {
        const provider = owner.get(needed);
        if (provider) visit(provider);
        else if (!missing.includes(needed)) missing.push(needed);
      }
    state.set(mod, 'done');
    ordered.push(mod);
  };
  for (const mod of mods) visit(mod);
  return { mods: ordered, missing };
}

/** The mod IDs and map folders a Workshop page names, as a hint. */
export type ZomboidModHint = {
  modIds: readonly string[];
  maps: readonly string[];
};

/** One listed item as the server's files show it. */
export type ZomboidListedItem = {
  id: string;
  /** The mods of the item that the server loads. */
  modIds: readonly string[];
  /** Every mod the item holds. Empty until it is downloaded. */
  mods: readonly { id: string; maps: readonly string[] }[];
};

/**
 * The mods one item offers. A downloaded item offers the mods its files
 * hold. Before that, the mod IDs and maps its Workshop page names, which
 * are not confirmed.
 */
export function zomboidItemChoices(
  item: Pick<ZomboidListedItem, 'mods'> | undefined,
  hint: ZomboidModHint | null,
): {
  modIds: string[];
  /** The map folders of each offered mod, or of the whole item. */
  maps: (modIds: readonly string[]) => string[];
  confirmed: boolean;
} {
  if (item?.mods.length) {
    const mods = item.mods;
    return {
      modIds: mods.map((mod) => mod.id),
      maps: (chosen) => [
        ...new Set(
          mods
            .filter((mod) => chosen.includes(mod.id))
            .flatMap((mod) => mod.maps),
        ),
      ],
      confirmed: true,
    };
  }
  return {
    modIds: [...(hint?.modIds ?? [])],
    // A page does not say which mod holds a map: any chosen mod brings them.
    maps: (chosen) => (chosen.length ? [...(hint?.maps ?? [])] : []),
    confirmed: false,
  };
}

/**
 * The saved list as items with their chosen mods. Before an item is
 * downloaded, the loaded mods and maps its Workshop page names belong to
 * it. What no item claims is kept: mods placed on the host by hand.
 */
export function zomboidSavedList(
  host: {
    items: readonly ZomboidListedItem[];
    otherMods: readonly string[];
    otherMaps: readonly string[];
  },
  hint: (id: string) => ZomboidModHint | null,
): { mods: ZomboidMod[]; kept: { mods: string[]; maps: string[] } } {
  const mods = new Set(host.otherMods);
  const maps = new Set(host.otherMaps);
  const list = host.items.map((item): ZomboidMod => {
    if (item.mods.length) return { id: item.id, modIds: [...item.modIds] };
    const page = hint(item.id);
    const modIds = (page?.modIds ?? []).filter((id) => mods.delete(id));
    // Its maps come back with its mods when the list is saved.
    if (modIds.length) for (const map of page?.maps ?? []) maps.delete(map);
    return { id: item.id, modIds };
  });
  return { mods: list, kept: { mods: [...mods], maps: [...maps] } };
}

/**
 * The list to save. An entry without `modIds` loads every mod its item
 * offers. Maps follow the chosen mods. A mod ID or map that an earlier
 * item already loads is left out, so the list never repeats one.
 */
export function zomboidListToSave(
  draft: readonly (Omit<ZomboidMod, 'modIds' | 'maps'> & {
    modIds?: readonly string[] | undefined;
  })[],
  choices: (id: string) => ReturnType<typeof zomboidItemChoices>,
): ZomboidMod[] {
  const taken = { mods: new Set<string>(), maps: new Set<string>() };
  return draft.map((entry) => {
    const offered = choices(entry.id);
    const modIds = [...(entry.modIds ?? offered.modIds)].filter(
      (id) => !taken.mods.has(id) && !!taken.mods.add(id),
    );
    const maps = offered
      .maps(modIds)
      .filter((map) => !taken.maps.has(map) && !!taken.maps.add(map));
    return {
      id: entry.id,
      ...(entry.name === undefined ? {} : { name: entry.name }),
      ...(entry.enabled === false ? { enabled: false } : {}),
      modIds,
      ...(maps.length ? { maps } : {}),
    };
  });
}
