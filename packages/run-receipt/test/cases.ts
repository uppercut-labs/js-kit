// Reading the shared cases and setting up what they describe.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Json = Record<string, unknown>;

export type SharedCase = {
  readonly name: string;
  readonly [field: string]: unknown;
};

export type CaseFile = {
  readonly cases: readonly SharedCase[];
  readonly [field: string]: unknown;
};

export function readCases(name: string): CaseFile {
  const file: unknown = JSON.parse(readFileSync(new URL(`../cases/${name}.json`, import.meta.url), "utf8"));
  if (!isCaseFile(file)) throw new Error(`cases/${name}.json has no cases`);
  return file;
}

function isCaseFile(value: unknown): value is CaseFile {
  return (
    typeof value === "object" &&
    value !== null &&
    "cases" in value &&
    Array.isArray(value.cases) &&
    value.cases.length > 0
  );
}

/** shape.json's base with each dotted field replaced. */
export function receiptWith(changes: unknown): Json {
  let receipt: Json = structuredClone(readCases("shape")["base"]) as Json;
  for (const [dotted, value] of Object.entries((changes ?? {}) as Json)) {
    const names: readonly string[] = dotted.split(".");
    let holder: Json = receipt;
    for (const name of names.slice(0, -1)) holder = holder[name] as Json;
    holder[names.at(-1) ?? ""] = value;
  }
  return receipt;
}

export function git(folder: string, ...words: readonly string[]): string {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]: [string, string | undefined]): boolean => !name.startsWith("GIT_")),
  );
  const identity: readonly string[] = [
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.com",
    "-c",
    "commit.gpgsign=false",
  ];
  return execFileSync("git", [...identity, ...words], { cwd: folder, env, encoding: "utf8", stdio: "pipe" });
}

export function writeAll(folder: string, files: unknown): void {
  for (const [name, text] of Object.entries((files ?? {}) as Record<string, string>)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), text);
  }
}

type Step = {
  readonly write?: string;
  readonly text?: string;
  readonly remove?: string;
  readonly link?: string;
  readonly to?: string;
  readonly config?: readonly [string, string];
  readonly stage?: true;
  readonly commit?: true;
  readonly removeRepository?: true;
};

export function buildRepository(folder: string, steps: unknown): void {
  mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  for (const step of steps as readonly Step[]) {
    if (step.write !== undefined) writeAll(folder, { [step.write]: step.text ?? "" });
    else if (step.remove !== undefined) rmSync(join(folder, step.remove));
    else if (step.link !== undefined) symlinkSync(step.to ?? "", join(folder, step.link));
    else if (step.config !== undefined) git(folder, "config", ...step.config);
    else if (step.removeRepository) rmSync(join(folder, ".git"), { recursive: true });
    else {
      git(folder, "add", "-A");
      if (step.commit) git(folder, "commit", "-q", "-m", "state");
    }
  }
}
