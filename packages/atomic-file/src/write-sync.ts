import fs from "node:fs";
import path from "node:path";
import {
  hasCode,
  isRenameWorthRetrying,
  isWindows,
  jsonText,
  RENAME_DELAY_MS,
  requireUnchanged,
  temporaryPath,
  type AtomicWriteOptions,
} from "./plan.js";

function modeOf(file: string): number | undefined {
  const stats: fs.Stats | undefined = fs.statSync(file, { throwIfNoEntry: false });
  return stats === undefined ? undefined : stats.mode & 0o7777;
}

function readIfThere(file: string): Uint8Array | undefined {
  try {
    return fs.readFileSync(file);
  } catch (error: unknown) {
    if (hasCode(error, ["ENOENT"])) {
      return undefined;
    }
    throw error;
  }
}

function writeSynced(file: string, data: string | Uint8Array, mode: number | undefined): void {
  const descriptor: number = fs.openSync(file, "wx", mode ?? 0o666);
  try {
    if (mode !== undefined) {
      // The umask took bits away when the file was made.
      fs.fchmodSync(descriptor, mode);
    }
    fs.writeFileSync(descriptor, data);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function renameWhenFree(from: string, to: string): void {
  for (let attempt: number = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error: unknown) {
      if (!isRenameWorthRetrying(error, attempt)) {
        throw error;
      }
      // Sleeps this thread: nothing ever wakes a wait on memory that nobody else has.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_DELAY_MS);
    }
  }
}

/** Makes the rename itself survive a power cut. */
function syncFolder(folder: string): void {
  if (isWindows()) {
    return;
  }
  try {
    const descriptor: number = fs.openSync(folder, "r");
    try {
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    // Some file systems cannot sync a folder. The file is in place and synced, so the write has still worked.
  }
}

/** `writeFileAtomic` that blocks, for a process that is about to exit. On Windows it can block for up to 0.8 s. */
export function writeFileAtomicSync(file: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  const target: string = path.resolve(file);
  const replace: AtomicWriteOptions["replace"] = options.replace ?? "always";
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary: string = temporaryPath(target);
  try {
    writeSynced(temporary, data, isWindows() ? undefined : (options.mode ?? modeOf(target)));
    if (typeof replace === "object") {
      requireUnchanged(target, readIfThere(target), replace);
    }
    if (replace === "never") {
      // A rename would replace a file that appeared a moment ago. A link refuses.
      fs.linkSync(temporary, target);
    } else {
      renameWhenFree(temporary, target);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  syncFolder(path.dirname(target));
}

/** `writeJsonAtomic` that blocks. */
export function writeJsonAtomicSync(file: string, value: unknown, options: AtomicWriteOptions = {}): void {
  writeFileAtomicSync(file, jsonText(value), options);
}
