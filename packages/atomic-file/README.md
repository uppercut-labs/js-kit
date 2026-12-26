# @uppercut-labs/atomic-file

Writes a file so that a reader, another writer or a crash finds the old content or the new, never half of it. It has an async and a sync version of each call. The atomic writes in the Python package `uppercut-revisioned-file` work the same way.

## Install

```sh
npm install @uppercut-labs/atomic-file
```

No dependencies. Node 22 or later, Electron's main process included.

## Use

```ts
import { writeFileAtomic, writeJsonAtomic, writeJsonAtomicSync } from "@uppercut-labs/atomic-file";

await writeJsonAtomic("state/settings.json", { theme: "dark", volume: 0.8 });
await writeJsonAtomic("state/token.json", { token }, { mode: 0o600 });

app.on("before-quit", () => writeJsonAtomicSync("state/settings.json", settings));

await writeFileAtomic("state/lock", "me", { replace: "never" });
await writeFileAtomic("state/lock", "you", { replace: "never" }); // fails with code EEXIST
```

`state/settings.json` then holds:

```json
{
  "theme": "dark",
  "volume": 0.8
}
```

| Export | What it does |
| --- | --- |
| `writeFileAtomic(file, data, options?)` | Writes text as UTF-8, or bytes, exactly as given |
| `writeJsonAtomic(file, value, options?)` | Writes JSON with two spaces of indent, keys in their own order and a newline at the end |
| `writeFileAtomicSync`, `writeJsonAtomicSync` | The same, blocking |
| `FileChangedError` | Thrown when `ifSha256` does not match. `path` names the file |

| Option | Default | What it does |
| --- | --- | --- |
| `mode` | the old file's bits, or the usual ones for a new file | The permission bits the file ends up with, whatever the umask. With `0o600` nobody else can read it even while it is written |
| `replace` | `"always"` | `"never"` fails with `EEXIST` when a file is there. `{ ifSha256 }` replaces the file only while its content has that SHA-256 |

## What it does, in order

1. Makes the folder when it is missing.
2. Writes to a new hidden file beside the target, with a name no other writer has, and syncs it to the disk.
3. Renames it over the target. On Windows a rename that fails with `EPERM`, `EACCES` or `EBUSY` is tried five times, 200 ms apart, because scanners and indexers hold files open for a moment. With `replace: "never"` it links instead, since a rename would replace a file that has just appeared.
4. Syncs the folder, except on Windows and where the file system cannot.

When a step fails, the target is as it was and the hidden file is removed. JSON is made before the first step, and `NaN`, infinity and a bare `undefined` throw a `TypeError` instead of being written as `null` or as nothing.

## Limits

- A process that is killed in the middle leaves its hidden file, `.<name>.<id>.tmp`. The target is still whole.
- `ifSha256` looks just before the rename. Another program that writes between the two still loses its change, so use it for people and tools that take turns, not as a lock.
- A symbolic link is replaced by a file. To keep the link, pass `await realpath(file)`.
- The new file belongs to whoever writes it, and gets no extended attributes or access lists from the old one.
- `replace: "never"` needs hard links, which exFAT and some network drives do not have. It fails there.
- The sync version can block for 0.8 seconds on Windows.
- For many programs editing one document, with backups, see `uppercut-revisioned-file`.

## Tests

```sh
npm install && npm test
```

The tests write real files. In one, two other processes write the same file without pause while the test reads it, and are killed again and again.

## License

MIT
