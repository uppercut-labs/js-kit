import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MigrationError } from "./migration-error.js";
import { parseMigrations } from "./migration.js";
import type { Migration, MigrationFile } from "./migration.js";

export type LoadOptions = {
  /** `.sql` files in the folder that are not migrations, such as a list of grants run by hand. */
  readonly ignore?: readonly string[];
};

function decoded(fileName: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error: unknown) {
    throw new MigrationError("bad-file", `${fileName} is not UTF-8 text`, fileName, error);
  }
}

/** Reads every `.sql` file in a folder. Refuses a folder with none, and an ignored name that is not there. */
export async function loadMigrations(folder: string | URL, options: LoadOptions = {}): Promise<readonly Migration[]> {
  const path: string = folder instanceof URL ? fileURLToPath(folder) : folder;
  const ignore: readonly string[] = options.ignore ?? [];
  const names: readonly string[] = (await readdir(path)).filter((name: string): boolean => name.endsWith(".sql"));
  const absent: string | undefined = ignore.find((name: string): boolean => !names.includes(name));
  if (absent !== undefined) throw new MigrationError("bad-file", `${absent} is to be ignored but is not in ${path}`, absent);
  const files: readonly MigrationFile[] = await Promise.all(
    names
      .filter((name: string): boolean => !ignore.includes(name))
      .map(async (fileName: string): Promise<MigrationFile> => ({ fileName, contents: decoded(fileName, await readFile(join(path, fileName))) })),
  );
  if (files.length === 0) throw new MigrationError("bad-file", `${path} has no migration files`);
  return parseMigrations(files);
}
