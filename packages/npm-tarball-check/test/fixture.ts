import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type Files = Readonly<Record<string, string>>;
export type Manifest = Readonly<Record<string, unknown>>;
export type CommandResult = {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export const packageRoot: string = resolve(import.meta.dirname, "..");
let folders: string[] = [];

/** Where npm put one of this package's development tools: beside the package, or higher up in a workspace. */
function installedFolder(name: string): string {
  const candidates: readonly string[] = (createRequire(import.meta.url).resolve.paths(name) ?? []).map((modules: string): string => join(modules, name));
  const found: string | undefined = candidates.find((folder: string): boolean => existsSync(folder));
  if (found === undefined) throw new Error(`${name} is not installed`);
  return found;
}

export function npmPath(major: string): string {
  return join(installedFolder(`npm-${major}`), "bin/npm-cli.js");
}

export function createFolder(files: Files): string {
  const folder: string = realpathSync.native(mkdtempSync(join(tmpdir(), "tarball-fixture-")));
  folders.push(folder);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text, { mode: path.startsWith("bin/") ? 0o755 : 0o644 });
  }
  return folder;
}

export function removeFolders(): void {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  folders = [];
}

/** A small correct package. Each test changes one thing about it. */
export function createPackage(manifest: Manifest = {}, files: Files = {}): string {
  const folder: string = createFolder({
    "package.json": JSON.stringify({
      name: "@fixture/sample",
      version: "1.2.3",
      type: "module",
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
      files: ["dist", "bin"],
      ...manifest,
    }),
    "dist/index.js": 'export const answer = "yes";\n',
    "dist/index.d.ts": "export declare const answer: string;\n",
    ...files,
  });
  mkdirSync(join(folder, "node_modules"), { recursive: true });
  symlinkSync(installedFolder("typescript"), join(folder, "node_modules/typescript"), "junction");
  return folder;
}

/** Runs the built command. Not with spawnSync, because a blocked worker stops answering vitest. */
export async function runCheck(args: readonly string[], cwd: string, env: Readonly<Record<string, string>> = {}): Promise<CommandResult> {
  let child: ChildProcessWithoutNullStreams = spawn(process.execPath, [join(packageRoot, "dist/bin.js"), ...args], {
    cwd,
    env: { ...process.env, ...env },
  });
  let stdout: string = "";
  let stderr: string = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string): void => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string): void => {
    stderr += chunk;
  });
  await once(child, "close");
  return { code: child.exitCode, stdout, stderr };
}
