import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { type InstalledPackage, isJsonObject, type JsonObject, stringField, uniquePackages, webAddress } from "./package-folder.js";

export type CrateOptions = {
  /** The Cargo.toml of the program or its workspace. */
  readonly manifestPath: string;
  /** The workspace member that ships, when there is more than one. */
  readonly packageName?: string;
  /** The target triple that ships. Every target when left out, so the file is the same on every system. */
  readonly target?: string;
  readonly features?: readonly string[];
  readonly noDefaultFeatures?: boolean;
};

function runCargo(manifestPath: string, args: readonly string[]): string {
  const run: SpawnSyncReturns<string> = spawnSync("cargo", [...args, "--locked", "--manifest-path", manifestPath], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    windowsHide: true,
  });
  if (run.error !== undefined) throw new Error(`cargo could not start: ${run.error.message}`, { cause: run.error });
  if (run.status !== 0) throw new Error(`cargo ${args.join(" ")} failed:\n${run.stderr.trim()}`);
  return run.stdout;
}

function objectsIn(object: JsonObject, name: string): readonly JsonObject[] {
  const list: unknown = object[name];
  if (!Array.isArray(list)) throw new Error(`cargo metadata has no ${name} list`);
  return list.filter(isJsonObject);
}

/**
 * The crates compiled into a program: its normal dependencies for the target, not the ones that only its build script or
 * its tests use. A crate vendored by path outside the workspace counts, because its code ships too.
 */
export function cratePackages(options: CrateOptions): readonly InstalledPackage[] {
  const { manifestPath, packageName, target, features = [], noDefaultFeatures = false }: CrateOptions = options;
  const selection: readonly string[] = [
    ...(features.length === 0 ? [] : ["--features", features.join(",")]),
    ...(noDefaultFeatures ? ["--no-default-features"] : []),
  ];
  const scope: readonly string[] = packageName === undefined ? [] : ["--package", packageName];
  const tree: string = runCargo(manifestPath, [
    "tree",
    ...["--edges", "normal", "--prefix", "none", "--format", "{p}", "--target", target ?? "all"],
    ...scope,
    ...selection,
  ]);
  const linked: ReadonlySet<string> = new Set(
    tree.split("\n").flatMap((line: string): readonly string[] => {
      const match: RegExpExecArray | null = /^(\S+) v(\S+)/.exec(line);
      return match === null ? [] : [`${match[1]}@${match[2]}`];
    }),
  );
  const metadata: unknown = JSON.parse(runCargo(manifestPath, ["metadata", "--format-version", "1", ...selection]));
  if (!isJsonObject(metadata)) throw new Error("cargo metadata did not print an object");
  const members: unknown = metadata["workspace_members"];
  const ownIds: ReadonlySet<unknown> = new Set(Array.isArray(members) ? members : []);
  const crates: readonly InstalledPackage[] = objectsIn(metadata, "packages").flatMap((crate: JsonObject): readonly InstalledPackage[] => {
    const name: string | undefined = stringField(crate, "name");
    const version: string | undefined = stringField(crate, "version");
    const manifest: string | undefined = stringField(crate, "manifest_path");
    if (name === undefined || version === undefined || manifest === undefined) throw new Error("cargo metadata lists a crate without a name");
    if (ownIds.has(crate["id"]) || !linked.has(`${name}@${version}`)) return [];
    const repository: string | undefined = stringField(crate, "repository");
    return [
      {
        kind: "installed",
        name,
        version,
        licence: stringField(crate, "license") ?? "see its licence text",
        homepage: repository === undefined ? stringField(crate, "homepage") : webAddress(repository),
        folder: dirname(manifest),
        isHelperOnly: false,
      },
    ];
  });
  return uniquePackages(crates);
}
