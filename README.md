# WarGuardian Agent

The WarGuardian Agent connects game servers on your host to
[WarGuardian](https://warguardian.app). It runs beside the game, keeps the
RCON session on this host and polls WarGuardian over HTTPS. It opens no
inbound port.

The Agent is source available under the PolyForm Shield License 1.0.0 in
[LICENSE](LICENSE). You may use and change it to run your own servers with
WarGuardian, but not in a competing product.

## Supported games

| Game                       | Profile           | Hosts          |
| -------------------------- | ----------------- | -------------- |
| Arma Reforger (Beta)       | `arma-reforger`   | Linux          |
| Arma 3 (Beta), DayZ (Beta) | `battleye`        | Linux, Windows |
| Rust (Beta)                | `rust`            | Linux, Windows |
| Project Zomboid (Beta)     | `project-zomboid` | Linux, Windows |

A WARDOGS server connects to WarGuardian by RCON and does not use the
Agent.

## What the Agent does

- Finds running game servers and their RCON ports. It sends WarGuardian the
  game and its ports, never the password or local paths.
- Uses a BattlEye file only from the `-bepath` or `-profiles` folder of the
  server process, or from its game folder. The file must belong to the
  account that runs the game, and no link may lead to it. Setup prints the
  folder it chose.
- For Rust, takes the RCON port from the launch line or from
  `server/<identity>/cfg/server.cfg` of the server process. The server needs
  `+rcon.web 1`.
- For Project Zomboid, takes the RCON port and password from the server
  `.ini` that its entry or its host settings name. Setup does not find a
  Project Zomboid server by itself.
- Reads the RCON password from the game configuration on every login. The
  password never leaves the host. A Rust password set only on the launch line
  is kept in the Agent settings on this host.
- Runs only the operations WarGuardian defines: reading players and bans,
  kicking, messaging, banning and unbanning. It builds every command line
  itself. On Rust it also sends the server tools of WarGuardian, such as
  plugin reloads, permissions and server settings, each from a fixed form.
  On Project Zomboid it sends the server tools the same way: saves, the
  weather, server options, accounts and the actions on one player.
- Checks the target player and sends the command in the same RCON login.
- On DayZ, reads player positions from the server admin log (`.ADM`) for
  the staff player map. It keeps only the newest position of each player, in
  memory, and sends it when WarGuardian asks.
- Authenticates every request with the server secret and checks every
  response.
- Installs a new version only when the manifest that WarGuardian signs and
  the `SHA256SUMS` of the release, signed with the release key, both name
  the SHA-256 of the download. A version that does not reach WarGuardian
  within two minutes is replaced by the previous one. A release that
  failed its health check on this host is held back for a day, by the Agent
  and by the installer. The Agent tries a new build of that release sooner.

## What the Agent does not do

- It accepts no raw RCON command and never sends `#shutdown`.
- It opens no listening port and forwards no other traffic.
- It sends no password to WarGuardian. From Arma 3 and DayZ server logs
  (`.rpt`) it sends only the name and Steam ID of each joining player.
  From the DayZ admin log it sends only each player's name, DayZ ID,
  newest position and whether the player is dead. It also sends the map
  name, the map size and whether the admin log and its player list are on.
  From the Project Zomboid log files of connections, chat and kills it
  sends the new lines, because that server prints none of them on its
  console.
  Files and logs leave the host only through the game host tools below.
- It does not change game configuration, except through the Arma Reforger,
  Arma 3, DayZ, Rust and Project Zomboid host tools that you use in
  WarGuardian.
- The installer changes no folder permissions and no file other than the
  RCON files of the servers that you set up.

## Install on Linux

1. Open the server in WarGuardian and choose **Set up the WarGuardian Agent**.
2. Copy the command from the setup card and run it on the game host:

   ```sh
   curl -fsSL https://github.com/lapochka8/warguardian-public/releases/download/agent-v<version>/install.sh |
     sudo bash -s -- --panel https://warguardian.app
   ```

3. Enter the setup code from the card when the installer asks for it.
4. Wait for **Connected** on the setup card.

The code expires after 15 minutes and works once. The installer reads it
from the terminal, so it does not appear in the process list. For an
unattended install, write the code to a file that only root can read and
pass `--code-file FILE`. `--panel` names your WarGuardian address. It
defaults to `https://warguardian.app`.

The installer needs systemd, OpenSSL 3 and an x64 or arm64 processor. Before
it changes anything on the host, it downloads `SHA256SUMS`, `SHA256SUMS.sig`
and the Agent from the same release. It then checks:

1. the Ed25519 signature of `SHA256SUMS` with the release key in
   `install.sh`;
2. that `SHA256SUMS` belongs to this version;
3. the SHA-256 of the Agent.

It stops at the first check that fails. Then it creates the
`warguardian-agent` account and connects the host with the code.

Root owns the program in `/opt/warguardian-agent`. The service runs and
updates itself in `/opt/warguardian-agent/service`, which the
`warguardian-agent` account owns. The installer never runs a file from that
folder as root. It runs setup as the account, in a session without your
terminal.

The installer looks for running game servers as root and lists each one
with its ID. The `warguardian-agent` account then gets read access to
exactly the RCON file of the server that the code sets up, with `setfacl`:

- Arma 3 and DayZ: `BEServer_x64*.cfg` in the BattlEye folder.

The installer grants access only when the file belongs to the game: owned
by the account that runs the game server, with no link on the way. It prints
the path it grants. Folders and other files keep their permissions. When
`setfacl` is missing, the file does not pass these checks, or a folder on the
way is closed to the account, the installer names each file or folder that
needs a change. BattlEye renames its file while the server runs, so the
account must also be able to list the BattlEye folder.

## Run without root, for example in a container

The Agent does not need root. On a host without root, or with a read-only
`/etc`, `/opt` and `/var`, run the installer as the account that runs the
game server, without `sudo`:

```sh
curl -fsSL https://github.com/lapochka8/warguardian-public/releases/download/agent-v<version>/install.sh |
  bash -s -- --home /srv/warguardian
```

The installer checks the download as it does with root. It then puts the
Agent, `agent.json`, `hosts/` and `state/` in the `--home` folder and sets
the server up with the code. It creates no account and no service, and
changes nothing outside that folder. Without `--home` it uses
`warguardian-agent` in the home folder of the account.

Start the Agent with the command the installer prints:

```sh
/srv/warguardian/warguardian-agent run --home /srv/warguardian
```

| Option             | Use                                                         |
| ------------------ | ----------------------------------------------------------- |
| `--home DIR`       | The folder for the Agent and its files.                     |
| `--code-file FILE` | Reads the setup code from a file when there is no terminal. |
| `--answers FILE`   | Takes the setup answers from a file. Nothing is asked.      |
| `--defaults`       | Asks nothing and leaves the server and mod tools off.       |
| `--run`            | Starts the Agent in the foreground when setup has finished. |

`warguardian-agent config --home DIR` shows the files in use and what is on
for each server.

The Agent must see the game server process and read its RCON file, so run
it in the same container as the game or share the process namespace and the
game files with it. It logs to standard output and opens no port.

Installed this way the Agent still updates itself. `run` stays as a small
parent process and starts the Agent as its child. A signed update is saved
in `versions/` inside the folder, the child ends, and the parent starts the
new version. A version that does not report healthy within two minutes is
replaced by the previous one. Nothing outside the folder is written.
`"update": { "enabled": false }` in `agent.json` turns this off.

On Windows, without an administrator, run `warguardian-agent-win-x64.exe`
from the release the same way:

```bat
warguardian-agent-win-x64.exe setup --home C:\servers\warguardian
warguardian-agent-win-x64.exe run --home C:\servers\warguardian
```

## Guided setup

`warguardian-agent setup` walks through the setup in the terminal. The
installers run it for you. Run it again at any time to change the answers.

```text
WarGuardian Agent 1.2.0 setup
Settings: /srv/warguardian/agent.json

Connect this host
  WarGuardian address [https://warguardian.app]:
  Setup code from the setup card (hidden):
  Set up server-0123456789abcdef01234567 (rust).

Server tools
  Start, stop, restart and update the server, edit server.cfg, read its logs, keep backups and wipe.
  Turn on the server tools? [y/N] y

Mod tools
  Install Oxide or Carbon, install, update and remove plugins, and edit plugin settings.
  Turn on the mod tools? [y/N] n

Game files
  Opening the host settings in nano. Save and close it to continue.
```

With a group of tools on, setup opens the host settings file in your editor,
filled with what the running game server shows and what the file already
holds:

```jsonc
// Check each value, then save and close the editor.
// Lines that start with // are ignored.
{
  // Server executable (RustDedicated).
  "executable": "/srv/rust/RustDedicated",
  // Server folder.
  "serverDirectory": "/srv/rust",
  // Server identity (folder name below server/).
  "identity": "main",
  // SteamCMD executable, for game updates (optional).
  "steamcmd": "",
  // Start the server again when it ends by itself.
  "autoRestart": false,
}
```

Setup checks the file when the editor closes. It names each value that is
missing or not a full path and offers to open the file again. Nothing is
saved until the file is correct.

The editor is `VISUAL` or `EDITOR`, else nano, vim or vi on Linux and
Notepad on Windows. Without an editor, or with `--no-editor`, setup asks for
each value in the terminal: Enter keeps the value shown.

- The server tools and the mod tools are separate, and both are off until
  you turn them on. With both off the Agent manages RCON only and changes
  no game file.
- A value that is needed and was not found is marked `Needed.` and must be
  filled in. An optional value left empty is removed from the file.
- Setup writes the two switches to `agent.json` and the values to
  `hosts/<server>.json`. Options it does not ask for, such as
  `launchArguments`, stay in the file. Restart the Agent afterwards.
- With root, the installer asks the same questions and writes the file in
  `/etc/warguardian/hosts`. The `warguardian-agent` account still needs
  write access to the server folder, which the installer does not grant.

| Option                | Use                                               |
| --------------------- | ------------------------------------------------- |
| `--server ID`         | The server to set up, when several are set up.    |
| `--answers FILE`      | Takes the answers from a file. Nothing is asked.  |
| `--save-answers FILE` | Writes the answers to a file for other hosts.     |
| `--defaults`          | Asks nothing and leaves both groups of tools off. |
| `--no-editor`         | Asks for each value instead of opening an editor. |
| `--code-stdin`        | Reads a setup code from standard input first.     |

## Set up many hosts

Answer the questions once and save them, then use the file on every other
host. The file holds no setup code, password or key.

```sh
warguardian-agent setup --save-answers answers.json
```

```json
{
  "v": 1,
  "serverTools": true,
  "modTools": false,
  "host": {
    "executable": "/srv/rust/RustDedicated",
    "serverDirectory": "/srv/rust",
    "identity": "main"
  }
}
```

A value that `host` does not name comes from the running game server of
each host, so one file serves hosts with different folders when you leave
`host` out. On each host, with a new setup code in a file that only its
owner can read:

```sh
curl -fsSL https://github.com/lapochka8/warguardian-public/releases/download/agent-v<version>/install.sh |
  bash -s -- --home /srv/warguardian --code-file /srv/code --answers /srv/answers.json --run
```

Setup stops without a change when a needed value is missing or is not a
full path, and names the value.

## Settings

| Setting                          | Where           | Default        | Use                                                                    |
| -------------------------------- | --------------- | -------------- | ---------------------------------------------------------------------- |
| `--home DIR`                     | Command line    | System folders | One folder for `agent.json`, `hosts/` and `state/`.                    |
| `WARGUARDIAN_AGENT_HOME`         | Environment     | System folders | The same as `--home`.                                                  |
| `--config FILE`                  | Command line    | `agent.json`   | Another settings file. Host settings are read from `hosts/` beside it. |
| `"update": { "enabled": false }` | `agent.json`    | On             | Stops self-updates and the notice of a newer version.                  |
| `"tools": { "server": false }`   | Server entry    | Set by setup   | Turns the server tools of that server off.                             |
| `"tools": { "mods": false }`     | Server entry    | Set by setup   | Turns the mod tools of that server off.                                |
| `hosts/<server>.json`            | Settings folder | Absent         | The game files of that Arma 3, DayZ or Rust server.                    |

A group of tools runs for a server only when it is on and the host settings
file exists. A server entry saved by an earlier Agent has no `tools` and
keeps both groups on, as before.

| Group        | Arma 3 and DayZ                                    | Rust                                                            |
| ------------ | -------------------------------------------------- | --------------------------------------------------------------- |
| Server tools | Start, stop, restart, config file, logs, backups   | Start, stop, restart, update, `server.cfg`, logs, backups, wipe |
| Mod tools    | Workshop downloads, the mod list, apply and revert | Oxide or Carbon, plugins and plugin settings                    |

## The settings file

Setup writes `agent.json`. You edit it only to add what setup could not
find. Restart the Agent after a change. The first
server sits at the top of the file and further servers in `servers`.

```json
{
  "v": 2,
  "panel": "https://warguardian.app",
  "serverId": "server-0123456789abcdef01234567",
  "secret": "wga_...",
  "profile": "rust",
  "game": "rust",
  "instance": "rust-0123456789",
  "serverConfig": "/srv/rust/server/main/cfg/server.cfg",
  "tools": { "server": true, "mods": false },
  "update": { "enabled": true }
}
```

| Field      | Use                                                                                 |
| ---------- | ----------------------------------------------------------------------------------- |
| `v`        | The file version, always `2`.                                                       |
| `panel`    | Your WarGuardian address.                                                           |
| `serverId` | The server in WarGuardian. Setup writes it.                                         |
| `secret`   | The key of this server. Setup writes it. Keep it private.                           |
| `profile`  | `battleye` (Arma 3, DayZ), `rust`, `project-zomboid`, `arma-reforger` or `wardogs`. |
| `game`     | `arma3`, `dayz`, `rust` or `project-zomboid`.                                       |
| `instance` | The local game server that setup found.                                             |
| `servers`  | Further servers on this host, each with the server fields above.                    |
| `update`   | `{ "enabled": false }` stops self-updates.                                          |
| `tools`    | The server tools and the mod tools of this server, each on or off.                  |

Where the Agent finds RCON:

| Game         | Field            | Use                                                                |
| ------------ | ---------------- | ------------------------------------------------------------------ |
| Arma 3, DayZ | `battleyeConfig` | `BEServer_x64.cfg`, or the BattlEye folder that holds it.          |
| Arma 3, DayZ | `logDirectory`   | The profiles folder with the `.rpt` logs, for Steam IDs.           |
| Rust         | `serverConfig`   | The `server.cfg` with `rcon.password` and `rcon.port`.             |
| Rust         | `rconPassword`   | The password, when it is not in `server.cfg`.                      |
| All three    | `rconHost`       | An address of this host, when RCON does not listen on `127.0.0.1`. |
| All three    | `rconPort`       | The port, when the game file does not name it.                     |

The Agent reads the password from the game file at each login and never
sends it to WarGuardian. A field the file does not accept stops the Agent
with a message about that field.

The host settings files are described under
[Arma 3 and DayZ hosts](#arma-3-and-dayz-hosts) and [Rust hosts](#rust-hosts).

## Install on Windows

1. Download `WarGuardianAgentSetup-<version>.exe` from the
   [releases](https://github.com/lapochka8/warguardian-public/releases).
2. Check it as shown in [Verify a download](#verify-a-download).
3. Run it as an administrator.
4. Enter the WarGuardian address and the setup code.
5. Wait for **Connected** on the setup card.

The installer puts the Agent in `C:\Program Files\WarGuardian Agent` and its
settings in `C:\ProgramData\WarGuardian`. The **WarGuardian Agent** service
runs as the virtual account `NT SERVICE\WarGuardianAgent`. That account may:

- read the settings and write the Agent's state and logs;
- install updates in its `versions` folder;
- read the RCON files of the servers set up on this host, and list their
  BattlEye folders.

Administrators and SYSTEM keep full control of both folders. Setup stops
when `C:\ProgramData\WarGuardian` already exists and another account owns
it. Remove that folder and run setup again.

For an unattended install, pass the code and address:

```bat
WarGuardianAgentSetup-<version>.exe /VERYSILENT /CODE=WG-XXXXX-XXXXX /PANEL=https://warguardian.app
```

## Add another server on the same host

Create a new code for that server in WarGuardian and run the same command
again. Enter the new code when the installer asks for it.

The installer adds the server to `/etc/warguardian/agent.json` and keeps the
servers that are already set up. One `warguardian-agent` service runs them
all. If several servers of the same game run on the host, the next code takes
a server that no other binding uses. To choose one, add `--instance` with an
ID that the installer listed:

```sh
curl -fsSL https://github.com/lapochka8/warguardian-public/releases/download/agent-v<version>/install.sh |
  sudo bash -s -- --panel https://warguardian.app --instance dayz-0123456789
```

The running version changes only after setup succeeds. A release older than
the running one is not installed. To install a release that is held back
after a failed health check, add `--allow-blocked`.

On Windows, run the installer again with the new code.

## Arma Reforger hosts

An Arma Reforger server manages its game files as the account that owns the
installation, so it does not run in the hardened `warguardian-agent`
service. That service skips Arma Reforger servers. Keep
`reforger-host-connector@.service` for each Reforger server and point its
`ExecStart` at the new executable:

```ini
ExecStart=/opt/warguardian-agent/current/warguardian-agent run
```

Its environment file keeps working unchanged. The installer reports an Arma
Reforger code and leaves the shared service stopped when it has no other
server.

## DayZ player map

The map needs the DayZ admin log. Start the server with `-adminlog` and
set `adminLogPlayerList = 1` in `serverDZ.cfg`. The server then writes
every player's position each five minutes. Hits, kills and building write
a position sooner.

The Agent reads the newest `.ADM` file in the profiles folder, the
`logDirectory` of the server in the Agent configuration.

## Arma 3 and DayZ hosts

The game host tools are off until a host settings file exists for the
server. Without it, the Agent manages RCON only.
[Guided setup](#guided-setup) writes the file for you.

| Item          | Linux                                  | Windows                                          |
| ------------- | -------------------------------------- | ------------------------------------------------ |
| Host settings | `/etc/warguardian/hosts/<server>.json` | `C:\ProgramData\WarGuardian\hosts\<server>.json` |
| Host state    | `/var/lib/warguardian-agent/hosts/`    | `C:\ProgramData\WarGuardian\state\hosts\`        |

The file names the server executable, the server folder, the config file,
the profiles folder and the game port. To download Workshop mods, it also
names SteamCMD, a Steam account and a Workshop folder. Sign in to SteamCMD
with that account once on the host. The Agent never stores or sends a Steam
password.

With the file in place, WarGuardian can start, stop and restart the server
that it started. It can edit the config file, read the logs in the profiles
folder and keep backups of that folder. Passwords in the config file and in
the logs are hidden before they leave the host. The Agent links each
Workshop mod into the server folder as `@<id>` and copies its `.bikey`
files into `keys`.

The Agent account needs write access to those folders and must be able to
run the executable and SteamCMD. The installer does not grant this access.

`launchArguments` adds launch parameters after the ones the Agent sets. The
Agent sets `-config`, `-profiles`, `-port`, `-mod` and `-serverMod` itself and
refuses them in this list. Each entry is one argument and never passes
through a shell.

```json
{
  "executable": "C:\\servers\\arma3\\arma3server_x64.exe",
  "serverDirectory": "C:\\servers\\arma3",
  "config": "C:\\servers\\arma3\\live\\server.cfg",
  "profiles": "C:\\servers\\arma3\\live\\profiles",
  "port": 2302,
  "steamcmd": "C:\\steamcmd\\steamcmd.exe",
  "steamUser": "your_steam_account",
  "workshopDirectory": "C:\\servers\\workshop",
  "launchArguments": [
    "-cfg=C:\\servers\\arma3\\live\\basic.cfg",
    "-bepath=C:\\servers\\arma3\\live\\battleye"
  ]
}
```

Arma 3 and DayZ Workshop items download only for a Steam account that owns
the game. Sign in once in a terminal on the host with
`steamcmd +login <account>`, and enter the password and the Steam Guard code
there. SteamCMD keeps the sign-in in its own folder. When it expires, a
download fails with "SteamCMD has no saved login for <account>".

A server that stops within 20 seconds of a start fails the job. After an
apply, the mod list before it is kept, and **Revert to previous mods** links
that list again and restarts the server if it was running.

## Project Zomboid hosts

Add the server to the `servers` list of the Agent settings by hand, with the
profile `project-zomboid` and the game `project-zomboid`. The game host tools
are off until you write a host settings file for the server, in the `hosts`
folder named above. With that file the Agent reads the RCON port and password
from the server `.ini`, so its entry needs neither.

```json
{
  "serverDirectory": "/srv/pzserver",
  "dataDirectory": "/srv/pzserver/Zomboid",
  "serverName": "servertest",
  "steamcmd": "/usr/games/steamcmd",
  "branch": "stable",
  "autoRestart": true,
  "launchArguments": ["-port 16261"]
}
```

`serverDirectory` holds `ProjectZomboid64.json`. `dataDirectory` is the
`Zomboid` folder with `Server`, `Saves`, `db` and `Logs`. The Agent starts
Java itself with the options, the class path and the main class that
`ProjectZomboid64.json` names, and sets `-servername`, `-cachedir` and
`-statistic` itself. Each entry of `launchArguments` is one parameter and
never passes through a shell.

With the file in place, WarGuardian can start, stop and restart the server
that it started. A stop sends `save` and `quit` first, so the world is saved.
With `autoRestart`, a server that ends by itself is started again, at most
three times in ten minutes. WarGuardian can update the game with SteamCMD on
the stable or the unstable branch, and keeps the memory limit and the Java mod
loader of `ProjectZomboid64.json` across the update. It can set the memory
limit (`-Xmx`), edit the server `.ini` and read `server-console.txt` and the
files in `Logs`. The passwords in the `.ini` are hidden before the file leaves
the host.

WarGuardian can also keep backups of the world, the settings files of the
server and its database, and wipe the map or the map and the characters. A
wipe makes a backup first. A restore keeps the world it replaces beside it as
`<server name>.wg-previous`.

## Rust hosts

The game host tools are off until a host settings file exists for the
server, in the `hosts` folder named above. Without it, the Agent manages RCON
only. [Guided setup](#guided-setup) writes the file for you.

```json
{
  "executable": "/srv/rust/RustDedicated",
  "serverDirectory": "/srv/rust",
  "identity": "main",
  "steamcmd": "/usr/games/steamcmd",
  "seed": 12345,
  "autoRestart": true,
  "launchArguments": [
    "+server.port 28015",
    "+rcon.port 28016",
    "+rcon.web 1",
    "+server.hostname My server",
    "+server.maxplayers 100",
    "+server.worldsize 4000"
  ]
}
```

The Agent sets `+server.identity`, `+server.seed` and `-logfile` itself. Keep
`rcon.password` in `server.cfg` and not in this file. Each entry of
`launchArguments` is one parameter and never passes through a shell.

With the file in place, WarGuardian can start, stop and restart the server
that it started. A stop sends `quit` first, so the world is saved. It can
update the game with SteamCMD, edit `server.cfg` and read the server logs. The
RCON password in `server.cfg` is hidden before the file leaves the host.

WarGuardian can also keep backups of the save folder and the plugin settings,
and wipe the map or the map and the player data. A wipe makes a backup first.

For plugins, the Agent installs Oxide or Carbon from the release pages of
those projects. It downloads free plugins from uMod, takes plugin files that
staff upload in WarGuardian, and edits plugin settings files. It keeps the
earlier file of each plugin, so an update can be rolled back.

With `autoRestart` the Agent starts the server again when it ends by itself,
at most 3 times in 10 minutes. The Agent never stops a server that it did not
start.

The Agent account needs write access to the server folder and must be able to
run the executable and SteamCMD. The installer does not grant this access.

## Files

| Item     | Linux                             | Windows                                 |
| -------- | --------------------------------- | --------------------------------------- |
| Program  | `/opt/warguardian-agent`          | `C:\Program Files\WarGuardian Agent`    |
| Settings | `/etc/warguardian/agent.json`     | `C:\ProgramData\WarGuardian\agent.json` |
| State    | `/var/lib/warguardian-agent`      | `C:\ProgramData\WarGuardian\state`      |
| Logs     | `journalctl -u warguardian-agent` | `C:\ProgramData\WarGuardian\logs`       |

With `WARGUARDIAN_AGENT_HOME` set, the settings are `agent.json` and
`hosts/<server>.json` in that folder, and the state is its `state` folder.

## Commands

| Command                                   | Use                                               |
| ----------------------------------------- | ------------------------------------------------- |
| `warguardian-agent run`                   | Run the servers set up on this host.              |
| `warguardian-agent enroll --code-stdin`   | Set up a server with a one-time code on stdin.    |
| `warguardian-agent enroll WG-XXXXX-XXXXX` | Set up a server with a code on the command line.  |
| `warguardian-agent discover`              | List the game servers the Agent finds.            |
| `warguardian-agent access`                | List the RCON files the Agent reads.              |
| `warguardian-agent config`                | Show the files in use and what is on.             |
| `warguardian-agent setup`                 | Walk through the setup of a server and its tools. |
| `warguardian-agent version`               | Show the version.                                 |

The Agent does not run as root or as an administrator. Only `version`,
`help` and the steps its installers run are allowed there.

## Upgrade from the first Agent

The first WARDOGS Agent and the Arma Reforger host agent read environment
files. This Agent reads the same variables. Point the existing service at
`warguardian-agent run` and keep its environment file. To run several
environment files in one service, pass `--env-file` for each one.

## Uninstall

On Linux, the second command removes the read access that the installer
gave to the RCON files. Run it before you delete the settings.

```sh
sudo systemctl disable --now warguardian-agent
sudo grep -o '"battleyeConfig": "[^"]*"' /etc/warguardian/agent.json | cut -d '"' -f 4 |
  while IFS= read -r folder; do sudo find "$folder" -maxdepth 1 -iname 'beserver*.cfg' -exec setfacl -x u:warguardian-agent {} +; done
sudo rm /etc/systemd/system/warguardian-agent.service /usr/local/bin/warguardian-agent
sudo systemctl daemon-reload
sudo rm -rf /opt/warguardian-agent /etc/warguardian/agent.json /var/lib/warguardian-agent
sudo userdel warguardian-agent
```

On Windows, open **Settings** > **Apps** and uninstall **WarGuardian Agent**.
This removes the service, its RCON file access, the program and
`C:\ProgramData\WarGuardian`.

Remove the server's Agent connection in WarGuardian as well, so its secret
stops working.

## Verify a download

Each release lists `SHA256SUMS`, the SHA-256 of every file, and
`SHA256SUMS.sig`, its Ed25519 signature. The release key is the
`release_public_key` line of `install.sh` in this repository.

On Linux, with OpenSSL 3, in the folder with the downloaded files:

```sh
sed -n "s/^release_public_key='\(.*\)'$/\1/p" install.sh |
  { printf -- '-----BEGIN PUBLIC KEY-----\n'; cat; printf -- '-----END PUBLIC KEY-----\n'; } >release.pub
openssl pkeyutl -verify -pubin -inkey release.pub -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig
sha256sum --check --ignore-missing SHA256SUMS
```

Take `install.sh` from this repository, not from the release you are
checking.

On Windows, in PowerShell, compare the SHA-256 with its line in
`SHA256SUMS`, and check the Authenticode signature:

```powershell
(Get-FileHash .\WarGuardianAgentSetup-<version>.exe -Algorithm SHA256).Hash.ToLower()
Get-AuthenticodeSignature .\WarGuardianAgentSetup-<version>.exe
```

The release notes say when a release is unsigned or its Windows files carry
no Authenticode signature.

## How releases are built

GitHub Actions builds every release from a tag `agent-v<version>` in this
repository, with [agent-release.yml](.github/workflows/agent-release.yml):

1. The tests and the type check run first. The tag must match the version in
   `package.json`.
2. Node.js 24.22.1 from nodejs.org, checked against its pinned SHA-256, becomes
   the runtime of each executable. Linux x64 and arm64 build on their own
   runners, and Windows x64 on a Windows runner.
3. The Windows installer is built with a pinned Inno Setup and WinSW 2.12.0,
   each checked against its SHA-256.
4. When Azure Trusted Signing is set up, both Windows files get an
   Authenticode signature.
5. `SHA256SUMS` lists every file, and the release key signs it.

Every action is pinned to a commit. The release files are:

| File                                  | Use                               |
| ------------------------------------- | --------------------------------- |
| `warguardian-agent-linux-x64`         | Agent for Linux on x64            |
| `warguardian-agent-linux-arm64`       | Agent for Linux on arm64          |
| `warguardian-agent-win-x64.exe`       | Agent for Windows on x64          |
| `WarGuardianAgentSetup-<version>.exe` | Windows installer                 |
| `install.sh`                          | Linux installer                   |
| `SHA256SUMS`                          | SHA-256 of each file              |
| `SHA256SUMS.sig`                      | Ed25519 signature of `SHA256SUMS` |

## Build from source

Node.js 24.22.1 and npm are required.

```sh
npm ci
npm test
node build/build-agent.mjs --target linux-x64 --no-installer
```

The build writes the executables and `artifacts.json` with a SHA-256 per
file. It pins the `release_public_key` of `install.sh`. Without that key
and the manifest key of WarGuardian, a build cannot update itself.

| Folder     | Contents                                               |
| ---------- | ------------------------------------------------------ |
| `src`      | The Agent                                              |
| `protocol` | The contract between the Agent and WarGuardian         |
| `vendor`   | Arma Reforger host tools and their shared rules        |
| `build`    | The build and the release files                        |
| `deploy`   | The systemd unit, the Inno Setup script and WinSW file |
| `test`     | Tests that run with `npm test`                         |

## Security

To report a security problem, see [SECURITY.md](SECURITY.md).
