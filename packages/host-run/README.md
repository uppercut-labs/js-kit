# @uppercut-labs/host-run

Runs a command on another Mac or Linux machine over ssh, against your working tree exactly as it is now, uncommitted and new files included. Output streams back as it comes, and the exit code is the command's own.

It replaces the script every project grows for "build this on the Mac over there": a tar piped into ssh, a long quoted command and an `echo exit=$?` that turns a failed build into a pass.

## Install

```sh
npm install @uppercut-labs/host-run
```

Here: Node 22 or later, `git` and `ssh`. On the host: `git`, `ps`, `nice` and Python 3.9 or later, all of which come with Apple's Command Line Tools, and an account whose login shell is sh, bash or zsh. Nothing is installed on the host, and ssh has to work without a prompt.

## Use

```sh
$ host-run --host builder -- sh -c 'cat notes.txt; ./check.sh'
host-run: run 20261226-205420-6e1b1d on builder: the working tree (97d0291af2ea)
these notes are not committed
check failed: 2 problems
host-run: finished, exit 3 after 4s on builder
$ echo $?
3
```

The command's output is alone on standard output (its standard error is mixed in, in order); lines that start with `host-run:` go to standard error. The command is started as it stands, with no shell in between, so quotes and spaces survive. Use `sh -c '...'` when you want a shell.

A Gradle build that brings the APK back, and an Xcode build that shares a machine politely:

```sh
host-run --can android --dir android --env SIGNING_PASSWORD \
  --pull 'app/build/outputs/**/*.apk' --out qa/build \
  -- ./gradlew --no-daemon --console=plain :app:assembleRelease

host-run --host builder --slot xcodebuild:3 --slot simulator:2 --time-limit 40m \
  --pull-optional 'build/*.xcresult/**' --out qa/tests \
  -- xcodebuild test -scheme App -destination 'platform=iOS Simulator,name=iPhone 16 Pro'
```

A long job that should not need you:

```sh
id=$(host-run --host builder --detach -- ./render.sh)
host-run list --host builder
host-run attach "$id" --host builder --out renders/today
```

### Options

| Option | What it does |
| --- | --- |
| `--host <name>` | Where to run: a name from the host list, or an ssh alias. Repeat it to offer several |
| `--hosts <file>` | The host list. Default: the file `HOST_RUN_HOSTS` names |
| `--can <what>` | Only hosts whose entry says so. Repeat it to need several |
| `--commit <revision>` | Run this commit instead of the working tree |
| `--dir <folder>` | Run in this folder of the project |
| `--project <name>` | The project's name on the host. Default: the name of its main folder, so worktrees of one clone share it |
| `--lane <name>` | The checkout to use. Runs in one lane take turns; another lane has a checkout of its own. Default: `main` |
| `--slot <name>[:<size>]` | Also hold a slot that `size` runs share, across every project on that host. Repeat it to hold several |
| `--env <name>[=<value>]` | Set a variable. Without a value it is taken from your environment. It travels over ssh's standard input and is never written to disk there |
| `--pull <pattern>` | Bring these files back, counted from `--dir`; `**` crosses folders, a folder brings everything in it. None found fails a run that passed |
| `--pull-optional <pattern>` | The same, but finding none is fine |
| `--out <folder>` | Write `run.log`, `run.json` and `files/` here. Needed with `--pull` |
| `--time-limit <time>` | Stop the command after this long. Default `1h`, `0` for never |
| `--idle-limit <time>` | Stop it when it prints nothing for this long. Default: never |
| `--wait <time>` | Give up when its turn has not come by then. `0` means do not wait at all. Default: wait |
| `--grace <time>` | How long to keep reconnecting, and how long a run goes on with nobody following it. Default `5m`, at least `10s` |
| `--nice <number>` | Priority on the host, 0 to 20. Default 10 |
| `--clean` | Also delete files the project ignores, such as build caches, before the run |
| `--detach` | Start the run, print its id and leave |

`attach <id>`, `stop <id>` and `list` take `--host` and `--hosts`; `attach` also takes `--out` and `--grace`.

### Exit codes

| Code | Meaning |
| --- | --- |
| any | The command's own. 128 plus the number when a signal ended it, 127 when there is no such program |
| 2 | Wrong usage. Nothing was sent |
| 66 | The command passed, but a file named by `--pull` was not there |
| 75 | Its turn did not come within `--wait` |
| 124, 125 | Time limit, idle limit |
| 129, 130, 143 | Stopped from here (closed terminal, Ctrl-C, terminate); 130 also when `stop` ended it |
| 255 | The run could not start, was killed on the host, or was lost for longer than `--grace` |

A command can use the same numbers, so the last line on standard error and `outcome` in `run.json` say which it was.

### The host list

```json
{
  "hosts": [
    {
      "name": "builder",
      "ssh": "me@builder.local",
      "root": "/Volumes/Big/host-run",
      "mount": "/Volumes/Big",
      "minFreeGb": 50,
      "path": ["~/.local/share/mise/shims", "/opt/homebrew/bin"],
      "env": { "ANDROID_HOME": "~/Library/Android/sdk" },
      "can": ["android", "browsers"],
      "slots": { "xcodebuild": 3, "simulator": 2 }
    }
  ]
}
```

Only `name` is needed. `ssh` is an alias, or a list of ssh options that ends with the destination. `root` is `~/.host-run` unless given. With several hosts to choose from, each is asked at once and the least busy one that is mounted and has the space gets the run: load per core, plus one for each run that would go first.

### From code

```ts
import { hostRun, readHosts, selectHosts } from '@uppercut-labs/host-run';

const hosts = selectHosts(await readHosts('hosts.json'), [], ['android']);
const result = await hostRun({
  hosts,
  command: ['./gradlew', 'test'],
  directory: 'android',
  onOutput: (chunk) => process.stdout.write(chunk),
});
process.exitCode = result.code;
```

| Export | What it does |
| --- | --- |
| `hostRun(request, signal?)` | One run from start to end. Aborting the signal stops it on the host |
| `startRun(request)`, `attachRun(request, signal?)`, `stopRun(run)`, `listRuns(host)` | The same in parts, for runs that go on by themselves |
| `takeSnapshot(folder)`, `findCommit(folder, revision)` | The commit that would be sent |
| `readHosts(file)`, `parseHosts(value)`, `selectHosts(hosts, names, can)`, `chooseHost(...)` | The host list |
| `HostRunError` | A run that did not start or was lost, with `kind` `usage` or `host`. A command that fails is a result, not an error |

## Rules it keeps

- The snapshot is a commit made from a copy of the index. Your index, branch and stash stay as they are, no ref is left behind, and files the project ignores never leave your machine.
- The commit goes by `git push`, so only what the host lacks travels, git checks every object, and a copy cut short is sent again. A run never starts on half a commit.
- The checkout on the host is made equal to the commit: a file you deleted is gone there too. Files the project ignores stay, so builds are incremental, until you pass `--clean`.
- A run belongs to the host once it has started. When the connection drops, host-run comes back and goes on from the byte where the log stopped. When nobody follows a run for the length of `--grace`, the host stops it, unless it was detached.
- Runs that want the same lane or slot go in the order they came. A run that dies lets go of its place at once, however it died, because the place is a lock the system releases and not a process id in a file.
- When a run ends, everything that descends from its command is stopped, a browser or daemon in a session of its own included. Processes are matched by id and start time, never by name.
- Pulled files are copied aside before the next run may start, checked by size and SHA-256, and moved into place only when all of them are whole.

## Limits

- Windows hosts are not supported, and neither is a login shell that prints to standard output for a command (git refuses that too).
- Submodules arrive empty and Git LFS files arrive as pointers. It says so when a project has either.
- Two processes that leave the command's tree between two looks (every 2 seconds) and lose their parent are not found.
- `*` and `**` in `--pull` skip names that start with a dot, and links to folders are not followed.
- `files/` in `--out` is added to, not emptied. Use a new folder for each run when an old result must not be mistaken for a new one.
- It holds one run. For a matrix, start several with a lane each; `Promise.all` over `hostRun` does it.

## Tests

```sh
npm install && npm test
```

The tests start a real sshd on this machine with its own keys, port and home folder, behind a line that can be cut, and run real commands through it: dropped connections, commits and results cut short, a full queue, a killed supervisor, a killed caller, limits, and names with spaces and quotes. They need `/usr/sbin/sshd`, `setsid` and GNU userland. `TEST_HOST_PATH` puts another `python3` first on the host's PATH.

Run on Ubuntu 24.04 with Python 3.13 and 3.9 on the host side.

## License

MIT
