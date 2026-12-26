// Reading a receipt back and finding out whether it is still true.
import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  comparePaths,
  errorText,
  type FileRecord,
  hashFile,
  type InputRecord,
  parseReceipt,
  type Receipt,
  ReceiptError,
  type Source,
} from "./receipt.js";
import { listFiles, pathInside } from "./write.js";

export type ProblemKind = "missing" | "changed" | "escapes" | "unlisted" | "failed" | "not-clean" | "other-commit";

export type Problem = {
  readonly kind: ProblemKind;
  /** The file it is about, or for the last three kinds a word on what was found. */
  readonly subject: string;
};

export type Verified = {
  readonly receipt: Receipt;
  /** Empty when the receipt is still true and the run passed. */
  readonly problems: readonly Problem[];
  /** Inputs not looked at: all of them without inputsRoot, and always the ones from outside the project. */
  readonly uncheckedInputs: readonly string[];
};

export type VerifyOptions = {
  /** Also report files in the receipt's folder that it does not list. */
  readonly strict?: boolean;
  /** Refuse a run on changed or unknown code. */
  readonly requireClean?: boolean;
  /** The full commit id the run must have used. */
  readonly commit?: string;
  /** The project to hash the inputs in. */
  readonly inputsRoot?: string;
};

/** Hashes every output again and reports what no longer fits. Throws a ReceiptError when file is no receipt. */
export async function verifyReceipt(file: string, options: VerifyOptions = {}): Promise<Verified> {
  const receipt: Receipt = parseReceipt(await readJson(file));
  const folder: string = await realpath(dirname(resolve(file)));
  let problems: Problem[] = [...(await findFileProblems(receipt.outputs, folder))];
  const inputsRoot: string | undefined = options.inputsRoot;
  const checked: readonly InputRecord[] =
    inputsRoot === undefined ? [] : receipt.inputs.filter((input: InputRecord): boolean => input.outside !== true);
  if (inputsRoot !== undefined) problems.push(...(await findFileProblems(checked, await realpath(inputsRoot))));
  if (options.strict === true) {
    const listed: ReadonlySet<string> = new Set([
      basename(file),
      ...receipt.outputs.map((record: FileRecord): string => record.path),
    ]);
    const extra: readonly string[] = (await listFiles([folder]))
      .map((path: string): string => pathInside(folder, path) ?? path)
      .filter((name: string): boolean => !listed.has(name))
      .sort(comparePaths);
    problems.push(...extra.map((subject: string): Problem => ({ kind: "unlisted", subject })));
  }
  if (!receipt.result.passed) problems.push({ kind: "failed", subject: receipt.run });
  const source: Source = receipt.source;
  if (options.requireClean === true && source.kind !== "clean") {
    problems.push({ kind: "not-clean", subject: describeSource(source) });
  }
  if (options.commit !== undefined && (source.kind === "unknown" || source.commit !== options.commit)) {
    problems.push({ kind: "other-commit", subject: describeSource(source) });
  }
  return {
    receipt,
    problems,
    uncheckedInputs: receipt.inputs
      .filter((input: InputRecord): boolean => !checked.includes(input))
      .map((input: InputRecord): string => input.path),
  };
}

/** The code the run used, in a few words that never let a changed tree pass for its commit. */
function describeSource(source: Source): string {
  switch (source.kind) {
    case "clean":
      return `commit ${source.commit.slice(0, 12)}`;
    case "dirty": {
      const more: string = source.changes.length > 1 ? ` and ${source.changes.length - 1} more` : "";
      return `commit ${source.commit.slice(0, 12)} with changes to ${source.changes[0] ?? ""}${more}`;
    }
    case "unknown":
      return `unknown source, ${source.reason}`;
    default:
      return assertNever(source);
  }
}

async function findFileProblems(records: readonly FileRecord[], folder: string): Promise<readonly Problem[]> {
  let problems: Problem[] = [];
  for (const record of records) {
    const path: string = join(folder, record.path);
    if (!existsSync(path) || !(await stat(path)).isFile()) {
      problems.push({ kind: "missing", subject: record.path });
    } else if (pathInside(folder, await realpath(path)) === undefined) {
      problems.push({ kind: "escapes", subject: record.path });
    } else {
      const now: FileRecord = await hashFile(path, record.path);
      if (now.sha256 !== record.sha256 || now.bytes !== record.bytes) {
        problems.push({ kind: "changed", subject: record.path });
      }
    }
  }
  return problems;
}

async function readJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new ReceiptError(`cannot read ${file}: ${errorText(error)}`, { cause: error });
  }
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch (error) {
    throw new ReceiptError(`${file} is not JSON: ${errorText(error)}`, { cause: error });
  }
}

function assertNever(value: never): never {
  throw new Error("Unexpected source kind", { cause: value });
}
