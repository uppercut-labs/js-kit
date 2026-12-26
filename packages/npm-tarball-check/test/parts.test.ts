import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, it } from "vitest";
import { globPattern } from "../src/audit.ts";
import { type PackageExport, packageExports, type PackedFile, type PackedPackage, packPackage } from "../src/index.ts";
import { runCommand, type RunResult } from "../src/run.ts";
import { createFolder, createPackage, removeFolders } from "./fixture.ts";

afterAll(removeFolders);

it("reads the same files from a tarball as tar does, however long their paths", async (): Promise<void> => {
  const deep: string = `dist/${"a-long-folder-name/".repeat(6)}file.js`;
  const deeper: string = `dist/${"a-long-folder-name/".repeat(15)}accented-é.js`;
  const { file, files }: PackedPackage = await packPackage(createPackage({}, { [deep]: "deep", [deeper]: "deeper", "dist/empty.js": "" }), createFolder({}));
  // GNU tar escapes the accent unless told not to. The tar of macOS and Windows does not know that option.
  const isGnu: boolean = spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout.includes("GNU");
  const listed: SpawnSyncReturns<string> = spawnSync("tar", [...(isGnu ? ["--quoting-style=literal"] : []), "-tzf", basename(file)], {
    cwd: dirname(file),
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "en_US.UTF-8" },
  });
  const paths: readonly string[] = files.map(({ path }: PackedFile): string => path);
  expect(paths).toContain(deeper);
  // The tar of macOS prints the accent as a separate character, and that of Windows in the console's code page.
  const plain = (text: string): string => (process.platform === "win32" ? text.replace(/[^\x00-\x7f]+/g, "?") : text.normalize("NFC"));
  expect(paths.map((path: string): string => plain(`package/${path}`))).toEqual(plain(listed.stdout).trim().split(/\r?\n/));
  const texts: Readonly<Record<string, string>> = Object.fromEntries(
    files.map(({ path, data }: PackedFile): readonly [string, string] => [path, new TextDecoder().decode(data)]),
  );
  expect([texts[deep], texts[deeper], texts["dist/empty.js"]]).toEqual(["deep", "deeper", ""]);
});

it.each([
  ["dist/*.js", "dist/index.js", true],
  ["dist/*.js", "dist/sub/index.js", false],
  ["dist/", "dist/sub/index.js", true],
  ["**/*.map", "index.js.map", true],
  ["**/*.map", "dist/a/b.map", true],
  ["./README.md", "README.md", true],
  ["a?.js", "ab.js", true],
  ["a+(b).js", "a+(b).js", true],
  ["*.js", "axjs", false],
])("matches the pattern %s against %s: %s", (glob: string, path: string, expected: boolean): void => {
  expect(globPattern(glob).test(path)).toBe(expected);
});

describe("packageExports", (): void => {
  function subpaths(exports: unknown, paths: readonly string[]): readonly string[] {
    return packageExports({ name: "x", ...(exports === undefined ? {} : { exports }) }, paths).map(({ subpath }: PackageExport): string => subpath);
  }

  it("reads conditions without a subpath as the package itself", (): void => {
    expect(subpaths({ import: "./a.js" }, ["a.js"])).toEqual(["."]);
  });

  it("leaves out what a null hides and what a more exact key covers", (): void => {
    const paths: readonly string[] = ["lib/a.js", "lib/b.js", "lib/internal/c.js"];
    expect(subpaths({ "./*": "./lib/*.js", "./internal/*": null, "./b": "./lib/a.js" }, paths)).toEqual(["./a", "./b"]);
  });

  it("finds index.js when nothing is named, and nothing when there is none", (): void => {
    expect(subpaths(undefined, ["index.js"])).toEqual(["."]);
    expect(subpaths(undefined, ["bin.js"])).toEqual([]);
  });
});

it("stops a program that takes too long, with what it started", async (): Promise<void> => {
  const folder: string = createFolder({
    "child.mjs": 'import { appendFileSync } from "node:fs"; setInterval(() => appendFileSync("beat", "x"), 50);',
    "parent.mjs": 'import { spawn } from "node:child_process"; spawn(process.execPath, ["child.mjs"], { stdio: "inherit" }); setInterval(() => {}, 1000);',
  });
  const result: RunResult = await runCommand(process.execPath, ["parent.mjs"], { cwd: folder, timeoutMs: 1500 });
  expect(result.isTimedOut).toBe(true);
  expect(existsSync(join(folder, "beat"))).toBe(true);
  await delay(200);
  const size: number = statSync(join(folder, "beat")).size;
  await delay(300);
  expect(statSync(join(folder, "beat")).size).toBe(size);
});
