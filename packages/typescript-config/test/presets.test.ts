import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type CompileResult, type CompilerName, createProject, type Preset, type Project, removeProjects, type SourceFiles } from "./project.ts";

const COMPILERS: readonly CompilerName[] = ["typescript", "typescript-6", "typescript-7"];

/** Code a preset must refuse, and the flag that makes it do so. */
type RefusedSample = {
  readonly flag: string;
  readonly code: string;
  readonly files: SourceFiles;
};

const REFUSED: readonly RefusedSample[] = [
  { flag: "strict", code: "TS2322", files: { "a.ts": "export const label: string = null;" } },
  {
    flag: "noUncheckedIndexedAccess",
    code: "TS2322",
    files: { "a.ts": "const names: readonly string[] = [];\nexport const first: string = names[0];" },
  },
  {
    flag: "exactOptionalPropertyTypes",
    code: "TS2375",
    files: { "a.ts": "type Entry = { readonly note?: string };\nexport const entry: Entry = { note: undefined };" },
  },
  {
    flag: "noImplicitOverride",
    code: "TS4114",
    files: { "a.ts": "class Shape { area(): number { return 0; } }\nexport class Square extends Shape { area(): number { return 1; } }" },
  },
  {
    flag: "noFallthroughCasesInSwitch",
    code: "TS7029",
    files: { "a.ts": 'export function size(name: string): number {\n  let total = 0;\n  switch (name) {\n    case "a":\n      total = 1;\n    default:\n      total = 2;\n  }\n  return total;\n}' },
  },
  {
    flag: "noImplicitReturns",
    code: "TS7030",
    files: { "a.ts": "export function find(value: number): number | undefined {\n  if (value > 1) return value;\n}" },
  },
  {
    flag: "noPropertyAccessFromIndexSignature",
    code: "TS4111",
    files: { "a.ts": "const words: Record<string, number> = {};\nexport const count: number | undefined = words.apple;" },
  },
  {
    flag: "verbatimModuleSyntax",
    code: "TS1484",
    files: { "a.ts": 'import { Entry } from "./b.ts";\nexport const entry: Entry = { name: "a" };', "b.ts": "export type Entry = { readonly name: string };" },
  },
];

const PASSING: Readonly<Record<Exclude<Preset, "base" | "library">, SourceFiles>> = {
  node: {
    "main.ts": 'import { readFileSync } from "node:fs";\nimport { greet, type Greeting } from "./greet.ts";\nimport manifest from "./package.json" with { type: "json" };\nconst greeting: Greeting = greet(manifest.type);\nconsole.log(greeting.text, readFileSync(import.meta.filename, "utf8").length > 0);',
    "greet.ts": "export type Greeting = { readonly text: string };\nexport function greet(name: string): Greeting {\n  return { text: `hello ${name}` };\n}",
  },
  browser: {
    "main.ts": 'import { title } from "./title";\nconst heading: HTMLElement | null = document.querySelector("h1");\nif (heading !== null) heading.textContent = title;\nfor (const link of document.querySelectorAll("a")) link.rel = "noopener";',
    "title.ts": 'export const title: string = "Home";',
    "card.tsx": 'import type { ReactElement } from "react";\nexport function Card({ name }: { readonly name: string }): ReactElement {\n  return <p>{name}</p>;\n}',
    // Two files with no import or export are still modules, so the same name in both is not a clash.
    "first.ts": 'const label: string = "first";\nconsole.log(label);',
    "second.ts": 'const label: string = "second";\nconsole.log(label);',
  },
  worker: {
    "worker.ts": 'import { reply } from "./reply";\ntype Env = { readonly STORE: KVNamespace };\nexport default {\n  async fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {\n    context.waitUntil(env.STORE.put("last", request.url));\n    return reply((await env.STORE.get("last")) ?? "none");\n  },\n} satisfies ExportedHandler<Env>;',
    "reply.ts": "export function reply(text: string): Response {\n  return new Response(text);\n}",
  },
};

/** Globals of another runtime. Reaching for one is a bug the compiler can only see when its types are left out. */
const WRONG_RUNTIME: readonly (readonly [Preset, string, string])[] = [
  ["node", "document.title;", "TS2584"],
  ["browser", "process.exit(1);", "TS2591"],
  ["browser", 'require("node:fs");', "TS2591"],
  ["worker", "document.title;", "TS2584"],
  ["worker", 'require("node:fs");', "TS2591"],
];

afterAll(removeProjects);

describe.each(COMPILERS)("with %s", (compiler: CompilerName): void => {
  it.each(REFUSED)("base refuses what $flag is for, and only because of it", async ({ flag, code, files }: RefusedSample): Promise<void> => {
    const moduleOptions: Readonly<Record<string, unknown>> = {
      target: "ES2024",
      module: "ESNext",
      moduleResolution: "Bundler",
      types: [],
      noEmit: true,
      allowImportingTsExtensions: true,
    };
    const refused: CompileResult = await createProject("base", files, moduleOptions).compile(compiler);
    expect(refused.codes, refused.output).toEqual([code]);
    expect(refused.status).not.toBe(0);
    // Without `strict` the two flags that need strictNullChecks are not allowed either.
    const without: Readonly<Record<string, unknown>> =
      flag === "strict" ? { strict: false, exactOptionalPropertyTypes: false } : { [flag]: false };
    const allowed: CompileResult = await createProject("base", files, { ...moduleOptions, ...without }).compile(compiler);
    expect(allowed.output).toBe("");
    expect(allowed.status).toBe(0);
  });

  it.each(["node", "library", "browser", "worker"] as const)("%s carries every base rule", async (preset: Preset): Promise<void> => {
    const sources: SourceFiles = Object.fromEntries(
      REFUSED.flatMap(({ flag, files }: RefusedSample): readonly (readonly [string, string])[] =>
        Object.entries(files).map(([path, text]: [string, string]): readonly [string, string] => [`src/${flag}/${path}`, text]),
      ),
    );
    const refused: CompileResult = await createProject(preset, sources).compile(compiler);
    const found: readonly string[] = [...refused.output.matchAll(/^src\/(\w+)\/a\.ts\(.*error (TS\d+)/gm)].map(
      (match: RegExpExecArray): string => `${match[1]} ${match[2]}`,
    );
    expect(found.toSorted(), refused.output).toEqual(REFUSED.map(({ flag, code }: RefusedSample): string => `${flag} ${code}`).toSorted());
  });

  it.each(["node", "browser", "worker"] as const)("%s accepts a real project and writes nothing", async (preset: "node" | "browser" | "worker"): Promise<void> => {
    const project: Project = createProject(preset, PASSING[preset]);
    const before: readonly string[] = readdirSync(project.folder);
    const result: CompileResult = await project.compile(compiler);
    expect(result.output).toBe("");
    expect(result.status).toBe(0);
    expect(readdirSync(project.folder)).toEqual(before);
  });

  it.each(WRONG_RUNTIME)("%s refuses %s", async (preset: Preset, source: string, code: string): Promise<void> => {
    const result: CompileResult = await createProject(preset, { "main.ts": `${source}\nexport {};` }).compile(compiler);
    expect(result.codes, result.output).toEqual([code]);
  });

  it.each(["node", "browser", "worker"] as const)("%s refuses syntax that type stripping cannot erase", async (preset: Preset): Promise<void> => {
    const result: CompileResult = await createProject(preset, { "main.ts": 'export enum Mode {\n  Fast = "fast",\n}' }).compile(compiler);
    expect(result.codes, result.output).toEqual(["TS1294"]);
  });

  it("node refuses a relative import with no extension, which Node cannot load", async (): Promise<void> => {
    const result: CompileResult = await createProject("node", {
      "main.ts": 'import { value } from "./value";\nconsole.log(value);',
      "value.ts": "export const value: number = 1;",
    }).compile(compiler);
    expect(result.codes, result.output).toEqual(["TS2835"]);
  });

  it("library writes dist beside the project's own tsconfig, and Node can run it", async (): Promise<void> => {
    const project: Project = createProject("library", {
      "src/index.ts": 'export { double } from "./double.ts";\nexport type { Doubled } from "./double.ts";',
      "src/double.ts": "export type Doubled = { readonly value: number };\nexport function double(value: number): Doubled {\n  return { value: value * 2 };\n}",
      "test/index.test.ts": "export const broken: string = 1;",
    });
    const result: CompileResult = await project.compile(compiler);
    expect(result.output).toBe("");
    expect(readdirSync(join(project.folder, "dist")).toSorted()).toEqual(["double.d.ts", "double.js", "index.d.ts", "index.js"]);
    expect(existsSync(join(project.folder, "node_modules/@uppercut-labs/typescript-config/dist"))).toBe(false);
    expect(readFileSync(join(project.folder, "dist/index.js"), "utf8")).toContain('from "./double.js"');
    const run: SpawnSyncReturns<string> = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", 'const { double } = await import("./dist/index.js"); console.log(double(4).value);'],
      { cwd: project.folder, encoding: "utf8" },
    );
    expect(run.stdout.trim(), run.stderr).toBe("8");
  });
});

it("node code runs as written, with no build step", (): void => {
  const project: Project = createProject("node", PASSING.node);
  const run: SpawnSyncReturns<string> = spawnSync(process.execPath, ["main.ts"], { cwd: project.folder, encoding: "utf8" });
  expect(run.stdout.trim(), run.stderr).toBe("hello module true");
});
