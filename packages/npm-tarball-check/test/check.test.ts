import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { checkPackage, type CheckReport, type Finding, type PackedPackage, packPackage } from "../src/index.ts";
import { type CommandResult, createFolder, createPackage, type Files, type Manifest, npmPath, removeFolders, runCheck } from "./fixture.ts";

afterAll(removeFolders);

const COMMAND: string = '#!/usr/bin/env node\nconsole.log(process.argv[2] === "--version" ? "sample 1.2.3" : "Usage: sample");\n';

/** Every shape of export, a command, and a prepack script that prints JSON of its own. */
const FULL_MANIFEST: Manifest = {
  exports: {
    ".": {
      source: "./src/index.ts",
      import: { types: "./dist/index.d.ts", default: "./dist/index.js" },
      require: { types: "./dist/index.d.cts", default: "./dist/index.cjs" },
    },
    "./features/*": { types: "./dist/features/*.d.ts", default: "./dist/features/*.js" },
    "./features/hidden": null,
    "./styles.css": "./dist/styles.css",
    "./types": { types: "./dist/only-types.d.ts" },
    "./package.json": "./package.json",
  },
  bin: { sample: "bin/sample.js" },
  scripts: { prepack: "node -e \"console.log('[{\\\"files\\\":[]}]')\"" },
};
const FULL_FILES: Files = {
  "dist/index.cjs": 'exports.answer = "yes";\n',
  "dist/index.d.cts": "export declare const answer: string;\n",
  "dist/features/one.js": "export const one = 1; setInterval(() => {}, 1000);\n",
  "dist/features/one.d.ts": "export declare const one: number;\n",
  "dist/features/hidden.js": "export {};\n",
  "dist/features/hidden.d.ts": "export {};\n",
  "dist/styles.css": "body { color: red }\n",
  "dist/only-types.d.ts": "export type Shape = { readonly name: string };\n",
  "bin/sample.js": COMMAND,
};

describe.each(["10", "11", "12"])("with npm %s", (major: string): void => {
  const env: Readonly<Record<string, string>> = { npm_execpath: npmPath(major) };

  it("checks every export and command of a correct package, and keeps its tarball", async (): Promise<void> => {
    const folder: string = createPackage(FULL_MANIFEST, FULL_FILES);
    const run: CommandResult = await runCheck([".", "--out", "packed", "--bin", "sample --version", "--bin", "sample --help"], folder, env);
    expect(run.stderr).toBe("");
    const tarball: string = join(folder, "packed/fixture-sample-1.2.3.tgz");
    const digest: string = createHash("sha256").update(readFileSync(tarball)).digest("hex");
    expect(run.stdout).toBe(
      [
        `@fixture/sample 1.2.3, 12 files, sha256 ${digest}`,
        tarball,
        "ok    import @fixture/sample, also with require",
        "ok    import @fixture/sample/features/one",
        "ok    read @fixture/sample/styles.css",
        "ok    read @fixture/sample/package.json",
        "ok    type-check 3 exports",
        "ok    run sample --version",
        "ok    run sample --help",
        "",
      ].join("\n"),
    );
    expect(run.code).toBe(0);
    expect(readdirSync(join(folder, "packed"))).toEqual(["fixture-sample-1.2.3.tgz"]);
  });

  it("is not changed by the settings an outer npm publish --dry-run or workspace run hands down", async (): Promise<void> => {
    const folder: string = createPackage();
    const outer: Readonly<Record<string, string>> = {
      npm_config_dry_run: "true",
      npm_config_workspace: "elsewhere",
      npm_config_ignore_scripts: "true",
      npm_config_json: "true",
      npm_config_omit: "dev",
      NODE_ENV: "production",
      NODE_PATH: "/nowhere",
    };
    const run: CommandResult = await runCheck([], folder, { ...env, ...outer });
    expect([run.code, run.stderr]).toEqual([0, ""]);
  });

  it("does not run install scripts, so a package that needs one fails and is told about npm 12", async (): Promise<void> => {
    const folder: string = createPackage(
      { scripts: { postinstall: "node dist/generate.js" } },
      {
        "dist/index.js": 'export { answer } from "./generated.js";\n',
        "dist/generate.js": 'import { writeFileSync } from "node:fs"; writeFileSync(new URL("generated.js", import.meta.url), "export const answer = 1;");',
      },
    );
    const run: CommandResult = await runCheck([], folder, env);
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/^FAIL {2}@fixture\/sample it exited 1:\nError \[ERR_MODULE_NOT_FOUND\].*generated\.js/);
    expect(run.stdout).toContain("note  npm 12 does not run its postinstall script unless the user allows it, and neither did this check");
  });
});

type BrokenPackage = {
  readonly name: string;
  readonly manifest?: Manifest;
  readonly files?: Files;
  readonly expected: readonly (readonly [Finding["check"], string, RegExp])[];
};

const BROKEN: readonly BrokenPackage[] = [
  {
    name: "an import of a package it does not declare",
    files: { "dist/index.js": 'import "not-declared"; export const answer = 1;' },
    expected: [["import", "@fixture/sample", /^it exited 1:\nError \[ERR_MODULE_NOT_FOUND\]: Cannot find package 'not-declared'/]],
  },
  {
    name: "a file that differs in capitals from the one exported",
    manifest: { exports: { ".": "./dist/Index.js" } },
    expected: [["manifest", "exports .", /^leads to dist\/Index\.js, which the tarball does not hold$/]],
  },
  {
    name: "a missing types file for one part of a pattern",
    manifest: { exports: { "./*": { types: "./dist/*.d.ts", default: "./dist/*.js" } } },
    files: { "dist/other.js": "export {};" },
    expected: [["manifest", "exports ./other", /^leads to dist\/other\.d\.ts/]],
  },
  {
    name: "a pattern that matches nothing",
    manifest: { exports: { "./icons/*": "./icons/*.svg" } },
    expected: [["manifest", "exports ./icons/*", /^leads to icons\/\*\.svg/]],
  },
  {
    name: "declarations that import a file nobody packed",
    files: { "dist/index.d.ts": 'export type { Shape } from "../src/shape.js";\nexport declare const answer: string;' },
    expected: [["types", "dist/index.d.ts:1", /^TS2307: Cannot find module '\.\.\/src\/shape\.js'/]],
  },
  {
    name: "an export without types",
    manifest: { exports: { ".": "./dist/plain.js" } },
    files: { "dist/plain.js": "export const plain = 1;" },
    expected: [["types", "@fixture/sample", /^TS7016: .* or pass --no-types\.$/]],
  },
  {
    name: "declarations that need Node's types",
    files: { "dist/index.d.ts": "export declare const answer: Buffer;" },
    expected: [["types", "dist/index.d.ts:1", /Buffer.*pass --with @types\/node/]],
  },
  {
    name: "a CommonJS half that does not load",
    manifest: { exports: { ".": { types: "./dist/index.d.ts", require: "./dist/index.cjs", default: "./dist/index.js" } } },
    files: { "dist/index.cjs": 'require("./gone.cjs");' },
    expected: [["import", "@fixture/sample", /Cannot find module '\.\/gone\.cjs'/]],
  },
  {
    name: "a main that is not there",
    manifest: { exports: undefined, main: "lib/index" },
    expected: [["manifest", "exports .", /^leads to lib\/index, which/]],
  },
  {
    name: "a command without a #! line",
    manifest: { bin: { sample: "bin/sample.js" } },
    files: { "bin/sample.js": 'import "node:fs"; console.log("hi");' },
    expected: [["command", "sample --help", /^it exited \d+/]],
  },
  {
    name: "a command that prints nothing",
    manifest: { bin: "bin/quiet.js" },
    files: { "bin/quiet.js": "#!/usr/bin/env node\n" },
    expected: [["command", "sample --help", /^it exited 0 and printed nothing$/]],
  },
  {
    name: "a command that is not packed",
    manifest: { bin: { sample: "scripts/cli.js" } },
    expected: [["manifest", "bin sample", /^leads to scripts\/cli\.js/]],
  },
  {
    name: "dependencies that resolve only at home, or not under npm 12",
    manifest: {
      dependencies: { a: "workspace:*", b: "file:../b", c: "github:x/y", d: "https://example.org/d.tgz", e: "x/y#main", f: "~1.0.0", g: "npm:other@1" },
    },
    expected: [
      ["manifest", "dependencies a", /^is workspace:\*, which only resolves in this repository$/],
      ["manifest", "dependencies b", /only resolves in this repository/],
      ["manifest", "dependencies c", /^is github:x\/y\. npm 12 does not fetch/],
      ["manifest", "dependencies d", /npm 12 does not fetch/],
      ["manifest", "dependencies e", /npm 12 does not fetch/],
    ],
  },
  {
    name: "secrets and litter",
    files: { "dist/.env": "TOKEN=", "dist/deep/server.pem": "", "dist/old-1.0.0.tgz": "" },
    expected: [
      ["files", "dist/.env", /^must not be in the tarball$/],
      ["files", "dist/deep/server.pem", /^must not/],
      ["files", "dist/old-1.0.0.tgz", /^must not/],
    ],
  },
];

describe("a package with something wrong", (): void => {
  it.each(BROKEN)("reports $name", async ({ manifest, files, expected }: BrokenPackage): Promise<void> => {
    const report: CheckReport = await checkPackage({ folder: createPackage(manifest, files) });
    expect(report.findings.map(({ check, subject }: Finding): readonly string[] => [check, subject])).toEqual(
      expected.map(([check, subject]: BrokenPackage["expected"][number]): readonly string[] => [check, subject]),
    );
    expected.forEach(([, , message]: BrokenPackage["expected"][number], index: number): void => {
      expect(report.findings[index]?.message).toMatch(message);
      expect(report.findings[index]?.message).not.toContain("npm-tarball-check-");
    });
  });

  it("compares --version with the package's version", async (): Promise<void> => {
    const folder: string = createPackage({ version: "1.2.4", bin: { sample: "bin/sample.js" } }, { "bin/sample.js": COMMAND });
    const report: CheckReport = await checkPackage({ folder, commands: [{ name: "sample", args: ["--version"] }] });
    expect(report.findings).toEqual([{ check: "command", subject: "sample --version", message: 'it printed "sample 1.2.3", not 1.2.4' }]);
  });

  it("holds the file list to what is allowed and required", async (): Promise<void> => {
    const folder: string = createPackage({}, { "dist/index.js.map": "{}", "dist/notes/draft.txt": "" });
    const report: CheckReport = await checkPackage({
      folder,
      files: { allow: ["dist/*.js", "dist/**/*.d.ts", "dist/notes/"], require: ["LICENSE", "dist/*.js"], forbid: ["**/draft.*"] },
    });
    expect(report.findings).toEqual([
      { check: "files", subject: "LICENSE", message: "is required, and the tarball does not hold it" },
      { check: "files", subject: "dist/notes/draft.txt", message: "must not be in the tarball" },
      { check: "files", subject: "dist/index.js.map", message: "is not on the allowed list" },
    ]);
  });

  it("asks for what a public package needs only when it is to be public", async (): Promise<void> => {
    const folder: string = createPackage({ private: true, license: "SEE LICENSE IN TERMS.md" });
    expect((await checkPackage({ folder })).findings).toEqual([]);
    const subjects: readonly string[] = (await checkPackage({ folder, isPublic: true })).findings.map(({ subject }: Finding): string => subject);
    expect(subjects).toEqual(["private", "publishConfig.access", "repository", "license"]);
    const ready: string = createPackage({ private: false, license: "MIT", repository: "x/y", publishConfig: { access: "public" } }, { LICENSE: "MIT" });
    expect((await checkPackage({ folder: ready, isPublic: true })).findings).toEqual([]);
  });
});

describe("options", (): void => {
  const helperFiles: Files = { "package.json": JSON.stringify({ name: "helper", version: "2.0.0", scripts: { prepack: "exit 1" } }), "index.js": "module.exports = 2;" };

  it("installs with no registry when every dependency is handed over", async (): Promise<void> => {
    const manifest: Manifest = { dependencies: { helper: "^2.0.0" } };
    const folder: string = createPackage(manifest, { "dist/index.js": 'import helper from "helper"; export const answer = helper;' });
    const helper: string = createFolder(helperFiles);
    expect((await checkPackage({ folder, isOffline: true, with: [helper] })).findings).toEqual([]);
    await expect(checkPackage({ folder, isOffline: true })).rejects.toThrow(/npm install .*ENOTCACHED/s);
  });

  it("names the optional peer that an export needs", async (): Promise<void> => {
    const manifest: Manifest = { peerDependencies: { helper: "2" }, peerDependenciesMeta: { helper: { optional: true } } };
    const folder: string = createPackage(manifest, { "dist/index.js": 'import "helper"; export const answer = 1;' });
    expect((await checkPackage({ folder })).findings[0]?.message).toContain("helper is an optional peer dependency: pass --with helper");
    expect((await checkPackage({ folder, with: [createFolder(helperFiles)] })).findings).toEqual([]);
  });

  it("skips what it is told to, and refuses a name the package does not have", async (): Promise<void> => {
    const manifest: Manifest = { bin: { sample: "bin/sample.js" } };
    const folder: string = createPackage(manifest, { "dist/index.js": "window.title;", "bin/sample.js": "#!/usr/bin/env node\nprocess.exit(3);" });
    const report: CheckReport = await checkPackage({ folder, skipImports: ["."], skipCommands: ["sample"] });
    expect(report.checked).toEqual(["type-check 1 exports"]);
    expect(report.findings).toEqual([]);
    await expect(checkPackage({ folder, skipImports: ["./gone"] })).rejects.toThrow("no export ./gone. It has: .");
    await expect(checkPackage({ folder, skipCommands: ["gone"] })).rejects.toThrow("no command gone. It has: sample");
  });

  it("runs a script of the package's own where the package is installed, with an empty home folder", async (): Promise<void> => {
    const folder: string = createPackage(
      {},
      {
        "good.mjs": 'import { answer } from "@fixture/sample"; import { readdirSync } from "node:fs"; import { homedir } from "node:os"; if (answer !== "yes" || readdirSync(homedir()).length > 0) process.exit(1);',
        "bad.mjs": 'throw new Error("not good");',
      },
    );
    expect((await checkPackage({ folder, script: join(folder, "good.mjs") })).checked.at(-1)).toBe("run good.mjs");
    expect((await checkPackage({ folder, script: join(folder, "bad.mjs") })).findings).toEqual([
      { check: "script", subject: "bad.mjs", message: "it exited 1:\nError: not good" },
    ]);
  });
});

describe("when the check itself cannot run", (): void => {
  it("exits 2 and says why", async (): Promise<void> => {
    const folder: string = createPackage();
    const { file }: PackedPackage = await packPackage(folder, folder);
    const cut: string = join(folder, "cut.tgz");
    writeFileSync(cut, readFileSync(file).subarray(0, -20));
    const text: string = join(folder, "text.tgz");
    writeFileSync(text, "not a tarball");
    const noTypescript: string = createFolder({ "package.json": JSON.stringify({ name: "plain", version: "1.0.0" }), "index.js": "" });
    const cases: readonly (readonly [readonly string[], string, string])[] = [
      [["--tarball", cut], folder, "unexpected end of file"],
      [["--tarball", text], folder, "incorrect header check"],
      [["--tarball", "gone.tgz"], folder, "ENOENT"],
      [["--tarball", file, "."], folder, "--tarball takes a packed package"],
      [[], createFolder({}), "has no package.json"],
      [["a", "b"], folder, "One folder at a time"],
      [["--script", "gone.mjs"], folder, "gone.mjs does not exist"],
      [["--colour"], folder, "Unknown option"],
      [[], createPackage({ exports: {}, bin: {} }), "no exports and no commands, so there is nothing to check"],
      [[], createPackage({ scripts: { prepack: 'node -e "process.exit(4)"' } }), "npm pack --pack-destination"],
      [[], noTypescript, "typescript is not installed here"],
    ];
    for (const [args, cwd, message] of cases) {
      // A machine's NODE_PATH could lend the TypeScript that one case is about not having.
      const run: CommandResult = await runCheck(args, cwd, { NODE_PATH: "" });
      expect(run.stderr).toContain(message);
      expect(run.code, message).toBe(2);
    }
  });

  it("refuses a temporary folder under somebody else's node_modules", async (): Promise<void> => {
    const folder: string = createPackage();
    const run: CommandResult = await runCheck([], folder, { TMPDIR: folder, TEMP: folder, TMP: folder });
    expect(run.stderr).toContain("has a node_modules folder, so a project in");
    expect(run.code).toBe(2);
  });

  it("prints the whole report as JSON, and exits 1 when something is wrong", async (): Promise<void> => {
    const folder: string = createPackage({ exports: "./gone.js" });
    const run: CommandResult = await runCheck(["--json"], folder);
    const report: unknown = JSON.parse(run.stdout);
    expect(report).toMatchObject({
      name: "@fixture/sample",
      checked: [],
      notes: ["not installed, because of the manifest"],
      findings: [{ check: "manifest", subject: "exports ." }],
    });
    expect(run.code).toBe(1);
  });

  it("knows its own version", async (): Promise<void> => {
    expect((await runCheck(["--version"], createFolder({}))).stdout).toBe("1.0.0\n");
  });
});
