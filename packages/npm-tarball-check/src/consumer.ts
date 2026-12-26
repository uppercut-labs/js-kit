import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cleanEnvironment, type Environment, runNpm } from "./run.js";
import { packPackage, type PackedPackage } from "./tarball.js";

export type InstallOptions = {
  /** Packages to install beside it: names with or without a version, tarballs, or installed folders. */
  readonly with?: readonly string[];
  /** Install with no registry and an empty cache, which only works when `with` holds every dependency. */
  readonly isOffline?: boolean;
};

/** An empty project with the package installed in it. */
export type Consumer = {
  readonly folder: string;
  /** Where the installed package is. */
  readonly packageFolder: string;
  /** For the programs run in it: no settings of an outer npm, and an empty home folder. */
  readonly env: Environment;
};

const INSTALL_TIMEOUT_MS: number = 5 * 60_000;

/** A node_modules folder above the empty project would lend it packages it never installed, and hide a missing dependency. */
function refuseBorrowedModules(folder: string): void {
  for (let above: string = dirname(folder); above !== dirname(above); above = dirname(above)) {
    if (existsSync(join(above, "node_modules"))) {
      throw new Error(`${above} has a node_modules folder, so a project in ${folder} is not empty. Point ${process.platform === "win32" ? "TEMP" : "TMPDIR"} somewhere else`);
    }
  }
}

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

async function installSource(source: string, scratch: string): Promise<string> {
  if (!/^[./]|^[a-z]:[\\/]/i.test(source)) return source;
  if (!isFolder(source)) return resolve(source);
  // An installed copy is packed as it stands: its prepack script needs a checkout it no longer has.
  const packed: PackedPackage = await packPackage(source, scratch, { ignoreScripts: true });
  return packed.file;
}

/**
 * Installs a packed package in a new empty project, runs `use` there, and removes the project. Install scripts do not run,
 * because npm 12 does not run them either: a package has to work without them.
 */
export async function withInstalledPackage<Result>(
  packed: PackedPackage,
  options: InstallOptions,
  use: (consumer: Consumer) => Promise<Result>,
): Promise<Result> {
  const scratch: string = realpathSync.native(mkdtempSync(join(tmpdir(), "npm-tarball-check-")));
  try {
    const folder: string = join(scratch, "project");
    const home: string = join(scratch, "home");
    const cache: string = join(scratch, "cache");
    for (const each of [folder, home, cache]) mkdirSync(each);
    refuseBorrowedModules(folder);
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "empty-project", version: "1.0.0", private: true, type: "module" }));
    let sources: string[] = [];
    for (const source of options.with ?? []) sources.push(await installSource(source, scratch));
    const offline: readonly string[] = options.isOffline === true ? ["--offline", "--cache", cache] : [];
    const quiet: readonly string[] = ["--no-audit", "--no-fund", "--no-package-lock"];
    await runNpm(["install", "--ignore-scripts", ...quiet, ...offline, ...sources, packed.file], folder, INSTALL_TIMEOUT_MS);
    const env: Environment = { ...cleanEnvironment(process.env), HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config") };
    return await use({ folder, packageFolder: join(folder, "node_modules", packed.name), env });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
