// Writing receipts around real runs, and reading them back in both languages.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FileRecord,
  type Receipt,
  readSource,
  type Source,
  type StartedRun,
  startRun,
  type VerifyOptions,
  verifyReceipt,
} from "../src/index.js";
import { buildRepository, git } from "./cases.js";

let place: string = "";
let project: string = "";
let file: string = "";

beforeEach((): void => {
  place = realpathSync.native(mkdtempSync(join(tmpdir(), "run-receipt-")));
  project = join(place, "home", "film");
  file = join(project, "out", "receipt.json");
  buildRepository(project, [
    { write: "scene.txt", text: "one\n" },
    { write: ".gitignore", text: "out/\n" },
    { commit: true },
  ]);
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", join(place, "home"));
});
afterEach((): void => {
  vi.unstubAllEnvs();
  rmSync(place, { recursive: true, force: true });
});

async function renderFilm(): Promise<Receipt> {
  const started: StartedRun = await startRun({
    file,
    run: "render",
    root: project,
    command: ["render", join(project, "scene.txt"), `--cache=${place}/home/.cache`],
    tools: { git: ["git", "--version"], renderer: "1.0" },
    inputs: [join(project, "scene.txt")],
  });
  mkdirSync(join(project, "out", "frames"), { recursive: true });
  writeFileSync(join(project, "out", "film.txt"), "two\n");
  writeFileSync(join(project, "out", "frames", "1.txt"), "one\n");
  return started.finish({ passed: true, outputs: [join(project, "out")], details: { log: `wrote ${project}/out` } });
}

describe("startRun and finish", (): void => {
  it("writes a receipt that verifies, and that a changed file breaks", async (): Promise<void> => {
    const receipt: Receipt = await renderFilm();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(receipt);
    expect(receipt.source).toEqual({ kind: "clean", commit: git(project, "rev-parse", "HEAD").trim(), paths: [] });
    expect(receipt.outputs.map((record: FileRecord): string => record.path)).toEqual(["film.txt", "frames/1.txt"]);
    expect(receipt.tools).toMatchObject({
      git: expect.stringMatching(/^git version /),
      node: process.versions.node,
      renderer: "1.0",
    });
    const options: VerifyOptions = { strict: true, requireClean: true, inputsRoot: project };
    expect((await verifyReceipt(file, options)).problems).toEqual([]);
    writeFileSync(join(project, "scene.txt"), "two\n");
    expect((await verifyReceipt(file, options)).problems).toEqual([{ kind: "changed", subject: "scene.txt" }]);
  });

  it("writes no home folder and no project path", async (): Promise<void> => {
    const receipt: Receipt = await renderFilm();
    expect(readFileSync(file, "utf8")).not.toContain(place);
    expect(receipt.command).toEqual(["render", `.${sep}scene.txt`, "--cache=~/.cache"]);
    expect(receipt.result.details).toEqual({ log: "wrote ./out" });
  });

  it("shortens the project's path as the caller wrote it, also through a link", async (): Promise<void> => {
    const link: string = join(place, "link");
    symlinkSync(project, link, "junction");
    const started: StartedRun = await startRun({ file, run: "render", root: link, command: ["render", link, project] });
    expect((await started.finish({ passed: true })).command).toEqual(["render", ".", "."]);
  });

  it("removes the earlier receipt before the run, and refuses what is wrong before it too", async (): Promise<void> => {
    await renderFilm();
    await expect(startRun({ file, run: "My Render", root: project })).rejects.toThrow(
      "run: is not in the expected form",
    );
    expect(existsSync(file)).toBe(false);
    const wrong: readonly [object, string][] = [
      [{ inputs: [join(project, "gone.txt")] }, "gone.txt is not there"],
      [{ tools: { x: ["no-such-tool"] } }, "tool x: no-such-tool gave no version"],
      [{ tools: { x: ["true"] } }, "it printed nothing"],
      [{ paths: ["gmae"] }, "gmae is not in"],
    ];
    for (const [options, said] of wrong) {
      await expect(startRun({ file, run: "render", root: project, ...options })).rejects.toThrow(said);
    }
  });

  it("refuses an output outside its folder and details that JSON would change", async (): Promise<void> => {
    const started: StartedRun = await startRun({ file, run: "render", root: project });
    mkdirSync(join(project, "out"));
    await expect(started.finish({ passed: true, outputs: [join(project, "scene.txt")] })).rejects.toThrow(
      "is not in the receipt's folder",
    );
    for (const details of [{ rate: Number.NaN }, { rate: undefined }, { at: new Date(0) }]) {
      await expect(started.finish({ passed: true, details })).rejects.toThrow(
        /^result\.details\.\w+: cannot be written/,
      );
    }
    expect(existsSync(file)).toBe(false);
  });
});

describe("readSource", (): void => {
  it("says unknown when Git is missing, and ignores a Git hook's variables", async (): Promise<void> => {
    vi.stubEnv("GIT_DIR", join(place, "nowhere"));
    expect((await readSource(project)).kind).toBe("clean");
    vi.stubEnv("PATH", project);
    expect(await readSource(project)).toMatchObject({ kind: "unknown", reason: expect.stringContaining("ENOENT") });
  });
});
