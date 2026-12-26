import { join } from "node:path";
import { build as buildWithEsbuild, type BuildResult } from "esbuild";
import { type OutputBundle, rolldown, type RolldownBuild, type RolldownOutput } from "rolldown";
import { build as buildWithVite8 } from "vite";
import { build as buildWithVite6 } from "vite-6";
import { build as buildWithVite7 } from "vite-7";
import { afterAll, describe, expect, it } from "vitest";
import { bundlePackages, esbuildPackages, type InstalledPackage, thirdPartyNotices, vitePackages } from "../src/index.ts";
import { createFolder, type Files, installedPackage, linkTool, removeFolders } from "./project.ts";

afterAll(removeFolders);

function names(packages: readonly InstalledPackage[]): readonly string[] {
  return packages.map(({ name, version }: InstalledPackage): string => `${name}@${version}`);
}

const ESM: Files = { "index.js": 'export const used = "used"; export default used;' };

/** A page that reaches packages every way a bundler offers, and installs some it never uses. */
const PAGE: Files = {
  "package.json": JSON.stringify({ name: "app", private: true, type: "module", dependencies: { static: "1", "never-imported": "1" } }),
  "index.html": '<script type="module" src="/src/main.js"></script>',
  "src/main.js":
    'import "./style.css";\nimport used from "static";\nimport Worker from "./worker.js?worker";\nimport("./lazy.js").then((module) => console.log(module, used));\nnew Worker();',
  "src/lazy.js": 'import common from "commonjs"; export default common;',
  "src/worker.js": 'import used from "in-worker"; postMessage(used);',
  "src/style.css": '@import "styles";\n@import "./more.css";\n/* @import "commented-out"; */\nbody { color: red }',
  "src/more.css": '@import "@scope/fonts/index.css";',
  ...installedPackage("static", { main: undefined, type: "module", exports: "./index.js" }, ESM),
  ...installedPackage("commonjs", {}, { "index.js": 'module.exports = require("nested");' }),
  ...installedPackage("commonjs/node_modules/nested", { version: "2.0.0" }, { "dist/index.js": "module.exports = 1;", "dist/package.json": '{ "type": "commonjs" }' }),
  ...installedPackage("nested", { version: "1.0.0" }),
  ...installedPackage("in-worker", { main: undefined, type: "module", exports: "./index.js" }, ESM),
  ...installedPackage("styles", { style: "main.css", main: undefined }, { "main.css": '@import "reset/reset.css";\np { margin: 0 }' }),
  ...installedPackage("reset", {}, { "reset.css": "* { margin: 0 }" }),
  ...installedPackage(
    "@scope/fonts",
    { license: "OFL-1.1" },
    // Big enough that no bundler inlines it.
    { "index.css": '@font-face { font-family: "A"; src: url("./a.woff2") }', "a.woff2": "x".repeat(9000) },
  ),
  ...installedPackage("commented-out", {}, { "index.js": "console.log(1);" }),
  ...installedPackage("never-imported"),
};
const NESTED_MAIN: Files = { "node_modules/commonjs/node_modules/nested/package.json": JSON.stringify({ name: "nested", version: "2.0.0", license: "MIT", main: "dist/index.js" }) };

const PAGE_PACKAGES: readonly string[] = ["@scope/fonts@1.0.0", "commonjs@1.0.0", "in-worker@1.0.0", "nested@2.0.0", "reset@1.0.0", "static@1.0.0", "styles@1.0.0"];

describe("vitePackages", (): void => {
  it("finds what Vite 8 bundles: imports, lazy chunks, workers, stylesheets, fonts and helper code", async (): Promise<void> => {
    const root: string = createFolder({ ...PAGE, ...NESTED_MAIN });
    linkTool(root, "vite");
    linkTool(root, "rolldown");
    const found: readonly InstalledPackage[] = await vitePackages(buildWithVite8, { root });
    expect(names(found).filter((name: string): boolean => !/^(?:vite|rolldown)@/.test(name))).toEqual(PAGE_PACKAGES);
    const helpers: readonly string[] = found.filter(({ isHelperOnly }: InstalledPackage): boolean => isHelperOnly).map(({ name }: InstalledPackage): string => name);
    expect(helpers).toEqual(["rolldown", "vite"]);
  });

  it.each([
    ["vite-7", buildWithVite7],
    ["vite-6", buildWithVite6],
  ] as const)("finds the same with %s", async (tool: string, build: typeof buildWithVite7 | typeof buildWithVite6): Promise<void> => {
    const root: string = createFolder({ ...PAGE, ...NESTED_MAIN });
    linkTool(root, "vite", tool);
    const found: readonly InstalledPackage[] = await vitePackages(build as typeof buildWithVite7, { root });
    expect(names(found).filter((name: string): boolean => !name.startsWith("vite@"))).toEqual(PAGE_PACKAGES);
    expect(found.find(({ name }: InstalledPackage): boolean => name === "vite")?.isHelperOnly).toBe(true);
  });

  it.each([
    ["Vite 8", buildWithVite8],
    ["Vite 6", buildWithVite6 as unknown as typeof buildWithVite8], // The same call; only the config's types differ.
  ] as const)("keeps the project's own worker plugins with %s", async (_tool: string, build: typeof buildWithVite8): Promise<void> => {
    const root: string = createFolder({
      ...PAGE,
      ...NESTED_MAIN,
      "vite.config.js":
        'export default { worker: { plugins: () => [{ name: "own", transform: (code, id) => id.endsWith("worker.js") ? code + \'\\nimport "commented-out";\' : null }] } };',
    });
    const found: readonly InstalledPackage[] = await vitePackages(build, { root });
    expect(names(found)).toContain("commented-out@1.0.0");
  });
});

describe("thirdPartyNotices", (): void => {
  it("writes the notices of the page and its worker beside the page", async (): Promise<void> => {
    const root: string = createFolder({ ...PAGE, ...NESTED_MAIN });
    const result: unknown = await buildWithVite8({
      root,
      logLevel: "error",
      build: { write: false },
      plugins: [thirdPartyNotices({ title: "Notices", fileName: "NOTICES.txt" })],
    });
    const { output }: RolldownOutput = result as RolldownOutput;
    const asset: OutputBundle[string] | undefined = output.find(({ fileName }: OutputBundle[string]): boolean => fileName === "NOTICES.txt");
    const text: string = asset?.type === "asset" ? String(asset.source) : "";
    for (const name of ["static 1.0.0", "in-worker 1.0.0", "nested 2.0.0"]) expect(text).toContain(`\n  ${name}  MIT\n`);
    expect(text).toContain("MIT licence of in-worker");
    expect(text).not.toContain("never-imported");
  });

  it("fails the build when a bundled package has no licence text", async (): Promise<void> => {
    const root: string = createFolder({
      "index.html": '<script type="module" src="/main.js"></script>',
      "main.js": 'import used from "bare"; console.log(used);',
      ...installedPackage("bare", { main: undefined, type: "module", exports: "./index.js" }, { ...ESM, LICENSE: "" }),
    });
    const built: Promise<unknown> = buildWithVite8({ root, logLevel: "silent", build: { write: false }, plugins: [thirdPartyNotices({ title: "Notices" })] });
    await expect(built).rejects.toThrow("bare@1.0.0");
  });
});

describe("a main process bundle", (): void => {
  const mainFiles: Files = { ...PAGE, ...NESTED_MAIN, "main.js": 'import common from "commonjs"; import { type } from "./types.js"; console.log(common);', "types.js": 'import "node:fs"; export const type = 1;' };

  it("is read from Rolldown's output", async (): Promise<void> => {
    const root: string = createFolder(mainFiles);
    let bundle: RolldownBuild = await rolldown({ input: join(root, "main.js"), cwd: root, platform: "node" });
    const { output }: RolldownOutput = await bundle.generate({ format: "cjs" });
    await bundle.close();
    expect(names(bundlePackages(root, output))).toEqual(["commonjs@1.0.0", "nested@2.0.0"]);
  });

  it("is read from esbuild's metafile, without files esbuild dropped", async (): Promise<void> => {
    const root: string = createFolder({ ...mainFiles, "main.js": 'import common from "commonjs"; import dropped from "static"; console.log(common);' });
    const { metafile }: BuildResult<{ metafile: true }> = await buildWithEsbuild({
      entryPoints: ["main.js"],
      absWorkingDir: root,
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
      metafile: true,
    });
    expect(Object.keys(metafile.inputs)).toContain("node_modules/static/index.js");
    expect(names(esbuildPackages(root, metafile))).toEqual(["commonjs@1.0.0", "nested@2.0.0"]);
  });
});
