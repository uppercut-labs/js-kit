import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

/** Replace the file only while it still has the content with this SHA-256, in hex. */
export type ReplaceIfUnchanged = {
  readonly ifSha256: string;
};

export type AtomicWriteOptions = {
  /**
   * The permission bits the file ends up with, whatever the umask. Pass 0o600 for a secret: it is never readable by
   * anyone else, not even while it is written. Default: those of the file being replaced, or the usual ones for a new
   * file. Ignored on Windows.
   */
  readonly mode?: number;
  /**
   * What to do about a file that is already there. `always` replaces it. `never` fails with `EEXIST`, even when it
   * appears during the write. `{ ifSha256 }` fails with a FileChangedError when its content is another. Default
   * `always`.
   */
  readonly replace?: "always" | "never" | ReplaceIfUnchanged;
};

/** The file is gone, or is no longer the one the caller read. It has been left as it is. */
export class FileChangedError extends Error {
  override readonly name: string = "FileChangedError";
  readonly path: string;

  constructor(file: string) {
    super(`${file} changed since it was read, so it was not replaced`);
    this.path = file;
  }
}

/** Windows refuses a rename while a virus scanner, an indexer or another program has the file open for a moment. */
export const RENAME_ATTEMPTS: number = 5;
export const RENAME_DELAY_MS: number = 200;
const BUSY_CODES: readonly string[] = ["EPERM", "EACCES", "EBUSY"];

export function hasCode(error: unknown, codes: readonly string[]): boolean {
  return error instanceof Error && "code" in error && codes.includes(String(error.code));
}

export function isWindows(): boolean {
  return process.platform === "win32";
}

/** Whether a rename that failed on this attempt, counting from 1, is worth trying again. */
export function isRenameWorthRetrying(error: unknown, attempt: number): boolean {
  return isWindows() && attempt < RENAME_ATTEMPTS && hasCode(error, BUSY_CODES);
}

/** A name in the same folder, since a rename cannot cross disks, that no other writer has. */
export function temporaryPath(target: string): string {
  return path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
}

export function requireUnchanged(target: string, current: Uint8Array | undefined, expected: ReplaceIfUnchanged): void {
  const isSame: boolean =
    current !== undefined &&
    createHash("sha256").update(current).digest("hex") === expected.ifSha256.toLowerCase();
  if (!isSame) {
    throw new FileChangedError(target);
  }
}

/** The JSON text of `value`: two spaces of indent, keys in their own order and a newline at the end. */
export function jsonText(value: unknown): string {
  const text: string | undefined = JSON.stringify(
    value,
    (key: string, part: unknown): unknown => {
      if (typeof part === "number" && !Number.isFinite(part)) {
        // JSON.stringify would write null, and the number would be lost without a word.
        throw new TypeError(`JSON cannot hold ${part}${key === "" ? "" : `, found at "${key}"`}`);
      }
      return part;
    },
    2,
  );
  if (text === undefined) {
    throw new TypeError(`JSON cannot hold ${typeof value}`);
  }
  return `${text}\n`;
}
