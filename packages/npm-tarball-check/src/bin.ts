#!/usr/bin/env node
import { parseArgs } from "node:util";
import type { Finding } from "./audit.js";
import { type CheckOptions, checkPackage, type CheckReport, type CommandRun, ownVersion } from "./check.js";

const USAGE: string = `Usage: npm-tarball-check [FOLDER] [options]

Packs the package in FOLDER (this folder when left out), installs the tarball in an
empty project, and checks its files, every export and its commands.

  --tarball FILE        check this tarball and pack nothing
  --out FOLDER          keep the packed tarball in FOLDER
  --allow GLOB          every file must match one of these; repeat it
  --require GLOB        a file that must be there; repeat it
  --forbid GLOB         a file that must not be there; repeat it
  --public              also check what a publish to the public registry needs
  --with PACKAGE        also install this name, tarball or folder; repeat it
  --offline             install with no registry and an empty cache
  --skip-import EXPORT  do not load this export (. or ./sub), only type-check it
  --no-types            the package ships no types
  --bin "NAME ARGS"     run a command like this instead of with --help; repeat it
  --skip-bin NAME       do not run this command
  --script FILE         run this script in the empty project too
  --json                print the report as JSON
  --version, --help

Exit codes: 0 all checks passed, 1 something is wrong with the package, 2 could not check it`;

type GivenValues = {
  readonly tarball?: string;
  readonly out?: string;
  readonly allow?: readonly string[];
  readonly require?: readonly string[];
  readonly forbid?: readonly string[];
  readonly public?: boolean;
  readonly with?: readonly string[];
  readonly offline?: boolean;
  readonly "skip-import"?: readonly string[];
  readonly "no-types"?: boolean;
  readonly bin?: readonly string[];
  readonly "skip-bin"?: readonly string[];
  readonly script?: string;
  readonly json?: boolean;
  readonly help?: boolean;
  readonly version?: boolean;
};

type GivenArguments = {
  readonly values: GivenValues;
  readonly positionals: readonly string[];
};

type Arguments = {
  readonly options: CheckOptions;
  readonly isJson: boolean;
  readonly isHelp: boolean;
  readonly isVersion: boolean;
};

function readArguments(args: readonly string[]): Arguments {
  const { values, positionals }: GivenArguments = parseOptions(args);
  if (positionals.length > 1) throw new Error(`One folder at a time, not ${positionals.join(", ")}`);
  if (values.tarball !== undefined && (positionals.length > 0 || values.out !== undefined)) {
    throw new Error("--tarball takes a packed package, so a folder or --out has no use beside it");
  }
  const commands: readonly CommandRun[] = (values.bin ?? []).map((text: string): CommandRun => {
    const [name = "", ...rest]: readonly string[] = text.trim().split(/\s+/);
    return { name, args: rest };
  });
  const options: CheckOptions = {
    folder: positionals[0] ?? ".",
    ...(values.tarball === undefined ? {} : { tarball: values.tarball }),
    ...(values.out === undefined ? {} : { out: values.out }),
    ...(values.script === undefined ? {} : { script: values.script }),
    files: {
      ...(values.allow === undefined ? {} : { allow: values.allow }),
      require: values.require ?? [],
      forbid: values.forbid ?? [],
    },
    isPublic: values.public ?? false,
    with: values.with ?? [],
    isOffline: values.offline ?? false,
    skipImports: values["skip-import"] ?? [],
    checkTypes: !(values["no-types"] ?? false),
    commands,
    skipCommands: values["skip-bin"] ?? [],
  };
  return { options, isJson: values.json ?? false, isHelp: values.help ?? false, isVersion: values.version ?? false };
}

function parseOptions(args: readonly string[]): GivenArguments {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      tarball: { type: "string" },
      out: { type: "string" },
      allow: { type: "string", multiple: true },
      require: { type: "string", multiple: true },
      forbid: { type: "string", multiple: true },
      public: { type: "boolean" },
      with: { type: "string", multiple: true },
      offline: { type: "boolean" },
      "skip-import": { type: "string", multiple: true },
      "no-types": { type: "boolean" },
      bin: { type: "string", multiple: true },
      "skip-bin": { type: "string", multiple: true },
      script: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
    },
  });
}

function printReport(report: CheckReport): void {
  console.log(`${report.name} ${report.version}, ${report.files.length} files, sha256 ${report.sha256}`);
  if (report.tarball !== undefined) console.log(report.tarball);
  for (const line of report.checked) console.log(`ok    ${line}`);
  for (const line of report.notes) console.log(`note  ${line}`);
  for (const { subject, message } of report.findings) console.error(`FAIL  ${subject} ${message}`);
}

async function main(): Promise<number> {
  try {
    const { options, isJson, isHelp, isVersion }: Arguments = readArguments(process.argv.slice(2));
    if (isHelp || isVersion) {
      console.log(isHelp ? USAGE : ownVersion());
      return 0;
    }
    const report: CheckReport = await checkPackage(options);
    if (isJson) console.log(JSON.stringify(report, undefined, 2));
    else printReport(report);
    const findings: readonly Finding[] = report.findings;
    return findings.length === 0 ? 0 : 1;
  } catch (error: unknown) {
    console.error(`npm-tarball-check: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

process.exitCode = await main();
