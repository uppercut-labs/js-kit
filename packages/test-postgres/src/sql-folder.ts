import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Setup, TestDatabase } from "./test-postgres.js";

export type SqlFolderOptions = {
  /** `.sql` files in the folder to leave out. */
  readonly ignore?: readonly string[];
};

/**
 * A setup that runs every `.sql` file of a folder in the order of their names. It reads the folder, so a new
 * migration is in the tests without a list to keep up. A project with its own migration runner should call that instead.
 */
export function sqlFolder(folder: string | URL, options: SqlFolderOptions = {}): Setup {
  const path: string = folder instanceof URL ? fileURLToPath(folder) : folder;
  const ignore: readonly string[] = options.ignore ?? [];
  return async (database: TestDatabase): Promise<void> => {
    const names: readonly string[] = (await readdir(path)).filter((name: string): boolean => name.endsWith(".sql")).sort();
    const absent: string | undefined = ignore.find((name: string): boolean => !names.includes(name));
    if (absent !== undefined) throw new Error(`${absent} is to be ignored but is not in ${path}`);
    const files: readonly string[] = names.filter((name: string): boolean => !ignore.includes(name));
    if (files.length === 0) throw new Error(`${path} has no .sql files`);
    for (const name of files) {
      try {
        await database.pool.query(await readFile(join(path, name), "utf8"));
      } catch (error: unknown) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  };
}
