#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { acceptPictures } from "./accept.js";
import type { AcceptedPictures } from "./accept.js";
import { compareFolders } from "./compare.js";
import type { PictureComparison } from "./compare.js";
import { formatComparison } from "./format.js";
import { PictureFolderError } from "./pictures.js";
import { systemFolder } from "./system.js";

const HELP: string = `Usage:
  picture-baselines compare CURRENT BASELINES [--diff DIR] [--threshold N] [--max-ratio N] [--per-system] [--json FILE]
  picture-baselines accept CURRENT BASELINES [--only NAME]... [--prune] [--per-system]

compare   exits 0 when every picture matches and 1 when one does not
accept    makes the pictures in CURRENT the baselines

  --diff DIR       write each difference as a picture with the changed pixels in red
  --threshold N    how far apart two colors must be to count, 0 to 1 (default 0.02)
  --max-ratio N    the part of a picture that may change, 0 to 1 (default 0)
  --per-system     keep baselines in BASELINES/macos, BASELINES/linux or BASELINES/windows
  --json FILE      also write the result as JSON
  --only NAME      accept this picture only; may be given more than once
  --prune          also remove baselines whose picture is no longer taken

Exit codes: 0 match or accepted, 1 a picture differs, 2 wrong arguments or nothing to compare or accept.`;

const DIFFERENT: number = 1;
const UNUSABLE: number = 2;

type Flags = {
  readonly diff?: string;
  readonly threshold?: string;
  readonly "max-ratio"?: string;
  readonly "per-system"?: boolean;
  readonly json?: string;
  readonly only?: string[];
  readonly prune?: boolean;
  readonly help?: boolean;
};

/** Flags that say nothing to a command are refused, so a wrong guess cannot pass for a stricter run. */
const FLAGS_OF: Readonly<Record<string, readonly string[]>> = {
  compare: ["diff", "threshold", "max-ratio", "per-system", "json"],
  accept: ["only", "prune", "per-system"],
};

function readNumber(flag: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed: number = value.trim() === "" ? Number.NaN : Number(value);
  if (Number.isNaN(parsed)) throw new PictureFolderError(`${flag} needs a number, not "${value}"`);
  return parsed;
}

async function compare(current: string, baselines: string, flags: Flags): Promise<number> {
  const result: PictureComparison = await compareFolders({
    current,
    baselines,
    threshold: readNumber("--threshold", flags.threshold, 0.02),
    maxRatio: readNumber("--max-ratio", flags["max-ratio"], 0),
    ...(flags.diff === undefined ? {} : { diff: flags.diff }),
  });
  if (flags.json !== undefined) await writeFile(flags.json, `${JSON.stringify(result, null, 2)}\n`);
  console.log(formatComparison(result));
  return result.passed ? 0 : DIFFERENT;
}

async function accept(current: string, baselines: string, flags: Flags): Promise<number> {
  const { accepted, removed, notTaken }: AcceptedPictures = await acceptPictures({
    current,
    baselines,
    prune: flags.prune ?? false,
    ...(flags.only === undefined ? {} : { only: flags.only }),
  });
  console.log(`${accepted.length} accepted in ${baselines}${removed.length > 0 ? `, ${removed.length} removed` : ""}`);
  for (const name of removed) console.log(`removed      ${name}`);
  if (flags.only === undefined) for (const name of notTaken) console.log(`kept         ${name}: not taken this time; --prune removes it`);
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const { values, positionals }: { readonly values: Flags; readonly positionals: readonly string[] } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      diff: { type: "string" },
      threshold: { type: "string" },
      "max-ratio": { type: "string" },
      "per-system": { type: "boolean" },
      json: { type: "string" },
      only: { type: "string", multiple: true },
      prune: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const [command = "", current, folder, ...rest]: readonly string[] = positionals;
  const allowed: readonly string[] | undefined = FLAGS_OF[command];
  if (allowed === undefined || current === undefined || folder === undefined || rest.length > 0) throw new PictureFolderError(`give a command and two folders\n\n${HELP}`);
  const wrong: readonly string[] = Object.keys(values).filter((flag: string): boolean => !allowed.includes(flag));
  if (wrong.length > 0) throw new PictureFolderError(`${command} does not take --${wrong.join(", --")}`);
  const baselines: string = values["per-system"] ? systemFolder(folder) : folder;
  return command === "compare" ? compare(current, baselines, values) : accept(current, baselines, values);
}

function isUsageError(error: unknown): error is Error {
  return error instanceof PictureFolderError || (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"));
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  // Anything else is a fault of the machine or of this program, and keeps its stack.
  console.error(isUsageError(error) ? `picture-baselines: ${error.message}` : error);
  process.exitCode = UNUSABLE;
}
