import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { posix, win32 } from 'node:path';
import { z } from 'zod';
import {
  writeAgentConfig,
  type AgentConfig,
  type HostToolSwitches,
  type ServerConfig,
} from './config';
import type { DiscoveredInstance } from './discovery';
import { AgentError } from './errors';
import { bohemiaHostLocations } from './profiles/battleye';

/**
 * Setup of the game host tools of one Arma 3, DayZ or Rust server: the two
 * switches and the host settings file. `askHostSetup` walks an operator
 * through every value. `applyHostSetup` writes the answers, which may also
 * come from a file, so many hosts can be set up the same way.
 */

export type HostProfile = 'battleye' | 'rust';

/** One value of the host settings file, as setup asks for it. */
export type HostField = {
  name: string;
  label: string;
  kind: 'path' | 'text' | 'number' | 'yes-no';
  /** Needed whenever a group of tools is on. */
  required: boolean;
  /** Asked only with these groups: both when absent. */
  group?: keyof HostToolSwitches;
};

export const hostFields: Record<HostProfile, readonly HostField[]> = {
  battleye: [
    {
      name: 'executable',
      label: 'Server executable',
      kind: 'path',
      required: true,
    },
    {
      name: 'serverDirectory',
      label: 'Server folder',
      kind: 'path',
      required: true,
    },
    {
      name: 'config',
      label: 'Server config file (server.cfg or serverDZ.cfg)',
      kind: 'path',
      required: true,
    },
    {
      name: 'profiles',
      label: 'Profiles folder (logs)',
      kind: 'path',
      required: true,
    },
    { name: 'port', label: 'Game port', kind: 'number', required: false },
    {
      name: 'steamcmd',
      label: 'SteamCMD executable',
      kind: 'path',
      required: true,
      group: 'mods',
    },
    {
      name: 'steamUser',
      label: 'Steam account that owns the game',
      kind: 'text',
      required: true,
      group: 'mods',
    },
    {
      name: 'workshopDirectory',
      label: 'Folder for Workshop downloads',
      kind: 'path',
      required: true,
      group: 'mods',
    },
  ],
  rust: [
    {
      name: 'executable',
      label: 'Server executable (RustDedicated)',
      kind: 'path',
      required: true,
    },
    {
      name: 'serverDirectory',
      label: 'Server folder',
      kind: 'path',
      required: true,
    },
    {
      name: 'identity',
      label: 'Server identity (folder name below server/)',
      kind: 'text',
      required: true,
    },
    {
      name: 'steamcmd',
      label: 'SteamCMD executable, for game updates (optional)',
      kind: 'path',
      required: false,
      group: 'server',
    },
    {
      name: 'autoRestart',
      label: 'Start the server again when it ends by itself',
      kind: 'yes-no',
      required: false,
      group: 'server',
    },
  ],
};

export const toolDescriptions: Record<
  HostProfile,
  Record<keyof HostToolSwitches, string>
> = {
  battleye: {
    server:
      'Start, stop and restart the server, edit its config file, read its logs and keep backups.',
    mods: 'Download Workshop mods with SteamCMD, link them into the server folder and change the mod list.',
  },
  rust: {
    server:
      'Start, stop, restart and update the server, edit server.cfg, read its logs, keep backups and wipe.',
    mods: 'Install Oxide or Carbon, install, update and remove plugins, and edit plugin settings.',
  },
};

/**
 * The answers of one setup. A file of them sets up other hosts without
 * questions. It holds no setup code, password or secret. Without `host`,
 * the values come from the running game server.
 */
export const hostSetupAnswers = z
  .object({
    v: z.literal(1).default(1),
    serverTools: z.boolean().default(false),
    modTools: z.boolean().default(false),
    host: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional(),
  })
  .strict();
export type HostSetupAnswers = z.infer<typeof hostSetupAnswers>;

export async function readHostSetupAnswers(
  file: string,
): Promise<HostSetupAnswers> {
  let value: unknown;
  try {
    value = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch {
    throw new AgentError(
      400,
      'not-configured',
      'The answers file cannot be read as JSON.',
    );
  }
  const parsed = hostSetupAnswers.safeParse(value);
  if (!parsed.success)
    throw new AgentError(
      400,
      'not-configured',
      `The answers file is invalid: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || 'file'}: ${issue.message}`)
        .join(', ')}`,
    );
  return parsed.data;
}

export function hostProfileOf(server: ServerConfig): HostProfile | null {
  return server.profile === 'battleye' || server.profile === 'rust'
    ? server.profile
    : null;
}

/** The fields setup asks for with these groups on. */
export function fieldsFor(
  profile: HostProfile,
  tools: HostToolSwitches,
): HostField[] {
  if (!tools.server && !tools.mods) return [];
  return hostFields[profile].filter(
    (field) => !field.group || tools[field.group],
  );
}

/** Asks one question and returns the typed line, without the line end. */
export type Prompt = (question: string) => Promise<string>;

function yes(value: string, fallback: boolean): boolean | null {
  const answer = value.trim().toLowerCase();
  if (!answer) return fallback;
  if (['y', 'yes'].includes(answer)) return true;
  if (['n', 'no'].includes(answer)) return false;
  return null;
}

async function askYesNo(
  prompt: Prompt,
  question: string,
  fallback: boolean,
): Promise<boolean> {
  for (;;) {
    const answer = yes(
      await prompt(`${question} [${fallback ? 'Y/n' : 'y/N'}] `),
      fallback,
    );
    if (answer !== null) return answer;
  }
}

/** The typed value of one field, or why it is not usable. */
function fieldValue(
  field: HostField,
  text: string,
  platform: NodeJS.Platform,
): { value: string | number | boolean } | { problem: string } {
  if (field.kind === 'path') {
    const path = platform === 'win32' ? win32 : posix;
    return path.isAbsolute(text)
      ? { value: path.normalize(text) }
      : { problem: 'Type the full path.' };
  }
  if (field.kind === 'number') {
    const number = Number(text);
    return Number.isInteger(number) && number >= 1 && number <= 65_535
      ? { value: number }
      : { problem: 'Type a port from 1 to 65535.' };
  }
  if (field.kind === 'yes-no') {
    const answer = yes(text, false);
    return answer === null ? { problem: 'Type y or n.' } : { value: answer };
  }
  return { value: text };
}

/**
 * The editor for the host settings file: `VISUAL` or `EDITOR`, else nano,
 * vim or vi on Linux and Notepad on Windows. Null when none is installed.
 */
export async function findEditor(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  executable: (file: string) => Promise<boolean> = (file) =>
    fs.access(file, fs.constants.X_OK).then(
      () => true,
      () => false,
    ),
): Promise<{ command: string; args: string[]; name: string } | null> {
  const chosen = (env.VISUAL || env.EDITOR || '').trim();
  if (chosen) {
    const [command, ...args] = chosen.split(/\s+/) as [string, ...string[]];
    return {
      command,
      args,
      name: (platform === 'win32' ? win32 : posix).basename(command),
    };
  }
  if (platform === 'win32') {
    const notepad = win32.join(
      env.SystemRoot || 'C:\\Windows',
      'System32',
      'notepad.exe',
    );
    return (await executable(notepad))
      ? { command: notepad, args: [], name: 'Notepad' }
      : null;
  }
  for (const name of ['nano', 'vim', 'vi'])
    for (const folder of (env.PATH ?? '').split(':').filter(Boolean)) {
      const command = posix.join(folder, name);
      if (await executable(command)) return { command, args: [], name };
    }
  return null;
}

/** The host settings as the editor shows them: JSON with a `//` line above each value. */
export function hostSettingsDraft(
  fields: readonly HostField[],
  found: Record<string, string | number | boolean>,
): string {
  const lines = [
    '// Check each value, then save and close the editor.',
    '// Lines that start with // are ignored.',
    '{',
  ];
  fields.forEach((field, index) => {
    const offered = found[field.name];
    const value =
      field.kind === 'yes-no'
        ? offered === true
        : field.kind === 'number'
          ? (offered ?? null)
          : (offered ?? '');
    const needed =
      field.required && (value === '' || value === null) ? ' Needed.' : '';
    lines.push(`  // ${field.label}.${needed}`);
    lines.push(
      `  ${JSON.stringify(field.name)}: ${JSON.stringify(value)}${index < fields.length - 1 ? ',' : ''}`,
    );
  });
  lines.push('}', '');
  return lines.join('\n');
}

/**
 * The values of an edited draft, or what is wrong with it. An optional value
 * left empty is returned as an empty text, which removes it from the file.
 */
export function readHostSettingsDraft(
  text: string,
  fields: readonly HostField[],
  platform: NodeJS.Platform,
):
  | { host: Record<string, string | number | boolean> }
  | { problems: string[] } {
  let body = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
  // A Windows path typed with single backslashes is still read.
  if (platform === 'win32') body = body.replace(/\\+/g, '\\\\');
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { problems: ['The file is not valid JSON.'] };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { problems: ['The file is not valid JSON.'] };
  const typed = value as Record<string, unknown>;
  const host: Record<string, string | number | boolean> = {};
  const problems: string[] = [];
  for (const field of fields) {
    const item = typed[field.name];
    if (item === undefined || item === null || item === '') {
      if (field.required) problems.push(`${field.name} is needed.`);
      else if (field.kind !== 'yes-no') host[field.name] = '';
      continue;
    }
    if (field.kind === 'yes-no') {
      if (typeof item === 'boolean') host[field.name] = item;
      else problems.push(`${field.name} must be true or false.`);
      continue;
    }
    if (typeof item !== 'string' && typeof item !== 'number') {
      problems.push(`${field.name} is not usable.`);
      continue;
    }
    const result = fieldValue(field, String(item).trim(), platform);
    if ('problem' in result)
      problems.push(
        field.kind === 'path'
          ? `${field.name} must be a full path.`
          : `${field.name} must be a port from 1 to 65535.`,
      );
    else host[field.name] = result.value;
  }
  return problems.length ? { problems } : { host };
}

/**
 * Walk through the setup of one server: the two groups of tools, then the
 * host settings file. With an editor the file opens in it, filled with what
 * was found, and is checked when the editor closes. Without one, each value
 * is asked: a value found on this host is offered and Enter keeps it. Every
 * required value must be confirmed or typed.
 */
export async function askHostSetup(options: {
  prompt: Prompt;
  write: (line: string) => void;
  profile: HostProfile;
  /** Values offered: the saved file first, then the running game server. */
  found: Record<string, string | number | boolean>;
  current?: HostToolSwitches;
  platform?: NodeJS.Platform;
  /** Opens the draft in an editor and resolves when the editor closes. */
  editor?: { name: string; open: (file: string) => Promise<void> };
  /** Where the draft is kept while the editor is open. */
  draftFile?: string;
}): Promise<HostSetupAnswers> {
  const { prompt, write, profile } = options;
  const platform = options.platform ?? process.platform;
  const describe = toolDescriptions[profile];
  write('');
  write('Server tools');
  write(`  ${describe.server}`);
  const server = await askYesNo(
    prompt,
    '  Turn on the server tools?',
    options.current?.server ?? false,
  );
  write('');
  write('Mod tools');
  write(`  ${describe.mods}`);
  const mods = await askYesNo(
    prompt,
    '  Turn on the mod tools?',
    options.current?.mods ?? false,
  );
  const answers: HostSetupAnswers = {
    v: 1,
    serverTools: server,
    modTools: mods,
  };
  const fields = fieldsFor(profile, { server, mods });
  if (!fields.length) return answers;
  write('');
  write('Game files');
  if (options.editor && options.draftFile) {
    const draft = options.draftFile;
    await fs.writeFile(draft, hostSettingsDraft(fields, options.found), {
      mode: 0o600,
    });
    try {
      for (;;) {
        write(
          `  Opening the host settings in ${options.editor.name}. Save and close it to continue.`,
        );
        await options.editor.open(draft);
        const result = readHostSettingsDraft(
          await fs.readFile(draft, 'utf8'),
          fields,
          platform,
        );
        if ('host' in result) {
          for (const field of fields) {
            const value = result.host[field.name];
            if (value !== undefined && value !== '')
              write(`  ${field.name}: ${String(value)}`);
          }
          return { ...answers, host: result.host };
        }
        for (const problem of result.problems) write(`    ${problem}`);
        if (!(await askYesNo(prompt, '  Edit the file again?', true)))
          throw new AgentError(400, 'not-configured', 'Setup was stopped.');
      }
    } finally {
      await fs.rm(draft, { force: true });
    }
  }
  write('  Check each value. Press Enter to keep it, or type another.');
  const host: Record<string, string | number | boolean> = {};
  for (const field of fields) {
    const offered = options.found[field.name];
    for (;;) {
      const shown =
        field.kind === 'yes-no'
          ? offered === true
            ? 'Y/n'
            : 'y/N'
          : offered === undefined
            ? field.required
              ? 'not found'
              : 'none'
            : String(offered);
      const typed = (await prompt(`  ${field.label} [${shown}]: `)).trim();
      if (!typed) {
        if (offered !== undefined) host[field.name] = offered;
        else if (field.required) {
          write('    This value is needed.');
          continue;
        }
        break;
      }
      const result = fieldValue(field, typed, platform);
      if ('problem' in result) {
        write(`    ${result.problem}`);
        continue;
      }
      host[field.name] = result.value;
      break;
    }
  }
  return { ...answers, host };
}

/** The saved host settings of a server, when the file exists and is JSON. */
export async function savedHostSettings(
  file: string,
): Promise<Record<string, string | number | boolean>> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(([, item]) =>
        ['string', 'number', 'boolean'].includes(typeof item),
      ),
    ) as Record<string, string | number | boolean>;
  } catch {
    return {};
  }
}

async function replaceFile(file: string, text: string): Promise<void> {
  const path = file.includes('\\') ? win32 : posix;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
  try {
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

export type HostSetupOutcome = {
  serverId: string;
  tools: HostToolSwitches;
  /** The host settings file, when a group of tools is on. */
  file?: string;
  /** True when this run wrote or replaced the file. */
  written: boolean;
};

/**
 * Save the answers for one server: its two switches in `agent.json`, and the
 * host settings file when a group of tools is on. Values the answers do not
 * name stay as the saved file has them, or come from the running game
 * server. Nothing is written when a needed value is missing or not usable.
 */
export async function applyHostSetup(options: {
  config: AgentConfig;
  configFile: string;
  stateDirectory: string;
  serverId: string;
  answers: HostSetupAnswers;
  discovered: DiscoveredInstance[];
}): Promise<HostSetupOutcome> {
  const { config, configFile, answers } = options;
  const server = config.servers.find(
    (item) => item.serverId === options.serverId,
  );
  const profile = server ? hostProfileOf(server) : null;
  if (!server || !profile)
    throw new AgentError(
      400,
      'not-configured',
      `Server ${options.serverId} is not an Arma 3, DayZ or Rust server of this Agent.`,
    );
  const tools = { server: answers.serverTools, mods: answers.modTools };
  const { settingsFile } = bohemiaHostLocations(server.serverId, {
    configFile,
    stateDirectory: options.stateDirectory,
  });
  let written = false;
  if (tools.server || tools.mods) {
    const saved = await savedHostSettings(settingsFile);
    const running =
      options.discovered.find((item) => item.id === server.instance)?.host ??
      {};
    // The saved file keeps options setup does not ask for, such as launchArguments.
    let raw: unknown = {};
    try {
      raw = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    } catch {
      raw = {};
    }
    const settings = {
      ...running,
      ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
      ...saved,
      ...answers.host,
    } as Record<string, unknown>;
    // An empty answer removes an optional value.
    for (const [name, value] of Object.entries(answers.host ?? {}))
      if (value === '') delete settings[name];
    const missing = fieldsFor(profile, tools)
      .filter((field) => field.required && settings[field.name] === undefined)
      .map((field) => field.name);
    if (missing.length)
      throw new AgentError(
        400,
        'not-configured',
        `The host settings need ${missing.join(', ')}. Start the game server so the Agent can find them, or name them in the answers.`,
      );
    const { validHostSettings } = await import('./host-settings');
    validHostSettings(profile, settings);
    const text = `${JSON.stringify(settings, null, 2)}\n`;
    const before = await fs.readFile(settingsFile, 'utf8').catch(() => null);
    if (before !== text) {
      await replaceFile(settingsFile, text);
      written = true;
    }
  }
  const servers = config.servers.map((item) =>
    item.serverId === server.serverId ? { ...item, tools } : item,
  ) as AgentConfig['servers'];
  await writeAgentConfig(configFile, { ...config, servers });
  return {
    serverId: server.serverId,
    tools,
    ...(tools.server || tools.mods ? { file: settingsFile } : {}),
    written,
  };
}
