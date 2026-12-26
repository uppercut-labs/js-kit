// Writing a receipt around a run: startRun before it, finish after it.
import { type ChildProcess, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  comparePaths,
  errorText,
  type FileRecord,
  hashFile,
  type InputRecord,
  type JsonValue,
  parseJson,
  parseReceipt,
  type Receipt,
  ReceiptError,
} from "./receipt.js";
import { readSource } from "./source.js";

export type StartOptions = {
  /** Where the receipt goes. An earlier one there is removed, so a run that stops leaves none that looks like its own. */
  readonly file: string;
  /** What the run is, such as render or unit-tests. */
  readonly run: string;
  /** The project. */
  readonly root: string;
  /** Judge only these parts of the project clean or dirty. Everything unless given. */
  readonly paths?: readonly string[];
  readonly command?: readonly string[];
  /** Each tool's version, or the command that prints it. */
  readonly tools?: Readonly<Record<string, string | readonly string[]>>;
  /** Files and folders the run reads. */
  readonly inputs?: readonly string[];
};

export type FinishOptions = {
  readonly passed: boolean;
  /** Files and folders the run wrote. They must be in the receipt's own folder, so the two move together. */
  readonly outputs?: readonly string[];
  /** Any JSON value. Home folders and the project's path are taken out of it. */
  readonly details?: unknown;
};

export type StartedRun = {
  /** Hashes the outputs and writes the receipt in one step, so a half-written one is never seen. Call it once. */
  readonly finish: (options: FinishOptions) => Promise<Receipt>;
};

/** A folder and what is written in its place. */
export type Place = readonly [folder: string, standIn: string];

const IS_WINDOWS: boolean = process.platform === "win32";
const SYSTEMS: ReadonlyMap<string, string> = new Map([
  ["darwin", "macos"],
  ["win32", "windows"],
]);

/** Records the code, tools and inputs before a run changes anything. */
export async function startRun(options: StartOptions): Promise<StartedRun> {
  await rm(options.file, { force: true });
  const root: string = await realpath(options.root);
  const places: readonly Place[] = await findPlaces([resolve(options.root), root]);
  let tools: [string, string][] = [["node", process.versions.node]];
  for (const [name, version] of Object.entries(options.tools ?? {})) {
    tools.push([name, typeof version === "string" ? version : await askVersion(name, version)]);
  }
  const draft: Receipt = {
    schema: "run-receipt/1",
    run: options.run,
    startedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    seconds: 0,
    command: options.command?.map((word: string): string => scrub(word, places)) ?? null,
    source: await readSource(root, options.paths),
    system: { os: SYSTEMS.get(process.platform) ?? process.platform, arch: process.arch },
    tools: Object.fromEntries(
      tools.map(([name, version]: [string, string]): [string, string] => [name, scrub(version, places)]),
    ),
    inputs: await recordInputs(options.inputs ?? [], root),
    outputs: [],
    result: { passed: false },
  };
  // Now, and not after a long run.
  parseReceipt(draft);
  const started: number = performance.now();

  async function finish(end: FinishOptions): Promise<Receipt> {
    const outputs: readonly FileRecord[] = await recordOutputs(end.outputs ?? [], options.file);
    const details: JsonValue | undefined =
      end.details === undefined ? undefined : scrubAll(parseJson(end.details, "result.details"), places);
    // The reader's own rules, so nothing is written that it would refuse.
    const receipt: Receipt = parseReceipt({
      ...draft,
      seconds: Math.round(performance.now() - started) / 1000,
      outputs,
      result: details === undefined ? { passed: end.passed } : { passed: end.passed, details },
    });
    await writeWhole(options.file, `${JSON.stringify(receipt, null, 2)}\n`);
    return receipt;
  }

  return { finish };
}

/** Replaces each folder with its stand-in where it is a whole path or the start of one. */
export function scrub(text: string, places: readonly Place[]): string {
  let written: string = text;
  for (const [folder, standIn] of places) {
    const literal: string = folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Windows takes a path with either slash and in any case.
    const anySlash: string = IS_WINDOWS ? literal.replace(/\\\\|\//g, "[\\\\/]+") : literal;
    written = written.replace(new RegExp(`${anySlash}(?![\\p{L}\\p{N}_.-])`, IS_WINDOWS ? "giu" : "gu"), (): string => standIn);
  }
  return written;
}

function scrubAll(value: JsonValue, places: readonly Place[]): JsonValue {
  if (typeof value === "string") return scrub(value, places);
  if (value === null || typeof value !== "object") return value;
  if (isList(value)) return value.map((item: JsonValue): JsonValue => scrubAll(item, places));
  return Object.fromEntries(
    Object.entries(value).map(([name, item]: [string, JsonValue]): [string, JsonValue] => [
      name,
      scrubAll(item, places),
    ]),
  );
}

// Array.isArray does not narrow a readonly array.
function isList(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

/** The project before the home folder, because it is usually inside it. Both as they are called and as they resolve. */
async function findPlaces(roots: readonly string[]): Promise<readonly Place[]> {
  const home: string = homedir();
  const realHome: string = existsSync(home) ? await realpath(home) : home;
  const folders: ReadonlyMap<string, string> = new Map([
    [home, "~"],
    [realHome, "~"],
    ...roots.map((root: string): Place => [root, "."]),
  ]);
  return [...folders]
    .filter(([folder]: Place): boolean => folder.length > 1)
    .sort(([, left]: Place, [, right]: Place): number => Number(right === ".") - Number(left === "."));
}

async function recordInputs(paths: readonly string[], root: string): Promise<readonly InputRecord[]> {
  let records: Map<string, InputRecord> = new Map();
  for (const file of await listFiles(paths)) {
    const real: string = await realpath(file);
    const inside: string | undefined = pathInside(root, real);
    const name: string = inside ?? basename(real);
    if (records.has(name)) throw new ReceiptError(`two inputs would both be called ${name}`);
    const record: FileRecord = await hashFile(real, name);
    records.set(name, inside === undefined ? { ...record, outside: true } : record);
  }
  return [...records.values()].sort(compareRecords);
}

async function recordOutputs(paths: readonly string[], receipt: string): Promise<readonly FileRecord[]> {
  const files: readonly string[] = await listFiles(paths);
  if (files.length === 0) return [];
  const folder: string = await realpath(dirname(resolve(receipt)));
  let records: Map<string, FileRecord> = new Map();
  for (const file of files) {
    const real: string = await realpath(file);
    const name: string | undefined = pathInside(folder, real);
    if (name === undefined) throw new ReceiptError(`output ${file} is not in the receipt's folder ${folder}`);
    if (name !== basename(receipt)) records.set(name, await hashFile(real, name));
  }
  return [...records.values()].sort(compareRecords);
}

function compareRecords(left: FileRecord, right: FileRecord): number {
  return comparePaths(left.path, right.path);
}

/** The path of file from folder with forward slashes, or undefined when it is not in it. */
export function pathInside(folder: string, file: string): string | undefined {
  const path: string = relative(folder, file);
  if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return undefined;
  return path.split(sep).join("/");
}

/** Every file at or under the given paths. A path that is not there throws a ReceiptError. */
export async function listFiles(paths: readonly string[]): Promise<readonly string[]> {
  let files: string[] = [];
  for (const path of paths) {
    if (!existsSync(path)) throw new ReceiptError(`${path} is not there`);
    if (!(await stat(path)).isDirectory()) {
      files.push(path);
      continue;
    }
    for (const name of await readdir(path, { recursive: true })) {
      const file: string = join(path, name);
      if (existsSync(file) && (await stat(file)).isFile()) files.push(file);
    }
  }
  return files;
}

function askVersion(name: string, command: readonly string[]): Promise<string> {
  const [program, ...words]: readonly string[] = command;
  if (program === undefined) throw new ReceiptError(`tool ${name}: the command is empty`);
  return new Promise((done: (version: string) => void, fail: (reason: ReceiptError) => void): void => {
    let child: ChildProcess = execFile(program, words, (error: Error | null, stdout: string, stderr: string): void => {
      const line: string | undefined = `${stdout}\n${stderr}`
        .split(/\r?\n/)
        .map((text: string): string => text.trim())
        .find((text: string): boolean => text !== "");
      if (error !== null || line === undefined) {
        const reason: string = error === null ? "it printed nothing" : errorText(error);
        fail(new ReceiptError(`tool ${name}: ${command.join(" ")} gave no version: ${reason}`, { cause: error }));
        return;
      }
      done(line);
    });
    child.stdin?.end();
  });
}

async function writeWhole(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const draft: string = join(dirname(file), `.${basename(file)}.${randomUUID()}`);
  try {
    await writeFile(draft, text);
    await rename(draft, file);
  } catch (error) {
    await rm(draft, { force: true });
    throw error;
  }
}
