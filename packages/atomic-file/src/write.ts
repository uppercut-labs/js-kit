import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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

async function modeOf(file: string): Promise<number | undefined> {
  try {
    return (await fs.stat(file)).mode & 0o7777;
  } catch (error: unknown) {
    if (hasCode(error, ["ENOENT"])) {
      return undefined;
    }
    throw error;
  }
}

async function readIfThere(file: string): Promise<Uint8Array | undefined> {
  try {
    return await fs.readFile(file);
  } catch (error: unknown) {
    if (hasCode(error, ["ENOENT"])) {
      return undefined;
    }
    throw error;
  }
}

async function writeSynced(file: string, data: string | Uint8Array, mode: number | undefined): Promise<void> {
  const handle: fs.FileHandle = await fs.open(file, "wx", mode ?? 0o666);
  try {
    if (mode !== undefined) {
      // The umask took bits away when the file was made.
      await handle.chmod(mode);
    }
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function renameWhenFree(from: string, to: string): Promise<void> {
  for (let attempt: number = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error: unknown) {
      if (!isRenameWorthRetrying(error, attempt)) {
        throw error;
      }
      await sleep(RENAME_DELAY_MS);
    }
  }
}

/** Makes the rename itself survive a power cut. */
async function syncFolder(folder: string): Promise<void> {
  if (isWindows()) {
    return;
  }
  try {
    const handle: fs.FileHandle = await fs.open(folder, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Some file systems cannot sync a folder. The file is in place and synced, so the write has still worked.
  }
}

/**
 * Writes `data` to `file` so that a reader, another writer or a crash finds the old content or the new, never a part.
 * Text is written as UTF-8, exactly as given. Folders that are missing are made. When anything fails, the file is as
 * it was and nothing is left beside it.
 */
export async function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const target: string = path.resolve(file);
  const replace: AtomicWriteOptions["replace"] = options.replace ?? "always";
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary: string = temporaryPath(target);
  try {
    await writeSynced(temporary, data, isWindows() ? undefined : (options.mode ?? (await modeOf(target))));
    if (typeof replace === "object") {
      requireUnchanged(target, await readIfThere(target), replace);
    }
    if (replace === "never") {
      // A rename would replace a file that appeared a moment ago. A link refuses.
      await fs.link(temporary, target);
    } else {
      await renameWhenFree(temporary, target);
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
  await syncFolder(path.dirname(target));
}

/**
 * `writeFileAtomic` for a value as JSON, indented by two spaces with a newline at the end. What JSON cannot hold, such
 * as NaN or undefined on its own, throws a TypeError before anything is written.
 */
export async function writeJsonAtomic(file: string, value: unknown, options: AtomicWriteOptions = {}): Promise<void> {
  await writeFileAtomic(file, jsonText(value), options);
}
