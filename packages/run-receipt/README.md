# @uppercut-labs/run-receipt

One JSON record of a run: a render, a benchmark, a build, a test run. It says which code ran and whether that code was committed, the tool versions, and every input and output with its SHA-256. A checker says later whether the record is still true. The Python package `uppercut-run-receipt` writes and checks the same record, and has a `run-receipt` command that works around any program.

## Install

```sh
npm install @uppercut-labs/run-receipt
```

Node 22 or later, and `git` on the path. No dependencies.

## Use

```ts
import { startRun, verifyReceipt } from "@uppercut-labs/run-receipt";

const run = await startRun({
  file: "out/receipt.json",
  run: "render",
  root: ".",
  paths: ["game", "scripts"],               // judge only these parts clean or dirty
  tools: { ffmpeg: ["ffmpeg", "-version"], renderer: "4.7.2" },
  inputs: ["scene.json"],
});
// ... render into out/ ...
await run.finish({ passed: true, outputs: ["out"], details: { frames: 240 } });

const { problems } = await verifyReceipt("out/receipt.json", { strict: true, requireClean: true });
```

| Name | What it does |
| --- | --- |
| `startRun` | Records the code, tools and inputs before the run. Its `finish` hashes the outputs and writes the file |
| `verifyReceipt` | Hashes the files again and returns the problems |
| `readSource` | Only the state of the code |
| `parseReceipt` | Decoded JSON as a typed receipt, or a `ReceiptError` that names the field |

## The receipt

`schema/run-receipt.schema.json` is the whole shape.

```json
{
  "schema": "run-receipt/1",
  "run": "render",
  "startedAt": "2026-01-02T03:04:05Z",
  "seconds": 12.408,
  "command": ["python", "render.py"],
  "source": { "kind": "clean", "commit": "e4b7eb84c9e9f0d1c2b3a4958677889900aabbcc", "paths": [] },
  "system": { "os": "linux", "arch": "x64" },
  "tools": { "python": "3.13.1", "ffmpeg": "ffmpeg version 7.1" },
  "inputs": [{ "path": "scene.json", "sha256": "2c8b08da...", "bytes": 4 }],
  "outputs": [{ "path": "film.txt", "sha256": "27dd8ed4...", "bytes": 4 }],
  "result": { "passed": true, "details": { "exitCode": 0 } }
}
```

### Clean, dirty or unknown

`source.kind` is one of three words, so a tree that nobody could look at never reads as clean.

| Kind | When | What it holds |
| --- | --- | --- |
| `clean` | Every tracked file is as committed and there are no new files | `commit` |
| `dirty` | A file is changed, staged, deleted or new. Ignored files do not count | `commit`, the `changes` by name, and a `digest` of what is in them |
| `unknown` | Git is missing, failed, or the repository has no commit | The `reason` |

- The state is read before the run, so what the run writes does not make it dirty.
- `paths` limits the question to parts of the project, and is written down with the answer. Empty means all of it. A path that names nothing is an error, because Git would call it clean.
- Two dirty runs with the same `commit`, `paths` and `digest` ran the same files.
- `digest` is the SHA-256 of one line for each change, in the order of the paths' UTF-8 bytes: the path, a zero byte, what is there now, and a line feed. What is there now is `file:` and the SHA-256 of the content, `link:` and the SHA-256 of where a link points, `gone`, or for a repository inside this one `repository:`, its commit, `:` and either `clean` or its own digest.

## Rules it keeps

- An earlier receipt is removed before the run starts. A run that is stopped leaves none, so an old one cannot pass for it.
- Outputs are named from the receipt's own folder and must be in it, so the folder can move. A path or link that leads out of it is refused.
- Inputs are named from the project. One from outside it keeps only its file name and is marked `outside`.
- The project's path becomes `.` and the home folder `~` in the command, the tool versions and the details. No host or user name is recorded.
- The version of Node is always among the tools. A tool that cannot say its version stops the run before it starts.
- The file is written whole or not at all.

## Limits

- The command is recorded as given. Pass a secret in the environment, never as an argument.
- A receipt is not signed. It shows that files changed by accident, not that nobody rewrote both.
- A receipt with no outputs says only that a run passed. `verify` then has no file to look at.
- A file whose own name has a colon or a backslash cannot be an input or an output, because Windows cannot hold it.
- A change to a file's permissions makes the tree dirty but does not change the digest.

## Tests

```sh
npm install && npm test
```

`cases/*.json` holds the shared cases: shapes that are good and bad, Git repositories in each state with digests worked out by hand with `sha256sum`, texts with folders in them, and folders that no longer match. The Python package runs all of them too.

## License

MIT
