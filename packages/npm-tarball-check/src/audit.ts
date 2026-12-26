import { isTypesTarget, type ExportTarget, type PackageExport } from "./exports.js";
import { type JsonObject, objectField, stringField } from "./json.js";

/** One thing wrong with the package. */
export type Finding = {
  readonly check: "files" | "manifest" | "import" | "types" | "command" | "script";
  /** The file, export or command it is about. */
  readonly subject: string;
  readonly message: string;
};

export type FileRules = {
  /** When given, every file must match one of these. A file named here in full may also be one that never belongs. */
  readonly allow?: readonly string[];
  readonly require?: readonly string[];
  /** Added to the files that never belong in a package. */
  readonly forbid?: readonly string[];
};

/** Files that are only ever packed by mistake: secrets, editor and system litter, and packages inside packages. */
const NEVER_PACKED: readonly string[] = [
  "**/.env",
  "**/.env.local",
  "**/.env.*.local",
  "**/.env.production",
  "**/.env.development",
  "**/.npmrc",
  "**/.dev.vars",
  "**/*.pem",
  "**/id_rsa",
  "**/id_ed25519",
  "**/.DS_Store",
  "**/*.tgz",
  "**/.git/**",
];

/** A path pattern: `*` stays inside one folder, `**` crosses them, and a pattern ending in `/` means everything below. */
export function globPattern(glob: string): RegExp {
  const source: string = (glob.endsWith("/") ? `${glob}**` : glob)
    .replace(/^\.\//, "")
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part: string): string => {
      switch (part) {
        case "**/":
          return "(?:.*/)?";
        case "**":
          return ".*";
        case "*":
          return "[^/]*";
        case "?":
          return "[^/]";
        default:
          return part.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      }
    })
    .join("");
  return new RegExp(`^${source}$`);
}

export function auditFiles(paths: readonly string[], rules: FileRules): readonly Finding[] {
  function matches(path: string, globs: readonly string[]): boolean {
    return globs.some((glob: string): boolean => globPattern(glob).test(path));
  }
  const { allow, require: required = [], forbid = [] }: FileRules = rules;
  return [
    ...required
      .filter((glob: string): boolean => !paths.some((path: string): boolean => matches(path, [glob])))
      .map((glob: string): Finding => ({ check: "files", subject: glob, message: "is required, and the tarball does not hold it" })),
    ...paths
      .filter((path: string): boolean => (matches(path, NEVER_PACKED) && !(allow ?? []).includes(path)) || matches(path, forbid))
      .map((path: string): Finding => ({ check: "files", subject: path, message: "must not be in the tarball" })),
    ...paths
      .filter((path: string): boolean => allow !== undefined && path !== "package.json" && !matches(path, allow))
      .map((path: string): Finding => ({ check: "files", subject: path, message: "is not on the allowed list" })),
  ];
}

export type PackageCommand = {
  readonly name: string;
  /** From the package's root. */
  readonly path: string;
};

export function packageCommands(manifest: JsonObject): readonly PackageCommand[] {
  const field: unknown = manifest["bin"];
  // One command written as plain text takes the package's name without its scope.
  const named: JsonObject =
    typeof field === "string" ? { [(stringField(manifest, "name") ?? "").replace(/^@[^/]+\//, "")]: field } : objectField(manifest, "bin");
  return Object.entries(named).flatMap(([name, path]: [string, unknown]): readonly PackageCommand[] =>
    typeof path === "string" ? [{ name, path: path.replace(/^\.\//, "") }] : [],
  );
}

function auditTargets(paths: ReadonlySet<string>, exports: readonly PackageExport[], commands: readonly PackageCommand[]): readonly Finding[] {
  return [
    ...exports.flatMap(({ subpath, targets }: PackageExport): readonly Finding[] => {
      if (targets.length === 0) return [{ check: "manifest", subject: `exports ${subpath}`, message: "leads to no file" }];
      const missing: ReadonlySet<string> = new Set(
        targets.map(({ path }: ExportTarget): string => path).filter((path: string): boolean => !paths.has(path)),
      );
      return [...missing].map(
        (path: string): Finding => ({ check: "manifest", subject: `exports ${subpath}`, message: `leads to ${path}, which the tarball does not hold` }),
      );
    }),
    ...commands
      .filter(({ path }: PackageCommand): boolean => !paths.has(path))
      .map(({ name, path }: PackageCommand): Finding => ({ check: "manifest", subject: `bin ${name}`, message: `leads to ${path}, which the tarball does not hold` })),
  ];
}

/** Dependencies that install here and nowhere else, and those npm 12 refuses to fetch unless its user allows it. */
function auditDependencies(manifest: JsonObject): readonly Finding[] {
  return ["dependencies", "optionalDependencies", "peerDependencies"].flatMap((field: string): readonly Finding[] =>
    Object.entries(objectField(manifest, field)).flatMap(([name, range]: [string, unknown]): readonly Finding[] => {
      const subject: string = `${field} ${name}`;
      if (typeof range !== "string") return [{ check: "manifest", subject, message: "has no version range" }];
      if (/^(?:file|link|portal|workspace|catalog|patch):|^[./~]/.test(range) && !/^~\d/.test(range)) {
        return [{ check: "manifest", subject, message: `is ${range}, which only resolves in this repository` }];
      }
      if (/^(?:git[+:]|github:|gitlab:|bitbucket:|https?:|[\w.-]+\/[\w.-]+(?:#|$))/.test(range)) {
        return [{ check: "manifest", subject, message: `is ${range}. npm 12 does not fetch from git or an address unless each user allows it` }];
      }
      return [];
    }),
  );
}

/** What `npm publish` refuses, or accepts and a public user then trips over. */
function auditPublic(manifest: JsonObject, paths: ReadonlySet<string>): readonly Finding[] {
  function finding(subject: string, message: string): Finding {
    return { check: "manifest", subject, message };
  }
  const licence: string | undefined = stringField(manifest, "license");
  const licenceFile: string | undefined = /^SEE LICEN[CS]E IN (.+)$/i.exec(licence ?? "")?.[1];
  const hasLicenceFile: boolean = [...paths].some((path: string): boolean => /^licen[cs]e(?:\.|-|$)/i.test(path));
  const isScoped: boolean = (stringField(manifest, "name") ?? "").startsWith("@");
  return [
    ...(manifest["private"] === true ? [finding("private", "is true, and npm publish refuses a private package")] : []),
    ...(isScoped && stringField(objectField(manifest, "publishConfig"), "access") !== "public"
      ? [finding("publishConfig.access", 'is not "public", so npm publishes a scoped package as restricted')]
      : []),
    ...(manifest["repository"] === undefined ? [finding("repository", "is missing, so relative links in the README go nowhere on npm")] : []),
    ...(licence === undefined || licence === "UNLICENSED" ? [finding("license", `is ${licence ?? "missing"}, so nobody may use the package`)] : []),
    ...(licenceFile !== undefined && !paths.has(licenceFile) ? [finding("license", `names ${licenceFile}, which the tarball does not hold`)] : []),
    ...(licenceFile === undefined && !hasLicenceFile ? [finding("license", "has no LICENSE file beside it in the tarball")] : []),
  ];
}

export type ManifestAudit = {
  readonly manifest: JsonObject;
  readonly paths: readonly string[];
  readonly exports: readonly PackageExport[];
  readonly commands: readonly PackageCommand[];
  readonly isPublic: boolean;
};

export function auditManifest({ manifest, paths, exports, commands, isPublic }: ManifestAudit): readonly Finding[] {
  const held: ReadonlySet<string> = new Set(paths);
  return [...auditTargets(held, exports, commands), ...auditDependencies(manifest), ...(isPublic ? auditPublic(manifest, held) : [])];
}

/** The file Node would load for an export, for telling code from data and from types alone. */
export function codeTarget(entry: PackageExport): string | undefined {
  return entry.targets.find((target: ExportTarget): boolean => !isTypesTarget(target))?.path;
}
