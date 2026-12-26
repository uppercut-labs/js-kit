import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";

export type Files = Readonly<Record<string, string>>;

export const packageRoot: string = resolve(import.meta.dirname, "..");
let folders: string[] = [];

export function createFolder(files: Files): string {
  const folder: string = realpathSync.native(mkdtempSync(join(tmpdir(), "third-party-notices-")));
  folders.push(folder);
  writeFiles(folder, files);
  return folder;
}

export function writeFiles(folder: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
}

/** Where npm put one of this package's development tools: beside the package, or higher up in a workspace. */
function installedFolder(name: string): string {
  const candidates: readonly string[] = (createRequire(import.meta.url).resolve.paths(name) ?? []).map((modules: string): string => join(modules, name));
  const found: string | undefined = candidates.find((folder: string): boolean => existsSync(folder));
  if (found === undefined) throw new Error(`${name} is not installed`);
  return found;
}

/** Makes one of this package's own development tools installed in a test project too. */
export function linkTool(folder: string, name: string, tool: string = name): void {
  mkdirSync(dirname(join(folder, "node_modules", name)), { recursive: true });
  symlinkSync(installedFolder(tool), join(folder, "node_modules", name), "junction");
}

export function removeFolders(): void {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  folders = [];
}

/** An installed package: its manifest, one module and a licence, unless `extra` says otherwise. */
export function installedPackage(name: string, manifest: Readonly<Record<string, unknown>> = {}, extra: Files = {}): Files {
  const folder: string = `node_modules/${name}`;
  const text: string = JSON.stringify({ name: name.split("node_modules/").at(-1), version: "1.0.0", license: "MIT", main: "index.js", ...manifest });
  const files: Files = { "index.js": `module.exports = ${JSON.stringify(name)};`, LICENSE: `MIT licence of ${name}\n`, ...extra };
  return Object.fromEntries([
    [`${folder}/package.json`, text],
    ...Object.entries(files).map(([path, body]: [string, string]): readonly [string, string] => [`${folder}/${path}`, body]),
  ]);
}

export function runCommand(folder: string, args: readonly string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [join(packageRoot, "dist/bin.js"), ...args], { cwd: folder, encoding: "utf8" });
}
