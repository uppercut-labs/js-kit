import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  cratePackages,
  type InstalledPackage,
  installedPackages,
  MissingLicenceError,
  type NoticeEntry,
  type NoticesDocument,
  noticesDifference,
  renderNotices,
  type WrittenEntry,
} from "../src/index.ts";
import { webAddress } from "../src/package-folder.ts";
import { createFolder, type Files, installedPackage, removeFolders, runCommand, writeFiles } from "./project.ts";

afterAll(removeFolders);

function names(packages: readonly InstalledPackage[]): readonly string[] {
  return packages.map(({ name, version }: InstalledPackage): string => `${name}@${version}`);
}

function documentOf(entries: readonly NoticeEntry[], more: Partial<NoticesDocument> = {}): NoticesDocument {
  return { title: "Notices", sections: [{ heading: "Packages", entries }], ...more };
}

const FFMPEG: WrittenEntry = {
  kind: "written",
  name: "FFmpeg",
  version: "8.0",
  licence: "LGPL-2.1-or-later",
  homepage: "https://ffmpeg.org",
  texts: [{ file: "COPYING.LGPLv2.1", text: "LGPL text\r\n" }],
};

describe("installedPackages", (): void => {
  const tree: Files = {
    "package.json": JSON.stringify({ name: "app", dependencies: { top: "1" }, optionalDependencies: { "root-optional": "1", absent: "1" }, devDependencies: { tool: "1" } }),
    ...installedPackage("top", { dependencies: { middle: "1" }, optionalDependencies: { "only-here": "1", "other-system": "1" } }),
    ...installedPackage("middle", { dependencies: { top: "1", low: "2" } }),
    ...installedPackage("middle/node_modules/low", { version: "2.0.0" }),
    ...installedPackage("low", { version: "1.0.0" }),
    ...installedPackage("only-here"),
    ...installedPackage("root-optional"),
    ...installedPackage("tool"),
  };

  it("follows dependencies the way Node finds them, through a cycle, with the installed optional ones", (): void => {
    const root: string = createFolder(tree);
    expect(names(installedPackages({ root }))).toEqual(["low@2.0.0", "middle@1.0.0", "only-here@1.0.0", "root-optional@1.0.0", "top@1.0.0"]);
    expect(names(installedPackages({ root, includeOptional: false }))).toEqual(["low@2.0.0", "middle@1.0.0", "top@1.0.0"]);
    expect(names(installedPackages({ root, names: ["tool", "middle"], followDependencies: false }))).toEqual(["middle@1.0.0", "tool@1.0.0"]);
  });

  it("follows links, as pnpm lays packages out", (): void => {
    const store: string = "node_modules/.pnpm/top@1.0.0/node_modules";
    const root: string = createFolder({
      "package.json": JSON.stringify({ name: "app", dependencies: { top: "1" } }),
      [`${store}/top/package.json`]: JSON.stringify({ name: "top", version: "1.0.0", dependencies: { hidden: "1" } }),
      [`${store}/hidden/package.json`]: JSON.stringify({ name: "hidden", version: "3.0.0" }),
    });
    symlinkSync(join(root, store, "top"), join(root, "node_modules/top"), "dir");
    expect(names(installedPackages({ root }))).toEqual(["hidden@3.0.0", "top@1.0.0"]);
  });

  it("stops at a package that is needed and not installed", (): void => {
    const root: string = createFolder({ ...tree, ...installedPackage("low", { dependencies: { gone: "1" } }) });
    expect((): unknown => installedPackages({ root, names: ["low"] })).toThrow(/gone is needed by .*low and is not installed/);
  });
});

describe("licence texts", (): void => {
  function render(extra: Files, manifest: Readonly<Record<string, unknown>> = {}, more: Partial<NoticesDocument> = {}): string {
    const root: string = createFolder(installedPackage("thing", manifest, extra));
    writeFiles(root, { "package.json": "{}" });
    return renderNotices(documentOf(installedPackages({ root, names: ["thing"] }), more));
  }

  it("takes every licence and notice file, vendored code's too, and leaves source files and repeats out", (): void => {
    const text: string = render({
      LICENSE: "\uFEFFThe licence\r\nin two lines\r\n\r\n",
      "NOTICE.txt": "A notice",
      "ThirdPartyNotices.txt": "What it carries",
      "vendor/zlib/COPYING": "zlib licence",
      "vendor/copy/LICENSE": "The licence\nin two lines",
      "licenses/MIT.txt": "MIT text",
      "license.js": "code",
      "node_modules/inner/LICENSE": "not this package",
    });
    expect(text).toContain("thing 1.0.0 (LICENSE)\n==============================================================================\n\nThe licence\nin two lines\n\n====");
    for (const kept of ["A notice", "What it carries", "zlib licence", "MIT text"]) expect(text).toContain(`\n\n${kept}\n`);
    for (const left of ["\r", "\uFEFF", "vendor/copy", "license.js", "not this package"]) expect(text).not.toContain(left);
  });

  it.each<readonly [string, Files]>([
    ["an empty licence file", { LICENSE: "\n", "README.md": "MIT" }],
    ["only a vendored one", { LICENSE: "", "vendor/zlib/LICENSE": "zlib" }],
    ["only a notice", { LICENSE: "", NOTICE: "A notice" }],
  ])("refuses a package with %s", (_case: string, extra: Files): void => {
    const root: string = createFolder({ ...installedPackage("thing", {}, extra), "package.json": "{}" });
    expect((): unknown => renderNotices(documentOf(installedPackages({ root, names: ["thing"] })))).toThrow(MissingLicenceError);
  });

  it("takes a missing text from an override for that exact version, and refuses an override nothing uses", (): void => {
    const bare: Files = { LICENSE: "" };
    const text: string = render(bare, { license: undefined }, { overrides: { "thing@1.0.0": { licence: "ISC", text: "ISC by hand" } } });
    expect(text).toContain("  thing 1.0.0  ISC\n");
    expect(text).toContain("ISC by hand");
    expect((): unknown => render(bare, { version: "1.0.1" }, { overrides: { "thing@1.0.0": { text: "old" } } })).toThrow(/match no package that ships: thing@1.0.0/);
  });

  it("leaves out what a build tool bundles for itself when only its helper code ships", (): void => {
    const folder: string = createFolder({ LICENSE: "Tool licence\n\n# Licenses of bundled dependencies\n\nother", "vendor/LICENSE": "vendored" });
    const tool: InstalledPackage = { kind: "installed", name: "tool", version: "1.0.0", licence: "MIT", homepage: undefined, folder, isHelperOnly: true };
    expect(renderNotices(documentOf([tool])).split("=\n\n")[1]).toBe("Tool licence\n");
    expect(renderNotices(documentOf([{ ...tool, isHelperOnly: false }]))).toContain("vendored");
  });
});

describe("renderNotices", (): void => {
  it("lists each section and prints a shared text once", (): void => {
    const root: string = createFolder({
      "package.json": "{}",
      ...installedPackage("beta", { repository: "someone/beta" }, { LICENSE: "Shared" }),
      ...installedPackage("Alpha", { license: { type: "ISC" } }, { LICENSE: "Shared\n" }),
    });
    const text: string = renderNotices({
      title: "Third-party notices",
      intro: "This app carries the packages below.",
      sections: [
        { heading: "In the window", entries: installedPackages({ root, names: ["beta", "Alpha"] }) },
        { heading: "Programs", body: "Started as separate programs.", entries: [FFMPEG] },
        { heading: "Models", body: "Downloaded, not shipped." },
      ],
    });
    const rule: string = "=".repeat(78);
    expect(text).toBe(`Third-party notices

This app carries the packages below.

In the window
-------------

  Alpha 1.0.0  ISC
  beta 1.0.0  MIT  https://github.com/someone/beta

Programs
--------

Started as separate programs.

  FFmpeg 8.0  LGPL-2.1-or-later  https://ffmpeg.org

Models
------

Downloaded, not shipped.

Licence texts
-------------

${rule}
Alpha 1.0.0 (LICENSE)
beta 1.0.0 (LICENSE)
${rule}

Shared

${rule}
FFmpeg 8.0 (COPYING.LGPLv2.1)
${rule}

LGPL text
`);
  });

  it("refuses to write a file about nothing", (): void => {
    expect((): unknown => renderNotices(documentOf([]))).toThrow('The section "Packages" found no packages');
    expect((): unknown => renderNotices({ title: "Notices", sections: [{ heading: "Models", body: "None" }] })).toThrow("nothing to write or check");
    expect((): unknown => renderNotices(documentOf([{ ...FFMPEG, texts: [] }]))).toThrow("FFmpeg@8.0");
  });

  it("says what changed", (): void => {
    const old: string = renderNotices(documentOf([FFMPEG]));
    const updated: string = renderNotices(documentOf([{ ...FFMPEG, version: "8.1" }]));
    expect(noticesDifference(old.replaceAll("\n", "\r\n"), old)).toEqual([]);
    expect(noticesDifference(old, updated)).toEqual(["-  FFmpeg 8.0  LGPL-2.1-or-later  https://ffmpeg.org", "+  FFmpeg 8.1  LGPL-2.1-or-later  https://ffmpeg.org"]);
    expect(noticesDifference(`${old}extra\n`, old)).toEqual(["the text differs from line 16"]);
    expect(noticesDifference(old.replace("LGPL text", "Other text"), old)).toEqual(["the text differs from line 15"]);
  });

  it.each([
    ["git+https://github.com/a/b.git", "https://github.com/a/b"],
    ["git+ssh://git@github.com/a/b.git", "https://github.com/a/b"],
    ["git://github.com/a/b.git#main", "https://github.com/a/b#main"],
    ["git@github.com:a/b.git", "https://github.com/a/b"],
    ["github:a/b", "https://github.com/a/b"],
    ["https://gitlab.com/a/b", "https://gitlab.com/a/b"],
  ])("writes the repository %s as an address", (written: string, address: string): void => {
    expect(webAddress(written)).toBe(address);
  });
});

const hasCargo: boolean = spawnSync("cargo", ["--version"]).status === 0;

describe.skipIf(!hasCargo)("cratePackages", (): void => {
  function crate(name: string, more: string): string {
    return `[package]\nname = "${name}"\nversion = "1.2.3"\nedition = "2021"\nlicense = "MIT OR Apache-2.0"\n${more}`;
  }
  const program: Files = {
    "program/Cargo.toml": `[workspace]\n${crate(
      "program",
      `[dependencies]\nlinked = { path = "../vendor/linked" }\n[dev-dependencies]\nfor-tests = { path = "../vendor/for-tests" }\n[build-dependencies]\nfor-build = { path = "../vendor/for-build" }\n[target.'cfg(windows)'.dependencies]\nfor-windows = { path = "../vendor/for-windows" }\n[features]\ndefault = ["extra"]\nextra = ["dep:optional-crate"]\n[dependencies.optional-crate]\npath = "../vendor/optional-crate"\noptional = true\n`,
    )}`,
    "program/src/main.rs": "fn main() {}",
    ...Object.fromEntries(
      ["linked", "for-tests", "for-build", "for-windows", "optional-crate", "deeper"].flatMap((name: string): readonly (readonly [string, string])[] => [
        [`vendor/${name}/Cargo.toml`, crate(name, name === "linked" ? '[dependencies]\ndeeper = { path = "../deeper" }\n' : "")],
        [`vendor/${name}/src/lib.rs`, ""],
        [`vendor/${name}/LICENSE-MIT`, `MIT of ${name}`],
      ]),
    ),
  };

  it("finds the crates that are compiled in, and not those for tests, the build script or another target", (): void => {
    const root: string = createFolder(program);
    const manifestPath: string = join(root, "program/Cargo.toml");
    spawnSync("cargo", ["generate-lockfile", "--offline", "--manifest-path", manifestPath]);
    expect(names(cratePackages({ manifestPath, target: "x86_64-unknown-linux-gnu" }))).toEqual(["deeper@1.2.3", "linked@1.2.3", "optional-crate@1.2.3"]);
    expect(names(cratePackages({ manifestPath, target: "x86_64-pc-windows-msvc", noDefaultFeatures: true }))).toEqual(["deeper@1.2.3", "for-windows@1.2.3", "linked@1.2.3"]);
    expect(names(cratePackages({ manifestPath }))).toEqual(["deeper@1.2.3", "for-windows@1.2.3", "linked@1.2.3", "optional-crate@1.2.3"]);
    expect(renderNotices(documentOf(cratePackages({ manifestPath })))).toContain("MIT of deeper");
  });

  it("says what cargo said when it fails, and never makes a lock file", (): void => {
    const root: string = createFolder(program);
    expect((): unknown => cratePackages({ manifestPath: join(root, "program/Cargo.toml") })).toThrow(/cargo tree .* failed:\n[\s\S]*lock file/);
  });
});

describe("the command", (): void => {
  function project(sections: string, more: string = ""): string {
    return createFolder({
      "package.json": JSON.stringify({ name: "app", type: "module", dependencies: { thing: "1" } }),
      "notices.config.mjs": `import { defineNotices, installedPackages } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
export const notices = defineNotices({
  output: "third-party/NOTICES.txt",
  title: "Notices",
  sections: () => ${sections},${more}
});`,
      ...installedPackage("thing"),
    });
  }
  const installedSection: string = '[{ heading: "Packages", entries: installedPackages({ root: import.meta.dirname }) }]';

  it("writes the file, agrees with it, and notices an update of a package", (): void => {
    const folder: string = project(installedSection);
    const before: SpawnSyncReturns<string> = runCommand(folder, ["--check"]);
    expect([before.status, before.stderr]).toEqual([1, "third-party/NOTICES.txt does not exist. Run third-party-notices without --check to write it.\n"]);
    const written: SpawnSyncReturns<string> = runCommand(folder, []);
    expect([written.status, written.stdout]).toEqual([0, "third-party/NOTICES.txt: written, 1 packages\n"]);
    expect(runCommand(folder, ["--check"]).stdout).toBe("third-party/NOTICES.txt: up to date, 1 packages\n");

    const text: string = readFileSync(join(folder, "third-party/NOTICES.txt"), "utf8");
    writeFiles(folder, installedPackage("thing", { version: "2.0.0" }));
    const stale: SpawnSyncReturns<string> = runCommand(folder, ["--check"]);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("-  thing 1.0.0  MIT\n+  thing 2.0.0  MIT\n");
    expect(readFileSync(join(folder, "third-party/NOTICES.txt"), "utf8")).toBe(text);
  });

  it("does not touch the committed file when a licence is missing", (): void => {
    const folder: string = project(installedSection);
    runCommand(folder, []);
    const text: string = readFileSync(join(folder, "third-party/NOTICES.txt"), "utf8");
    writeFileSync(join(folder, "node_modules/thing/LICENSE"), "");
    const run: SpawnSyncReturns<string> = runCommand(folder, []);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("No licence text for:\n  thing@1.0.0\n");
    expect(readFileSync(join(folder, "third-party/NOTICES.txt"), "utf8")).toBe(text);
  });

  it.each<readonly [string, string, readonly string[], string]>([
    ["no config", "", [], "No config: looked for notices.config.mjs"],
    ["a missing config", installedSection, ["--config", "other.mjs"], "No config: looked for other.mjs"],
    ["an unknown option", installedSection, ["--fix"], "Unknown option"],
    ["sections that are not a function", "", ["--config", "bad.mjs"], "sections as a function"],
    ["a misspelled key", "", ["--config", "typo.mjs"], "unknown overides"],
    ["no packages", '[{ heading: "Packages", entries: [] }]', ["--check"], "found no packages"],
  ])("exits 2 for %s", (_case: string, sections: string, args: readonly string[], message: string): void => {
    const folder: string =
      sections === ""
        ? createFolder({
            "bad.mjs": 'export const notices = { output: "a", title: "b", sections: [] };',
            "typo.mjs": 'export const notices = { output: "a", title: "b", sections: () => [], overides: {} };',
          })
        : project(sections);
    const run: SpawnSyncReturns<string> = runCommand(folder, args);
    expect(run.stderr).toContain(message);
    expect(run.status).toBe(2);
  });
});
