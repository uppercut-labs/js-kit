import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  auditFiles,
  auditManifest,
  codeTarget,
  type FileRules,
  type Finding,
  type PackageCommand,
  packageCommands,
} from "./audit.js";
import { type Consumer, type InstallOptions, withInstalledPackage } from "./consumer.js";
import { type PackageExport, packageExports } from "./exports.js";
import { type JsonObject, objectField } from "./json.js";
import { failureText, runCommand, type RunResult, withoutFolder } from "./run.js";
import { manifestOf, openTarball, type PackedFile, type PackedPackage, packPackage } from "./tarball.js";
import { findTypescript, typeFindings } from "./type-check.js";

const RUN_TIMEOUT_MS: number = 60_000;

/** A run of one of the package's commands. */
export type CommandRun = {
  readonly name: string;
  readonly args: readonly string[];
};

export type CheckOptions = InstallOptions & {
  /** The package's folder, to pack it. Also where `typescript` is looked for. */
  readonly folder: string;
  /** A tarball that is already packed. Nothing is packed again. */
  readonly tarball?: string;
  /** Keep the packed tarball in this folder. */
  readonly out?: string;
  readonly files?: FileRules;
  /** Also check what a publish to the public registry needs. */
  readonly isPublic?: boolean;
  /** Exports that cannot be loaded by Node alone, such as `./styles` or `.` of a package that needs a browser. */
  readonly skipImports?: readonly string[];
  /** On unless set to false, for a package that ships no types. */
  readonly checkTypes?: boolean;
  /** Runs of the commands. Each command without one is run with `--help`. */
  readonly commands?: readonly CommandRun[];
  /** Commands that are not run at all. */
  readonly skipCommands?: readonly string[];
  /** A script copied into the empty project and run there, for the package's own checks. */
  readonly script?: string;
};

export type CheckReport = {
  readonly name: string;
  readonly version: string;
  /** Where the tarball is, or undefined when it was packed for this check alone. */
  readonly tarball: string | undefined;
  readonly sha256: string;
  readonly files: readonly string[];
  /** What was run, one line each. */
  readonly checked: readonly string[];
  /** Things to know that fail nothing. */
  readonly notes: readonly string[];
  readonly findings: readonly Finding[];
};

type CheckResult = {
  readonly checked: readonly string[];
  readonly findings: readonly Finding[];
};

/** A failed run in the program's own words, with paths written from the empty project, which is gone by the time it is read. */
function installedFailure(run: RunResult, timeoutMs: number, folder: string): string {
  return withoutFolder(failureText(run, timeoutMs), folder);
}

function isCode(path: string): boolean {
  return /\.(?:[cm]?[jt]sx?|node)$/.test(path);
}

/** An export that needs a peer its user may leave out fails here for want of that peer, not because it is broken. */
function optionalPeerHint(message: string, manifest: JsonObject): string {
  const missing: string | undefined = /Cannot find (?:package|module) '((?:@[^/']+\/)?[^/']+)/.exec(message)?.[1];
  const isOptional: boolean = missing !== undefined && Object.hasOwn(objectField(manifest, "peerDependenciesMeta"), missing);
  return isOptional ? `\n${missing} is an optional peer dependency: pass --with ${missing} to check this export.` : "";
}

async function checkImport(manifest: JsonObject, name: string, entry: PackageExport, { folder, env }: Consumer): Promise<CheckResult> {
  const specifier: string = name + entry.subpath.slice(1);
  const quoted: string = JSON.stringify(specifier);
  const target: string | undefined = codeTarget(entry);
  const canRequire: boolean = entry.targets.some(({ conditions }: PackageExport["targets"][number]): boolean => conditions.includes("require"));
  // A stylesheet or a data file is found, and read as JSON when it is that; only code is run.
  const hasCode: boolean = target !== undefined && isCode(target);
  const load: string = hasCode
    ? `await import(${quoted});${canRequire ? ` createRequire(import.meta.url)(${quoted});` : ""}`
    : `const text = readFileSync(new URL(import.meta.resolve(${quoted})), "utf8"); if (${String(target?.endsWith(".json") ?? false)}) JSON.parse(text);`;
  // A module that keeps a timer or a server open must not keep the check waiting.
  const source: string = `import { createRequire } from "node:module"; import { readFileSync } from "node:fs"; ${load} process.exit(0);`;
  const run: RunResult = await runCommand(process.execPath, ["--input-type=module", "--eval", source], { cwd: folder, env, timeoutMs: RUN_TIMEOUT_MS });
  if (run.code === 0) return { checked: [`${hasCode ? "import" : "read"} ${specifier}${hasCode && canRequire ? ", also with require" : ""}`], findings: [] };
  const message: string = installedFailure(run, RUN_TIMEOUT_MS, folder);
  return { checked: [], findings: [{ check: "import", subject: specifier, message: message + optionalPeerHint(message, manifest) }] };
}

async function runInstalled({ name, args }: CommandRun, { folder, env }: Consumer): Promise<RunResult> {
  const isWindows: boolean = process.platform === "win32";
  // Through the link npm made, so the `#!` line and the executable bit are part of the check.
  const link: string = join(folder, "node_modules/.bin", isWindows ? `${name}.cmd` : name);
  if (!isWindows) return runCommand(link, args, { cwd: folder, env, timeoutMs: RUN_TIMEOUT_MS });
  const quoted: readonly string[] = args.map((arg: string): string => `"${arg.replaceAll('"', '""')}"`);
  return runCommand(`"${link}"`, quoted, { cwd: folder, env, timeoutMs: RUN_TIMEOUT_MS, isShell: true });
}

async function checkCommand(command: CommandRun, version: string, consumer: Consumer): Promise<CheckResult> {
  const shown: string = [command.name, ...command.args].join(" ");
  const run: RunResult = await runInstalled(command, consumer);
  const isVersion: boolean = command.args.length === 1 && command.args[0] === "--version";
  const message: string | undefined =
    run.code !== 0
      ? installedFailure(run, RUN_TIMEOUT_MS, consumer.folder)
      : isVersion && !run.stdout.includes(version)
        ? `it printed ${JSON.stringify(run.stdout.trim())}, not ${version}`
        : run.stdout.trim() === "" && run.stderr.trim() === ""
          ? "it exited 0 and printed nothing"
          : undefined;
  if (message === undefined) return { checked: [`run ${shown}`], findings: [] };
  return { checked: [], findings: [{ check: "command", subject: shown, message }] };
}

async function checkScript(script: string, { folder, env }: Consumer): Promise<CheckResult> {
  const copy: string = join(folder, `own-check-${basename(script)}`);
  cpSync(script, copy);
  const run: RunResult = await runCommand(process.execPath, [copy], { cwd: folder, env, timeoutMs: RUN_TIMEOUT_MS * 5 });
  if (run.code === 0) return { checked: [`run ${basename(script)}`], findings: [] };
  return { checked: [], findings: [{ check: "script", subject: basename(script), message: installedFailure(run, RUN_TIMEOUT_MS * 5, folder) }] };
}

function joinResults(results: readonly CheckResult[]): CheckResult {
  return {
    checked: results.flatMap(({ checked }: CheckResult): readonly string[] => checked),
    findings: results.flatMap(({ findings }: CheckResult): readonly Finding[] => findings),
  };
}

function refuseUnknownNames(options: CheckOptions, exports: readonly PackageExport[], commands: readonly PackageCommand[]): void {
  const names: readonly string[] = commands.map(({ name }: PackageCommand): string => name);
  const given: readonly string[] = [...(options.commands ?? []).map(({ name }: CommandRun): string => name), ...(options.skipCommands ?? [])];
  const unknownCommand: string | undefined = given.find((name: string): boolean => !names.includes(name));
  if (unknownCommand !== undefined) throw new Error(`The package has no command ${unknownCommand}. It has: ${names.join(", ") || "none"}`);
  const subpaths: readonly string[] = exports.map(({ subpath }: PackageExport): string => subpath);
  const unknownExport: string | undefined = options.skipImports?.find((subpath: string): boolean => !subpaths.includes(subpath));
  if (unknownExport !== undefined) throw new Error(`The package has no export ${unknownExport}. It has: ${subpaths.join(", ") || "none"}`);
}

async function checkInstalled(
  { name, version, files }: PackedPackage,
  exports: readonly PackageExport[],
  commands: readonly PackageCommand[],
  options: CheckOptions,
  consumer: Consumer,
): Promise<CheckResult> {
  let results: CheckResult[] = [];
  for (const entry of exports) {
    const isTypesOnly: boolean = codeTarget(entry) === undefined;
    if (!isTypesOnly && !(options.skipImports ?? []).includes(entry.subpath)) results.push(await checkImport(manifestOf(files), name, entry, consumer));
  }
  const typed: readonly PackageExport[] = exports.filter((entry: PackageExport): boolean => {
    const target: string | undefined = codeTarget(entry);
    // A pattern can offer the declaration files themselves, which nobody imports by that name.
    return !/\.d\.[cm]?ts$/.test(entry.subpath) && (target === undefined || isCode(target));
  });
  if (options.checkTypes !== false && typed.length > 0) {
    const compiler: string | undefined = findTypescript(options.folder);
    if (compiler === undefined) throw new Error("typescript is not installed here. Install it, or pass --no-types for a package that ships none");
    const findings: readonly Finding[] = await typeFindings(compiler, name, typed, consumer);
    results.push({ checked: findings.length === 0 ? [`type-check ${typed.length} exports`] : [], findings });
  }
  const skipped: readonly string[] = options.skipCommands ?? [];
  for (const command of commands.filter((each: PackageCommand): boolean => !skipped.includes(each.name))) {
    const given: readonly CommandRun[] = (options.commands ?? []).filter((each: CommandRun): boolean => each.name === command.name);
    const runs: readonly CommandRun[] = given.length > 0 ? given : [{ name: command.name, args: ["--help"] }];
    for (const each of runs) results.push(await checkCommand(each, version, consumer));
  }
  if (options.script !== undefined) results.push(await checkScript(options.script, consumer));
  return joinResults(results);
}

function installScriptNotes(manifest: JsonObject): readonly string[] {
  const names: readonly string[] = Object.keys(objectField(manifest, "scripts")).filter((name: string): boolean =>
    /^(?:pre|post)?install$/.test(name),
  );
  return names.length === 0 ? [] : [`npm 12 does not run its ${names.join(" and ")} script unless the user allows it, and neither did this check`];
}

async function checkPacked(packed: PackedPackage, options: CheckOptions, tarball: string | undefined): Promise<CheckReport> {
  const manifest: JsonObject = manifestOf(packed.files);
  const paths: readonly string[] = packed.files.map(({ path }: PackedFile): string => path);
  const exports: readonly PackageExport[] = packageExports(manifest, paths);
  const commands: readonly PackageCommand[] = packageCommands(manifest);
  if (exports.length === 0 && commands.length === 0) throw new Error(`${packed.name} has no exports and no commands, so there is nothing to check`);
  refuseUnknownNames(options, exports, commands);
  const audited: readonly Finding[] = [
    ...auditFiles(paths, options.files ?? {}),
    ...auditManifest({ manifest, paths, exports, commands, isPublic: options.isPublic ?? false }),
  ];
  // A package that names files it does not hold, or a dependency nobody else can resolve, fails to install or load for that
  // reason alone. Saying it once is clearer.
  const isBroken: boolean = audited.some(({ check, subject }: Finding): boolean => check === "manifest" && /^(?:exports|bin|\w*ependencies) /.test(subject));
  const { checked, findings }: CheckResult = isBroken
    ? { checked: [], findings: [] }
    : await withInstalledPackage(packed, options, (consumer: Consumer): Promise<CheckResult> =>
        checkInstalled(packed, exports, commands, options, consumer),
      );
  return {
    name: packed.name,
    version: packed.version,
    tarball,
    sha256: packed.sha256,
    files: paths.toSorted(),
    checked,
    notes: [...installScriptNotes(manifest), ...(isBroken ? ["not installed, because of the manifest"] : [])],
    findings: [...audited, ...findings],
  };
}

/** Packs a package, or takes a packed one, and checks what someone who installs it gets. */
export async function checkPackage(options: CheckOptions): Promise<CheckReport> {
  if (options.script !== undefined && !existsSync(options.script)) throw new Error(`${options.script} does not exist`);
  if (options.tarball !== undefined) return checkPacked(openTarball(options.tarball), options, resolve(options.tarball));
  if (!existsSync(join(options.folder, "package.json"))) throw new Error(`${resolve(options.folder)} has no package.json`);
  if (options.out !== undefined) {
    mkdirSync(options.out, { recursive: true });
    const packed: PackedPackage = await packPackage(options.folder, options.out);
    return checkPacked(packed, options, packed.file);
  }
  const scratch: string = mkdtempSync(join(tmpdir(), "npm-tarball-check-pack-"));
  try {
    return await checkPacked(await packPackage(options.folder, scratch), options, undefined);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The version in this package's own manifest, for `--version`. */
export function ownVersion(): string {
  const text: string = readFileSync(join(dirname(import.meta.dirname), "package.json"), "utf8");
  const parsed: unknown = JSON.parse(text);
  const version: unknown = typeof parsed === "object" && parsed !== null && "version" in parsed ? parsed.version : undefined;
  if (typeof version !== "string") throw new Error("package.json has no version");
  return version;
}
