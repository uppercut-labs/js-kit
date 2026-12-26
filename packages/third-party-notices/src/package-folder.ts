import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

/** A package whose code or files are inside the app, and where its licence files are. */
export type InstalledPackage = {
  readonly kind: "installed";
  readonly name: string;
  readonly version: string;
  /** What its manifest calls the licence, such as `MIT`. */
  readonly licence: string;
  readonly homepage: string | undefined;
  readonly folder: string;
  /** Only a build tool's own helper code is in the app, not the packages that tool bundles for itself. */
  readonly isHelperOnly: boolean;
};

export type PackageManifest = {
  readonly name: string | undefined;
  readonly version: string | undefined;
  readonly licence: string | undefined;
  readonly homepage: string | undefined;
  /** The stylesheet a package made of CSS points to. */
  readonly stylesheet: string | undefined;
  readonly dependencies: readonly string[];
  readonly optionalDependencies: readonly string[];
};

export type JsonObject = Readonly<Record<string, unknown>>;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringField(object: JsonObject, name: string): string | undefined {
  const value: unknown = object[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function keysOf(value: unknown): readonly string[] {
  return isJsonObject(value) ? Object.keys(value) : [];
}

/** `license: "MIT"`, the older `license: { type }` and the oldest `licenses: [{ type }, ...]`. */
function licenceName(manifest: JsonObject): string | undefined {
  const licence: unknown = manifest["license"] ?? manifest["licenses"];
  const names: readonly string[] = (Array.isArray(licence) ? licence : [licence]).flatMap((entry: unknown): readonly string[] => {
    const name: string | undefined = isJsonObject(entry) ? stringField(entry, "type") : typeof entry === "string" ? entry : undefined;
    return name === undefined ? [] : [name];
  });
  return names.length === 0 ? undefined : names.join(" OR ");
}

/** The ways a manifest writes a repository, as an address a reader can open. */
export function webAddress(repository: string): string {
  const shorthand: RegExpExecArray | null = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(repository);
  if (shorthand !== null) return `https://github.com/${shorthand[1]}`;
  return repository
    .replace(/^git\+/, "")
    .replace(/^(?:git|ssh):\/\/(?:git@)?/, "https://")
    .replace(/^git@([^:/]+):/, "https://$1/")
    .replace(/\.git(?=$|#)/, "");
}

function homepageOf(manifest: JsonObject): string | undefined {
  const repository: unknown = manifest["repository"];
  const address: string | undefined = isJsonObject(repository) ? stringField(repository, "url") : stringField(manifest, "repository");
  return address === undefined ? stringField(manifest, "homepage") : webAddress(address);
}

export function readManifest(folder: string): PackageManifest {
  const path: string = join(folder, "package.json");
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isJsonObject(parsed)) throw new Error(`${path} does not hold an object`);
  return {
    name: stringField(parsed, "name"),
    version: stringField(parsed, "version"),
    licence: licenceName(parsed),
    homepage: homepageOf(parsed),
    stylesheet: stringField(parsed, "style"),
    dependencies: keysOf(parsed["dependencies"]),
    optionalDependencies: keysOf(parsed["optionalDependencies"]),
  };
}

/** The package in a folder, or undefined when its package.json names none (many packages have one that only says `type`). */
export function packageIn(folder: string, isHelperOnly: boolean = false): InstalledPackage | undefined {
  if (!existsSync(join(folder, "package.json"))) return undefined;
  const { name, version, licence, homepage }: PackageManifest = readManifest(folder);
  if (name === undefined || version === undefined) return undefined;
  return { kind: "installed", name, version, licence: licence ?? "see its licence text", homepage, folder, isHelperOnly };
}

/** The package that owns a file under node_modules, or undefined for the app's own files. */
export function packageOfFile(file: string): InstalledPackage | undefined {
  const modules: string = `${sep}node_modules${sep}`;
  if (!file.includes(modules)) return undefined;
  for (let folder: string = dirname(file); folder.includes(modules); folder = dirname(folder)) {
    const found: InstalledPackage | undefined = packageIn(folder);
    if (found !== undefined) return found;
  }
  throw new Error(`${file} is under node_modules, but no package.json above it names a package`);
}

/** The folder Node would load `name` from for a file in `from`, with links followed (pnpm keeps a package's own dependencies there). */
export function locatePackage(from: string, name: string): string | undefined {
  for (let folder: string = realpathSync(from); ; folder = dirname(folder)) {
    const candidate: string = basename(folder) === "node_modules" ? join(folder, name) : join(folder, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(folder) === folder) return undefined;
  }
}

/** One entry for each name and version, in an order no computer's language settings change. */
export function uniquePackages(packages: readonly InstalledPackage[]): readonly InstalledPackage[] {
  let found: Map<string, InstalledPackage> = new Map<string, InstalledPackage>();
  for (const each of packages) {
    const key: string = `${each.name}@${each.version}`;
    const known: InstalledPackage | undefined = found.get(key);
    found.set(key, known === undefined ? each : { ...known, isHelperOnly: known.isHelperOnly && each.isHelperOnly });
  }
  return [...found.values()].sort(comparePackages);
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

type NamedVersion = {
  readonly name: string;
  readonly version: string;
};

export function comparePackages(left: NamedVersion, right: NamedVersion): number {
  return compareText(left.name, right.name) || compareText(left.version, right.version);
}
