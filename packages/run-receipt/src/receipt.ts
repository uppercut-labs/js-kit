// The receipt's shape: what schema/run-receipt.schema.json says, checked by hand so that nothing has to be installed.
import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";

export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [name: string]: JsonValue };

/** Every file is as committed. */
export type CleanSource = {
  readonly kind: "clean";
  readonly commit: string;
  readonly paths: readonly string[];
};

/** Some files differ from the commit. Two runs with the same commit and digest ran the same files. */
export type DirtySource = {
  readonly kind: "dirty";
  readonly commit: string;
  readonly paths: readonly string[];
  readonly changes: readonly string[];
  readonly digest: string;
};

/** Git could not say. Never the same as clean. */
export type UnknownSource = {
  readonly kind: "unknown";
  readonly paths: readonly string[];
  readonly reason: string;
};

export type Source = CleanSource | DirtySource | UnknownSource;

export type FileRecord = {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
};

/** An input from outside the project keeps only its name, because its folder says something about the machine. */
export type InputRecord = FileRecord & { readonly outside?: true };

export type RunSystem = {
  readonly os: string;
  readonly arch: string;
};

export type RunResult = {
  readonly passed: boolean;
  /** The run's own numbers and notes. */
  readonly details?: JsonValue;
};

export type Receipt = {
  readonly schema: "run-receipt/1";
  readonly run: string;
  readonly startedAt: string;
  readonly seconds: number;
  readonly command: readonly string[] | null;
  readonly source: Source;
  readonly system: RunSystem;
  readonly tools: Readonly<Record<string, string>>;
  readonly inputs: readonly InputRecord[];
  readonly outputs: readonly FileRecord[];
  readonly result: RunResult;
};

/** A receipt cannot be read or written. The message says where and why. */
export class ReceiptError extends Error {
  override readonly name: string = "ReceiptError";
}

type JsonObject = Readonly<Record<string, unknown>>;

const RUN_NAME: RegExp = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const STARTED_AT: RegExp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const COMMIT: RegExp = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SHA256: RegExp = /^[0-9a-f]{64}$/;
// Relative, with forward slashes, never climbing out: no "/x", "C:x", "a\b", "a/../b" or empty part.
const SAFE_PATH: RegExp = /^(?!([^]*\/)?\.{0,2}(\/|$))[^\\:\0]+$/;
const RECEIPT_FIELDS: readonly string[] = [
  "schema",
  "run",
  "startedAt",
  "seconds",
  "command",
  "source",
  "system",
  "tools",
  "inputs",
  "outputs",
  "result",
];

/** Returns decoded JSON as a Receipt, or throws a ReceiptError naming the first field that is wrong. */
export function parseReceipt(value: unknown): Receipt {
  const top: JsonObject = parseFields(value, "receipt", RECEIPT_FIELDS);
  if (top["schema"] !== "run-receipt/1") throw new ReceiptError("schema: must be run-receipt/1");
  const result: JsonObject = parseFields(top["result"], "result", ["passed"], ["details"]);
  const passed: unknown = result["passed"];
  if (typeof passed !== "boolean") throw new ReceiptError("result.passed: must be true or false");
  const seconds: unknown = top["seconds"];
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    throw new ReceiptError("seconds: must be a number, 0 or more");
  }
  const system: JsonObject = parseFields(top["system"], "system", ["os", "arch"]);
  return {
    schema: "run-receipt/1",
    run: parseMatch(top["run"], "run", RUN_NAME),
    startedAt: parseMatch(top["startedAt"], "startedAt", STARTED_AT),
    seconds,
    command: top["command"] === null ? null : parseCommand(top["command"]),
    source: parseSource(top["source"]),
    system: { os: parseFilled(system["os"], "system.os"), arch: parseFilled(system["arch"], "system.arch") },
    tools: parseTools(top["tools"]),
    inputs: parseFiles(top["inputs"], "inputs", ["outside"]).map(parseInput),
    outputs: parseFiles(top["outputs"], "outputs", []).map(parseFile),
    result: "details" in result ? { passed, details: parseJson(result["details"], "result.details") } : { passed },
  };
}

/** The value as plain JSON, or a ReceiptError for what JSON would drop or change, such as NaN or undefined. */
export function parseJson(value: unknown, where: string): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item: unknown, index: number): JsonValue => parseJson(item, `${where}[${index}]`));
  }
  if (isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]: [string, unknown]): [string, JsonValue] => [
        name,
        parseJson(item, `${where}.${name}`),
      ]),
    );
  }
  throw new ReceiptError(`${where}: cannot be written as JSON`);
}

/** The SHA-256 and size of a file, or a ReceiptError when it cannot be read. */
export async function hashFile(file: string, path: string): Promise<FileRecord> {
  let hash: Hash = createHash("sha256");
  let bytes: number = 0;
  try {
    for await (const block of createReadStream(file)) {
      hash.update(block);
      bytes += block.length;
    }
  } catch (error) {
    throw new ReceiptError(`cannot read ${file}: ${errorText(error)}`, { cause: error });
  }
  return { path, sha256: hash.digest("hex"), bytes };
}

/** Paths sort by their UTF-8 bytes, as Git sorts them, so every language agrees. */
export function comparePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseSource(value: unknown): Source {
  const kind: unknown = isObject(value) ? value["kind"] : undefined;
  switch (kind) {
    case "clean": {
      const clean: JsonObject = parseFields(value, "source", ["kind", "commit", "paths"]);
      return {
        kind,
        commit: parseMatch(clean["commit"], "source.commit", COMMIT),
        paths: parsePaths(clean["paths"], "source.paths"),
      };
    }
    case "dirty": {
      const dirty: JsonObject = parseFields(value, "source", ["kind", "commit", "paths", "changes", "digest"]);
      // Names as Git gives them. Nothing opens them, so they may hold a colon or a backslash.
      const changes: readonly string[] = parseTexts(dirty["changes"], "source.changes");
      if (changes.length === 0) throw new ReceiptError("source.changes: a dirty tree has at least one");
      return {
        kind,
        commit: parseMatch(dirty["commit"], "source.commit", COMMIT),
        paths: parsePaths(dirty["paths"], "source.paths"),
        changes,
        digest: parseMatch(dirty["digest"], "source.digest", SHA256),
      };
    }
    case "unknown": {
      const unknown: JsonObject = parseFields(value, "source", ["kind", "paths", "reason"]);
      return {
        kind,
        paths: parsePaths(unknown["paths"], "source.paths"),
        reason: parseFilled(unknown["reason"], "source.reason"),
      };
    }
    default: // Unchecked JSON, so any other value can turn up here.
      throw new ReceiptError("source.kind: must be clean, dirty or unknown");
  }
}

type CheckedFile = { readonly entry: JsonObject; readonly record: FileRecord };

function parseFiles(value: unknown, where: string, optional: readonly string[]): readonly CheckedFile[] {
  if (!Array.isArray(value)) throw new ReceiptError(`${where}: must be a list`);
  const files: readonly CheckedFile[] = value.map((item: unknown, index: number): CheckedFile => {
    const here: string = `${where}[${index}]`;
    const entry: JsonObject = parseFields(item, here, ["path", "sha256", "bytes"], optional);
    const bytes: unknown = entry["bytes"];
    if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0) {
      throw new ReceiptError(`${here}.bytes: must be a whole number, 0 or more`);
    }
    if ("outside" in entry && entry["outside"] !== true) {
      throw new ReceiptError(`${here}.outside: must be true, or left out`);
    }
    const path: string = parseMatch(entry["path"], `${here}.path`, SAFE_PATH);
    return { entry, record: { path, sha256: parseMatch(entry["sha256"], `${here}.sha256`, SHA256), bytes } };
  });
  if (new Set(files.map((file: CheckedFile): string => file.record.path)).size < files.length) {
    throw new ReceiptError(`${where}: a path is listed twice`);
  }
  return files;
}

function parseFile(file: CheckedFile): FileRecord {
  return file.record;
}

function parseInput(file: CheckedFile): InputRecord {
  return "outside" in file.entry ? { ...file.record, outside: true } : file.record;
}

function parseTools(value: unknown): Readonly<Record<string, string>> {
  if (!isObject(value)) throw new ReceiptError("tools: must be an object");
  return Object.fromEntries(
    Object.entries(value).map(([name, version]: [string, unknown]): [string, string] => [
      name,
      parseFilled(version, `tools.${name}`),
    ]),
  );
}

function parseCommand(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isText)) {
    throw new ReceiptError("command: must be null or a list of texts");
  }
  return value;
}

function parsePaths(value: unknown, where: string): readonly string[] {
  return parseTexts(value, where).map((path: string, index: number): string =>
    parseMatch(path, `${where}[${index}]`, SAFE_PATH),
  );
}

function parseTexts(value: unknown, where: string): readonly string[] {
  if (!Array.isArray(value)) throw new ReceiptError(`${where}: must be a list`);
  const texts: readonly string[] = value.map((text: unknown, index: number): string =>
    parseFilled(text, `${where}[${index}]`),
  );
  if (new Set(texts).size < texts.length) throw new ReceiptError(`${where}: a path is listed twice`);
  return texts;
}

function parseFields(
  value: unknown,
  where: string,
  required: readonly string[],
  optional: readonly string[] = [],
): JsonObject {
  if (!isObject(value)) throw new ReceiptError(`${where}: must be an object`);
  const prefix: string = where === "receipt" ? "" : `${where}.`;
  for (const name of required) {
    if (!Object.hasOwn(value, name)) throw new ReceiptError(`${prefix}${name}: is missing`);
  }
  for (const name of Object.keys(value)) {
    if (!required.includes(name) && !optional.includes(name)) {
      throw new ReceiptError(`${prefix}${name}: is not a known field`);
    }
  }
  return value;
}

function parseMatch(value: unknown, where: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new ReceiptError(`${where}: is not in the expected form`);
  }
  return value;
}

function parseFilled(value: unknown, where: string): string {
  if (typeof value !== "string" || value === "") {
    throw new ReceiptError(`${where}: must be a text that is not empty`);
  }
  return value;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}
