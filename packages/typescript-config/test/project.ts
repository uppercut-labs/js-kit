import { type ChildProcessWithoutNullStreams, type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type Preset = "base" | "node" | "library" | "browser" | "worker";
export type CompilerName = "typescript" | "typescript-6" | "typescript-7";
export type SourceFiles = Readonly<Record<string, string>>;

export type CompileResult = {
  readonly status: number | null;
  /** The distinct error codes, in the order the compiler printed them. */
  readonly codes: readonly string[];
  readonly output: string;
};

export type Project = {
  readonly folder: string;
  readonly compile: (compiler: CompilerName) => Promise<CompileResult>;
};

const packageFolder: string = resolve(import.meta.dirname, "..");
let folders: string[] = [];
let packedFolder: string | undefined;

/** Where npm put one of this package's development tools: beside the package, or higher up in a workspace. */
function installedFolder(name: string): string {
  const candidates: readonly string[] = (createRequire(import.meta.url).resolve.paths(name) ?? []).map((modules: string): string => join(modules, name));
  const found: string | undefined = candidates.find((folder: string): boolean => existsSync(folder));
  if (found === undefined) throw new Error(`${name} is not installed`);
  return found;
}

/** The files npm would publish, so a preset left out of `files` or `exports` fails here too. */
function packedPresets(): string {
  if (packedFolder !== undefined) return packedFolder;
  const folder: string = realpathSync.native(mkdtempSync(join(tmpdir(), "typescript-config-packed-")));
  folders.push(folder);
  const packed: SpawnSyncReturns<string> = spawnSync("npm", ["pack", "--silent", "--pack-destination", folder], {
    cwd: packageFolder,
    encoding: "utf8",
    shell: process.platform === "win32", // npm is a .cmd file there.
  });
  if (packed.status !== 0) throw new Error(`npm pack failed: ${packed.stderr}`);
  const tarball: string | undefined = readdirSync(folder).find((name: string): boolean => name.endsWith(".tgz"));
  if (tarball === undefined) throw new Error("npm pack wrote no tarball");
  const unpacked: SpawnSyncReturns<string> = spawnSync("tar", ["-xzf", tarball], { cwd: folder, encoding: "utf8" });
  if (unpacked.status !== 0) throw new Error(`tar failed: ${unpacked.stderr}`);
  packedFolder = join(folder, "package");
  return packedFolder;
}

async function runCompiler(folder: string, compiler: CompilerName): Promise<CompileResult> {
  const command: string = join(installedFolder(compiler), "bin", "tsc");
  // Not spawnSync: a blocked worker stops answering vitest.
  let child: ChildProcessWithoutNullStreams = spawn(process.execPath, [command, "-p", "tsconfig.json", "--pretty", "false"], {
    cwd: folder,
  });
  let output: string = "";
  for (let stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string): void => {
      output += chunk;
    });
  }
  await once(child, "close");
  const codes: readonly string[] = [...output.matchAll(/error (TS\d+)/g)].map((match: RegExpExecArray): string => match[1] ?? "");
  return { status: child.exitCode, codes: [...new Set(codes)], output };
}

/** A project in its own folder that extends a preset by package name, as a repository would. */
export function createProject(preset: Preset, files: SourceFiles, compilerOptions: Readonly<Record<string, unknown>> = {}): Project {
  const folder: string = realpathSync.native(mkdtempSync(join(tmpdir(), "typescript-config-project-")));
  folders.push(folder);
  cpSync(packedPresets(), join(folder, "node_modules/@uppercut-labs/typescript-config"), { recursive: true });
  for (const name of ["@types/node", "undici-types", "@types/react", "csstype", "@cloudflare/workers-types"]) {
    mkdirSync(dirname(join(folder, "node_modules", name)), { recursive: true });
    symlinkSync(installedFolder(name), join(folder, "node_modules", name), "junction");
  }
  const config: string = JSON.stringify({ extends: `@uppercut-labs/typescript-config/${preset}.json`, compilerOptions });
  const everyFile: SourceFiles = { "package.json": '{ "type": "module" }', "tsconfig.json": config, ...files };
  for (const [path, text] of Object.entries(everyFile)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return { folder, compile: (compiler: CompilerName): Promise<CompileResult> => runCompiler(folder, compiler) };
}

export function removeProjects(): void {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  folders = [];
  packedFolder = undefined;
}
