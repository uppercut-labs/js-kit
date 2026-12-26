import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SchemaError } from "./index.js";

const FILE_NAME: RegExp = /^(\d+)[-_].+\.sql$/;

/**
 * Reads a folder of `0001_first.sql`, `0002_next.sql` as steps. The numbers must be 1, 2, 3 with none missing and
 * none twice, because a step's place is its version.
 */
export function stepsFromFolder(folder: string | URL): readonly string[] {
  const path: string = folder instanceof URL ? fileURLToPath(folder) : folder;
  const names: readonly string[] = readdirSync(path).filter((name: string): boolean => name.endsWith(".sql"));
  if (names.length === 0) throw new SchemaError("bad-ladder", `${path} has no .sql files`);
  const byNumber: readonly string[] = [...names].sort((a: string, b: string): number => Number.parseInt(a, 10) - Number.parseInt(b, 10));
  return byNumber.map((name: string, index: number): string => {
    if (Number(FILE_NAME.exec(name)?.[1]) !== index + 1) {
      throw new SchemaError("bad-ladder", `${name} is where step ${String(index + 1)} should be. Number the files 1, 2, 3 with none missing`);
    }
    return readFileSync(join(path, name), "utf8").replace(/^\uFEFF/, "");
  });
}
