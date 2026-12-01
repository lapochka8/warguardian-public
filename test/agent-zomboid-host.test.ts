import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  zomboidAgentActions,
  zomboidHostActions,
} from '../vendor/games/zomboid-host';
import {
  setZomboidMemoryMb,
  zomboidLaunch,
  zomboidMemoryMb,
} from '../vendor/games/zomboid-java';
import {
  createZomboidHostController,
  redactZomboidConfig,
  restoreZomboidConfig,
  zomboidHostSettings,
  zomboidHostState,
} from '../src/games/zomboid-host';

// The Project Zomboid game host of the Agent on a temporary server folder.
// No game and no SteamCMD runs: the system calls are replaced.

const launchFile = (memory = '-Xmx3072m', extra: string[] = []) =>
  `${JSON.stringify(
    {
      mainClass: 'zombie/network/GameServer',
      classpath: ['java/.', 'java/projectzomboid.jar'],
      vmArgs: [
        '-Djava.awt.headless=true',
        memory,
        '-Dzomboid.steam=1',
        ...extra,
      ],
      windows: {
        '7': { vmArgs: ['-XX:+UseG1GC'] },
        '10': { vmArgs: ['-XX:+UseZGC'] },
      },
    },
    null,
    '\t',
  )}\n`;

const ini =
  'PVP=true\nPassword=Join-Pass1\nRCONPort=27015\nRCONPassword=Secret-Pass9\nDiscordToken=\nMods=\n';

async function fixture(
  options: {
    steamcmd?: boolean;
    autoRestart?: boolean;
    platform?: 'linux' | 'win32';
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'wg-zomboid-host-'));
  const serverDirectory = join(root, 'server');
  const dataDirectory = join(root, 'Zomboid');
  const world = join(dataDirectory, 'Saves', 'Multiplayer', 'main');
  await mkdir(join(world, 'map', '10'), { recursive: true });
  await mkdir(join(dataDirectory, 'Server'), { recursive: true });
  await mkdir(join(dataDirectory, 'db'), { recursive: true });
  await mkdir(join(dataDirectory, 'Logs'), { recursive: true });
  await mkdir(serverDirectory, { recursive: true });
  await writeFile(join(serverDirectory, 'ProjectZomboid64.json'), launchFile());
  await writeFile(join(dataDirectory, 'Server', 'main.ini'), ini);
  await writeFile(join(dataDirectory, 'Server', 'main_SandboxVars.lua'), 's');
  await writeFile(join(dataDirectory, 'Server', 'other.ini'), 'other');
  await writeFile(join(dataDirectory, 'db', 'main.db'), 'accounts');
  await writeFile(join(world, 'map', '10', '20.bin'), 'chunk');
  await writeFile(join(world, 'map_ver.bin'), 'version');
  await writeFile(join(world, 'players.db'), 'characters');
  await writeFile(
    join(dataDirectory, 'server-console.txt'),
    'LOG : RCON password Secret-Pass9 loaded\nSERVER STARTED\n',
  );
  await writeFile(
    join(dataDirectory, 'Logs', '29-11-26_20-21-19_user.txt'),
    '[29-11-26 20:21:19.889] 76561198000000001 "ada" fully connected (1,2,0).\n',
  );
  await writeFile(join(dataDirectory, 'Logs', 'notes.md'), 'not a log');
  const settingsFile = join(root, 'main.json');
  const settings = zomboidHostSettings.parse({
    serverDirectory,
    dataDirectory,
    serverName: 'main',
    ...(options.steamcmd ? { steamcmd: join(root, 'steamcmd.sh') } : {}),
    autoRestart: !!options.autoRestart,
    launchArguments: ['-port 16261', '-nosteam'],
  });
  await writeFile(settingsFile, JSON.stringify(settings));
  let clock = 1_800_000_000_000;
  let nextPid = 100;
  const alive = new Set<number>();
  const spawned: {
    file: string;
    args: string[];
    env?: Readonly<Record<string, string>>;
  }[] = [];
  const calls = { quits: 0, saves: 0 };
  const steam: { ran?: () => Promise<void> } = {};
  let externalRunning = false;
  const controller = await createZomboidHostController({
    serverId: 'main',
    settings,
    settingsFile,
    stateDirectory: join(root, 'state'),
    startCheckMs: 1_000,
    stopWaitMs: 2_000,
    save: async () => {
      calls.saves += 1;
    },
    quit: async () => {
      calls.quits += 1;
      alive.clear();
    },
    externalRunning: () => externalRunning,
    system: {
      platform: options.platform ?? 'linux',
      spawn(file, args, spawnOptions) {
        spawned.push({ file, args: [...args], env: spawnOptions.env });
        const child = new EventEmitter() as EventEmitter & {
          pid: number;
          unref(): void;
          kill(): void;
          stdout: null;
          stderr: null;
        };
        child.pid = nextPid += 1;
        child.unref = () => undefined;
        child.kill = () => undefined;
        child.stdout = null;
        child.stderr = null;
        if (file.endsWith('steamcmd.sh'))
          void (steam.ran?.() ?? Promise.resolve()).then(() =>
            child.emit('exit', 0),
          );
        else alive.add(child.pid);
        return child as never;
      },
      alive: (pid) => alive.has(pid),
      terminate: (pid) => void alive.delete(pid),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  });
  return {
    root,
    serverDirectory,
    dataDirectory,
    world,
    settingsFile,
    controller,
    spawned,
    alive,
    calls,
    steam,
    advance: (ms: number) => {
      clock += ms;
    },
    external: (value: boolean) => {
      externalRunning = value;
    },
    async run(command: Record<string, unknown>) {
      const receipt = await controller.execute(command);
      await controller.idle();
      const status = await controller.read('status', new URLSearchParams());
      return {
        receipt,
        job: (status as { job: { state: string; message: string } | null }).job,
      };
    },
    async done() {
      await controller.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const none = new URLSearchParams();

void test('the host settings take extra launch parameters but not the managed ones', () => {
  const base = { serverDirectory: '/srv/pz', dataDirectory: '/srv/Zomboid' };
  const parsed = zomboidHostSettings.parse(base);
  assert.equal(parsed.serverName, 'servertest');
  assert.equal(parsed.branch, 'stable');
  assert.equal(parsed.autoRestart, false);
  for (const argument of [
    '-servername other',
    '-cachedir=/tmp',
    '-statistic 5',
    'port 1',
    '-port "1"',
    '-a\nb',
  ])
    assert.equal(
      zomboidHostSettings.safeParse({ ...base, launchArguments: [argument] })
        .success,
      false,
      argument,
    );
  assert.equal(
    zomboidHostSettings.safeParse({ ...base, serverName: '../x' }).success,
    false,
  );
  // A state file without any field is a stopped server.
  assert.deepEqual(zomboidHostState.parse({}), {
    v: 1,
    pid: null,
    startedAt: null,
    job: null,
    history: [],
    wanted: false,
    restarts: [],
  });
});

void test('the launch file gives the Java command and the memory limit', () => {
  const linux = zomboidLaunch(launchFile(), 'linux')!;
  assert.deepEqual(linux.vmArgs, [
    '-Djava.awt.headless=true',
    '-Xmx3072m',
    '-Dzomboid.steam=1',
  ]);
  assert.equal(linux.mainClass, 'zombie.network.GameServer');
  assert.deepEqual(zomboidLaunch(launchFile(), 'win32')!.vmArgs.slice(-1), [
    '-XX:+UseZGC',
  ]);
  assert.equal(zomboidLaunch('{}', 'linux'), null);
  assert.equal(zomboidMemoryMb(launchFile()), 3072);
  assert.equal(zomboidMemoryMb(launchFile('-Xmx8g')), 8192);
  assert.equal(zomboidMemoryMb(launchFile('-Dnone=1')), null);
  const raised = setZomboidMemoryMb(launchFile('-Xmx8g', ['-Xms8g']), 4096)!;
  assert.equal(zomboidMemoryMb(raised), 4096);
  // A starting size above the limit would keep Java from starting.
  assert.ok(raised.includes('"-Xms4096m"'));
  assert.ok(raised.includes('"-XX:+UseZGC"'));
  assert.ok(raised.includes('\t"mainClass"'));
  assert.equal(setZomboidMemoryMb(launchFile(), 3072), launchFile());
  assert.equal(setZomboidMemoryMb(launchFile(), 512), null);
  assert.equal(setZomboidMemoryMb('not json', 4096), null);
  assert.ok(
    setZomboidMemoryMb(launchFile('-Dnone=1'), 2048)!.includes('"-Xmx2048m"'),
  );
});

void test('a start runs Java with what the launch file names', async () => {
  const host = await fixture();
  try {
    const { job } = await host.run({ action: 'start' });
    assert.equal(job?.state, 'succeeded');
    const [launch] = host.spawned;
    assert.equal(
      launch!.file,
      join(host.serverDirectory, 'jre64', 'bin', 'java'),
    );
    assert.deepEqual(launch!.args, [
      '-Djava.awt.headless=true',
      '-Xmx3072m',
      '-Dzomboid.steam=1',
      '-cp',
      'java/.:java/projectzomboid.jar',
      'zombie.network.GameServer',
      '-statistic',
      '0',
      '-servername',
      'main',
      `-cachedir=${host.dataDirectory}`,
      '-port',
      '16261',
      '-nosteam',
    ]);
    assert.ok(
      launch!.env?.LD_LIBRARY_PATH?.startsWith(
        join(host.serverDirectory, 'linux64'),
      ),
    );
    const status = await host.controller.read('status', none);
    assert.deepEqual(
      {
        running: (status as { running: boolean }).running,
        managed: (status as { managed: boolean }).managed,
        branch: (status as { updateBranch?: string | null }).updateBranch,
      },
      { running: true, managed: true, branch: 'stable' },
    );
    // A second start is refused.
    const again = await host.run({ action: 'start' });
    assert.equal(again.job?.state, 'failed');
  } finally {
    await host.done();
  }
});

void test('on Windows the class path and the Java options follow Windows', async () => {
  const host = await fixture({ platform: 'win32' });
  try {
    await host.run({ action: 'start' });
    const [launch] = host.spawned;
    assert.ok(launch!.file.endsWith('java.exe'));
    assert.ok(launch!.args.includes('java/.;java/projectzomboid.jar'));
    assert.ok(launch!.args.includes('-XX:+UseZGC'));
    assert.equal(launch!.env, undefined);
  } finally {
    await host.done();
  }
});

void test('a stop asks the server to save and quit, and leaves a foreign server alone', async () => {
  const host = await fixture();
  try {
    await host.run({ action: 'start' });
    const stopped = await host.run({ action: 'stop', confirmation: 'main' });
    assert.equal(stopped.job?.message, 'Stopped.');
    assert.equal(host.calls.quits, 1);
    assert.equal(host.alive.size, 0);
    // A server someone else started is reported, and never stopped.
    host.external(true);
    const status = await host.controller.read('status', none);
    assert.deepEqual(
      [
        (status as { running: boolean }).running,
        (status as { managed: boolean }).managed,
      ],
      [true, false],
    );
    const foreign = await host.run({ action: 'stop', confirmation: 'main' });
    assert.equal(foreign.job?.state, 'failed');
    assert.equal((await host.run({ action: 'start' })).job?.state, 'failed');
  } finally {
    await host.done();
  }
});

void test('a server that ends by itself is started again, three times in ten minutes', async () => {
  const host = await fixture({ autoRestart: true });
  try {
    await host.run({ action: 'start' });
    for (let crash = 0; crash < 3; crash += 1) {
      host.alive.clear();
      assert.equal(await host.controller.watch(), true);
      await host.controller.idle();
      assert.equal(host.alive.size, 1);
    }
    host.alive.clear();
    assert.equal(await host.controller.watch(), false);
    // After a stop from WarGuardian nothing starts it again.
    host.advance(700_000);
    assert.equal(await host.controller.watch(), false);
    assert.equal(host.spawned.length, 4);
  } finally {
    await host.done();
  }
});

void test('an update runs SteamCMD on the chosen branch and keeps the memory limit', async () => {
  const host = await fixture({ steamcmd: true });
  try {
    const launch = join(host.serverDirectory, 'ProjectZomboid64.json');
    await writeFile(
      launch,
      launchFile('-Xmx6144m', ['-javaagent:ZombieBuddy.jar=policy=allow-all']),
    );
    await host.run({ action: 'start' });
    // SteamCMD puts the launch file of the game back.
    host.steam.ran = () => writeFile(launch, launchFile('-Xmx3072m'));
    const { job } = await host.run({
      action: 'update',
      branch: 'unstable',
      confirmation: 'main',
    });
    assert.equal(job?.state, 'succeeded');
    assert.equal(job?.message, 'Updated. Server started.');
    const steam = host.spawned.find((entry) =>
      entry.file.endsWith('steamcmd.sh'),
    )!;
    assert.deepEqual(steam.args, [
      '+force_install_dir',
      host.serverDirectory,
      '+login',
      'anonymous',
      '+app_update',
      '380870',
      '-beta',
      'unstable',
      'validate',
      '+quit',
    ]);
    const after = await readFile(launch, 'utf8');
    assert.equal(zomboidMemoryMb(after), 6144);
    assert.ok(after.includes('-javaagent:ZombieBuddy.jar=policy=allow-all'));
    // The branch is kept for the next update, and the server runs again.
    assert.equal(
      JSON.parse(await readFile(host.settingsFile, 'utf8')).branch,
      'unstable',
    );
    assert.equal(host.calls.quits, 1);
    assert.equal(host.alive.size, 1);
    host.steam.ran = undefined;
    await host.run({
      action: 'update',
      branch: 'stable',
      confirmation: 'main',
    });
    const second = host.spawned
      .filter((entry) => entry.file.endsWith('steamcmd.sh'))
      .pop()!;
    assert.deepEqual(second.args.slice(6, 8), ['-beta', 'public']);
  } finally {
    await host.done();
  }
});

void test('an update without SteamCMD is refused', async () => {
  const host = await fixture();
  try {
    const { job } = await host.run({ action: 'update', confirmation: 'main' });
    assert.equal(job?.state, 'failed');
    assert.match(job!.message, /steamcmd/);
  } finally {
    await host.done();
  }
});

void test('a backup holds the whole save, and a restore keeps the replaced world', async () => {
  const host = await fixture();
  try {
    const made = await host.run({ action: 'backup', name: 'Before event' });
    assert.equal(made.job?.message, 'Backed up 6 files.');
    const { backups } = (await host.controller.read('backups', none)) as {
      backups: { id: string; name: string; files: number }[];
    };
    assert.equal(backups.length, 1);
    assert.equal(backups[0]!.name, 'Before event');
    const id = backups[0]!.id;
    // The world changes after the backup.
    await writeFile(join(host.world, 'map', '10', '21.bin'), 'new chunk');
    await writeFile(join(host.world, 'players.db'), 'changed');
    await writeFile(
      join(host.dataDirectory, 'Server', 'main.ini'),
      'PVP=false\n',
    );
    await host.run({ action: 'start' });
    const refused = await host.run({
      action: 'restore',
      id,
      confirmation: 'main',
    });
    assert.equal(refused.job?.message, 'Stop the server first.');
    await host.run({ action: 'stop', confirmation: 'main' });
    const restored = await host.run({
      action: 'restore',
      id,
      confirmation: 'main',
    });
    assert.equal(restored.job?.message, 'Restored 6 files.');
    assert.equal(
      await readFile(join(host.world, 'players.db'), 'utf8'),
      'characters',
    );
    assert.deepEqual(await readdir(join(host.world, 'map', '10')), ['20.bin']);
    assert.equal(
      await readFile(join(host.dataDirectory, 'Server', 'main.ini'), 'utf8'),
      ini,
    );
    // The world the restore replaced stays on the host.
    assert.equal(
      await readFile(
        join(`${host.world}.wg-previous`, 'map', '10', '21.bin'),
        'utf8',
      ),
      'new chunk',
    );
    // Another server's settings are in no backup.
    assert.equal(
      await readFile(join(host.dataDirectory, 'Server', 'other.ini'), 'utf8'),
      'other',
    );
    await host.controller.execute({
      action: 'remove-backup',
      id,
      confirmation: 'main',
    });
    assert.deepEqual(await host.controller.read('backups', none), {
      backups: [],
    });
    await assert.rejects(
      host.controller.execute({
        action: 'remove-backup',
        id: '../state',
        confirmation: 'main',
      }),
    );
  } finally {
    await host.done();
  }
});

void test('a backup of a running server asks it to save first', async () => {
  const host = await fixture();
  try {
    await host.run({ action: 'start' });
    await host.run({ action: 'backup', name: '' });
    assert.equal(host.calls.saves, 1);
  } finally {
    await host.done();
  }
});

void test('a map wipe keeps the characters and a full wipe removes them', async () => {
  const host = await fixture();
  try {
    await host.run({ action: 'start' });
    const map = await host.run({
      action: 'wipe',
      kind: 'map',
      confirmation: 'main',
    });
    assert.equal(map.job?.message, 'Wiped. Server started.');
    assert.deepEqual(await readdir(host.world), ['players.db']);
    // The wipe made a backup first and stopped the server for it.
    const { backups } = (await host.controller.read('backups', none)) as {
      backups: { name: string }[];
    };
    assert.deepEqual(
      backups.map((backup) => backup.name),
      ['Before map wipe'],
    );
    assert.equal(host.calls.quits, 1);
    await host.run({ action: 'stop', confirmation: 'main' });
    await host.run({ action: 'wipe', kind: 'full', confirmation: 'main' });
    assert.deepEqual(
      await readdir(join(host.dataDirectory, 'Saves', 'Multiplayer')),
      [],
    );
    const missing = await host.run({
      action: 'wipe',
      kind: 'full',
      confirmation: 'main',
    });
    assert.equal(missing.job?.message, 'The world was not found.');
  } finally {
    await host.done();
  }
});

void test('the config hides its passwords and puts them back on save', async () => {
  assert.deepEqual(
    [...redactZomboidConfig(ini).secrets],
    [
      ['Password', 'Join-Pass1'],
      ['RCONPassword', 'Secret-Pass9'],
    ],
  );
  assert.throws(() =>
    restoreZomboidConfig('RCONPassword=[unchanged secret]\n', new Map()),
  );
  const host = await fixture();
  try {
    const config = (await host.controller.read('config', none)) as {
      revision: string;
      file: string;
      text: string;
    };
    assert.equal(config.file, 'main.ini');
    assert.equal(
      config.revision,
      createHash('sha256').update(ini).digest('hex'),
    );
    assert.ok(!config.text.includes('Secret-Pass9'));
    assert.ok(!config.text.includes('Join-Pass1'));
    assert.ok(config.text.includes('RCONPassword=[unchanged secret]'));
    await assert.rejects(
      host.controller.execute({
        action: 'save-config',
        revision: 'a'.repeat(64),
        text: config.text,
      }),
      /changed/,
    );
    const saved = await host.controller.execute({
      action: 'save-config',
      revision: config.revision,
      text: config.text.replace('PVP=true', 'PVP=false'),
    });
    assert.equal(saved.message, 'Saved.');
    const file = join(host.dataDirectory, 'Server', 'main.ini');
    assert.equal(
      await readFile(file, 'utf8'),
      ini.replace('PVP=true', 'PVP=false'),
    );
    assert.equal(await readFile(`${file}.wg-previous`, 'utf8'), ini);
  } finally {
    await host.done();
  }
});

void test('the logs list the console log first and hide the passwords', async () => {
  const host = await fixture();
  try {
    const logs = (await host.controller.read('logs', none)) as {
      files: { name: string }[];
      name: string | null;
      text: string;
    };
    assert.deepEqual(
      logs.files.map((file) => file.name),
      ['server-console.txt', '29-11-26_20-21-19_user.txt'],
    );
    assert.equal(logs.name, 'server-console.txt');
    assert.ok(logs.text.includes('[redacted]'));
    assert.ok(!logs.text.includes('Secret-Pass9'));
    const user = (await host.controller.read(
      'logs',
      new URLSearchParams({ name: '29-11-26_20-21-19_user.txt' }),
    )) as { text: string };
    assert.ok(user.text.includes('fully connected'));
    for (const name of ['notes.md', '../Server/main.ini', 'missing.txt'])
      await assert.rejects(
        host.controller.read('logs', new URLSearchParams({ name })),
        /not available/,
        name,
      );
  } finally {
    await host.done();
  }
});

void test('the memory limit is read from and written to the launch file', async () => {
  const host = await fixture();
  try {
    assert.deepEqual(await host.controller.read('memory', none), {
      megabytes: 3072,
    });
    const saved = await host.controller.execute({
      action: 'set-memory',
      megabytes: 8192,
    });
    assert.equal(saved.message, 'Saved.');
    assert.deepEqual(await host.controller.read('memory', none), {
      megabytes: 8192,
    });
    const launch = join(host.serverDirectory, 'ProjectZomboid64.json');
    assert.equal(await readFile(`${launch}.wg-previous`, 'utf8'), launchFile());
    await host.run({ action: 'start' });
    assert.ok(host.spawned[0]!.args.includes('-Xmx8192m'));
    assert.equal(
      (await host.controller.execute({ action: 'set-memory', megabytes: 4096 }))
        .message,
      'Saved. Restart to apply.',
    );
    await assert.rejects(
      host.controller.execute({ action: 'set-memory', megabytes: 12 }),
    );
  } finally {
    await host.done();
  }
});

void test('the Agent runs its own actions and refuses those of file access', async () => {
  const host = await fixture();
  try {
    for (const action of zomboidHostActions.filter(
      (name) => !zomboidAgentActions.has(name),
    ))
      await assert.rejects(
        host.controller.execute({ action, confirmation: 'main' }),
        /not valid/,
        action,
      );
    for (const resource of ['mods', 'world-options', 'accounts'] as const)
      await assert.rejects(
        host.controller.read(resource, none),
        /WarGuardian Agent/,
      );
    await assert.rejects(
      host.controller.execute({ action: 'start', extra: true }),
      /not valid/,
    );
  } finally {
    await host.done();
  }
});

void test('a job that ran when the Agent stopped is reported as unknown', async () => {
  const host = await fixture();
  try {
    const stateDirectory = join(host.root, 'state');
    await writeFile(
      join(stateDirectory, 'state.json'),
      JSON.stringify({
        pid: null,
        job: {
          id: 'a',
          action: 'update',
          state: 'running',
          message: 'Running',
          startedAt: 1,
          finishedAt: null,
        },
      }),
    );
    const again = await createZomboidHostController({
      serverId: 'main',
      settings: zomboidHostSettings.parse({
        serverDirectory: host.serverDirectory,
        dataDirectory: host.dataDirectory,
        serverName: 'main',
      }),
      stateDirectory,
    });
    const status = (await again.read('status', none)) as {
      job: { state: string } | null;
    };
    assert.equal(status.job?.state, 'unknown');
    await again.close();
  } finally {
    await host.done();
  }
});
