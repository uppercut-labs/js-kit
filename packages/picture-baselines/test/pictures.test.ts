import { execFile } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acceptPictures, compareFolders, formatComparison, systemFolder } from "../src/index.js";
import type { PictureComparison, PictureResult } from "../src/index.js";
import { BLACK, draw, put, WHITE } from "./draw.js";

type Run = { readonly code: number; readonly out: string; readonly err: string };

const CLI: string = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
let work: string;
let current: string;
let baselines: string;

beforeEach(async (): Promise<void> => {
  work = await mkdtemp(path.join(tmpdir(), "picture-baselines-"));
  current = path.join(work, "current");
  baselines = path.join(work, "baselines");
});

afterEach(async (): Promise<void> => {
  await rm(work, { recursive: true, force: true });
});

function runCli(...args: readonly string[]): Promise<Run> {
  return new Promise<Run>((resolve: (run: Run) => void): void => {
    execFile(process.execPath, [CLI, ...args], { cwd: work }, (error: ExecFileException | null, out: string, err: string): void => {
      resolve({ code: error === null ? 0 : Number(error.code ?? 1), out, err });
    });
  });
}

const PAGE: Buffer = draw(200, 120, [[20, 20, 100, 30, [11, 87, 208]]]);

describe("comparing", (): void => {
  it("passes when every picture matches, also in folders below", async (): Promise<void> => {
    for (const folder of [current, baselines]) {
      await put(folder, "home.png", PAGE);
      await put(folder, "phone/home.PNG", PAGE);
    }
    const result: PictureComparison = await compareFolders({ current, baselines });
    expect(result).toEqual({ passed: true, pictures: [{ kind: "same", name: "home.png" }, { kind: "same", name: "phone/home.PNG" }] });
    expect(formatComparison(result)).toBe("2 of 2 pictures match");
  });

  it("says how much changed and where, and draws it in red", async (): Promise<void> => {
    await put(baselines, "phone/home.png", PAGE);
    await put(current, "phone/home.png", draw(200, 120, [[20, 20, 100, 30, [11, 87, 208]], [150, 80, 12, 9, BLACK]]));
    const diff: string = path.join(work, "diff");
    const result: PictureComparison = await compareFolders({ current, baselines, diff });
    const diffFile: string = path.join(diff, "phone/home.png");
    expect(result.passed).toBe(false);
    expect(result.pictures).toEqual([{ kind: "changed", name: "phone/home.png", changedPixels: 108, ratio: 108 / 24_000, area: { left: 150, top: 80, right: 162, bottom: 89 }, diffFile }]);
    expect(formatComparison(result)).toContain("108 px (0.450%) between 150,80 and 162,89");
    const drawn: PNG = PNG.sync.read(await readFile(diffFile));
    expect([...drawn.data.subarray((84 * 200 + 155) * 4, (84 * 200 + 155) * 4 + 3)]).toEqual([255, 0, 0]);
    await acceptPictures({ current, baselines });
    expect((await compareFolders({ current, baselines, diff })).passed).toBe(true);
    expect(await readdir(path.join(diff, "phone"))).toEqual([]);
  });

  it("fails on a small change in a large picture", async (): Promise<void> => {
    await put(baselines, "window.png", draw(1120, 760, []));
    await put(current, "window.png", draw(1120, 760, [[1000, 20, 16, 16, [200, 30, 30]]]));
    expect((await compareFolders({ current, baselines })).passed).toBe(false);
    const loose: PictureComparison = await compareFolders({ current, baselines, maxRatio: 0.0005 });
    expect(loose.passed).toBe(true);
    expect(formatComparison(loose)).toContain("window.png: 256 px changed, within the limit");
  });

  it("sees a pale fill that a threshold of 0.1 does not", async (): Promise<void> => {
    await put(baselines, "row.png", PAGE);
    await put(current, "row.png", draw(200, 120, [[20, 20, 100, 30, [11, 87, 208]], [0, 60, 200, 40, [245, 245, 245]]]));
    expect((await compareFolders({ current, baselines })).passed).toBe(false);
    expect((await compareFolders({ current, baselines, threshold: 0.1 })).passed).toBe(true);
  });

  it("names a difference it took for the soft edge of a shape", async (): Promise<void> => {
    const panels: (between: number) => Buffer = (between: number): Buffer => draw(60, 40, [[0, 0, 30, 40, WHITE], [31, 0, 29, 40, BLACK], [30, 0, 1, 40, [between, between, between]]]);
    await put(baselines, "edge.png", panels(120));
    await put(current, "edge.png", panels(200));
    const result: PictureComparison = await compareFolders({ current, baselines });
    const edge: PictureResult | undefined = result.pictures[0];
    expect(edge?.kind).toBe("tolerated");
    expect(formatComparison(result)).toMatch(/not counted {2}edge\.png: \d+ px differ, all taken for the soft edges/);
  });

  it("reports a picture that is new, missing, another size or broken", async (): Promise<void> => {
    await put(baselines, "gone.png", PAGE);
    await put(current, "extra.png", PAGE);
    await put(baselines, "tall.png", PAGE);
    await put(current, "tall.png", draw(200, 130, []));
    await put(baselines, "cut.png", PAGE);
    await put(current, "cut.png", PAGE.subarray(0, PAGE.length - 40));
    const result: PictureComparison = await compareFolders({ current, baselines });
    expect(result.passed).toBe(false);
    expect(result.pictures.map(({ kind, name }: PictureResult): string => `${kind} ${name}`)).toEqual(["unreadable cut.png", "new extra.png", "missing gone.png", "resized tall.png"]);
    expect(formatComparison(result)).toContain("tall.png: 200 x 130, was 200 x 120");
    expect(formatComparison(result)).toContain("the new picture cannot be read");
  });

  it("reads a picture of a few pixels", async (): Promise<void> => {
    for (const size of [1, 2, 3, 5]) {
      await put(baselines, `${size}.png`, draw(size, size, []));
      await put(current, `${size}.png`, draw(size, size, [[0, 0, 1, 1, BLACK]]));
    }
    expect((await compareFolders({ current, baselines })).pictures.every(({ kind }: PictureResult): boolean => kind === "changed")).toBe(true);
  });

  it("fails when there is nothing to compare", async (): Promise<void> => {
    await expect(compareFolders({ current, baselines })).rejects.toThrow("no PNG pictures in");
    await put(current, "home.png", PAGE);
    await expect(compareFolders({ current, baselines })).rejects.toThrow("no baselines in");
  });

  it("refuses a limit out of range, and a folder for differences inside a compared one", async (): Promise<void> => {
    await expect(compareFolders({ current, baselines, threshold: 2 })).rejects.toThrow("threshold must be a number from 0 to 1");
    await expect(compareFolders({ current, baselines, maxRatio: Number.NaN })).rejects.toThrow("maxRatio must be");
    await expect(compareFolders({ current, baselines, diff: path.join(current, "diff") })).rejects.toThrow("inside a folder that is compared");
  });
});

describe("accepting", (): void => {
  beforeEach(async (): Promise<void> => {
    await put(baselines, "home.png", draw(20, 20, []));
    await put(baselines, "old.png", PAGE);
    await put(current, "home.png", PAGE);
    await put(current, "new.png", PAGE);
  });

  it("takes every picture, and keeps a baseline that was not taken this time", async (): Promise<void> => {
    expect(await acceptPictures({ current, baselines })).toEqual({ accepted: ["home.png", "new.png"], removed: [], notTaken: ["old.png"] });
    expect(await readFile(path.join(baselines, "home.png"))).toEqual(PAGE);
    expect((await readdir(baselines)).sort()).toEqual(["home.png", "new.png", "old.png"]);
  });

  it("removes what is no longer taken only when asked", async (): Promise<void> => {
    expect((await acceptPictures({ current, baselines, prune: true })).removed).toEqual(["old.png"]);
    expect((await compareFolders({ current, baselines })).passed).toBe(true);
  });

  it("takes one named picture and leaves the others", async (): Promise<void> => {
    expect((await acceptPictures({ current, baselines, only: ["new.png"] })).accepted).toEqual(["new.png"]);
    expect((await compareFolders({ current, baselines })).pictures.map(({ kind }: PictureResult): string => kind)).toEqual(["resized", "same", "missing"]);
    await expect(acceptPictures({ current, baselines, only: ["nwe.png"] })).rejects.toThrow("not among the pictures");
  });

  it("never empties the baselines when no picture was taken", async (): Promise<void> => {
    await rm(current, { recursive: true });
    await mkdir(current);
    await expect(acceptPictures({ current, baselines, prune: true })).rejects.toThrow("nothing was accepted");
    expect((await readdir(baselines)).sort()).toEqual(["home.png", "old.png"]);
  });

  it("changes nothing when one picture is half written", async (): Promise<void> => {
    await put(current, "zz.png", PAGE.subarray(0, 60));
    await expect(acceptPictures({ current, baselines })).rejects.toThrow("zz.png cannot be read");
    expect((await readdir(baselines)).sort()).toEqual(["home.png", "old.png"]);
    expect(await readFile(path.join(baselines, "home.png"))).toEqual(draw(20, 20, []));
  });
});

describe("the command", (): void => {
  it("fails, accepts and then passes, with one set of baselines for each system", async (): Promise<void> => {
    await put(current, "home.png", PAGE);
    const first: Run = await runCli("compare", "current", "baselines", "--per-system");
    expect([first.code, first.err]).toEqual([2, expect.stringContaining("no baselines in")]);
    const accepted: Run = await runCli("accept", "current", "baselines", "--per-system");
    expect([accepted.code, accepted.out.trim()]).toEqual([0, `1 accepted in ${systemFolder("baselines")}`]);
    expect((await runCli("compare", "current", "baselines", "--per-system")).out.trim()).toBe("1 of 1 pictures match");
    await put(current, "home.png", draw(200, 120, []));
    const changed: Run = await runCli("compare", "current", "baselines", "--per-system", "--json", "result.json", "--diff", "diff");
    expect(changed.code).toBe(1);
    expect(changed.out).toContain("changed      home.png: 3000 px");
    const saved: unknown = JSON.parse(await readFile(path.join(work, "result.json"), "utf8"));
    expect(saved).toMatchObject({ passed: false, pictures: [{ kind: "changed", name: "home.png" }] });
    expect((await runCli("compare", "current", "baselines", "--per-system", "--max-ratio", "0.2")).code).toBe(0);
  });

  it.each([
    [["compare", "current"], "give a command and two folders"],
    [["check", "current", "baselines"], "give a command and two folders"],
    [["compare", "current", "baselines", "--treshold", "0.1"], "--treshold"],
    [["compare", "current", "baselines", "--prune"], "compare does not take --prune"],
    [["compare", "current", "baselines", "--max-ratio", "lots"], "--max-ratio needs a number"],
    [["accept", "current", "baselines"], "nothing was accepted"],
  ])("exits 2 for %j", async (args: readonly string[], says: string): Promise<void> => {
    const run: Run = await runCli(...args);
    expect(run.code).toBe(2);
    expect(run.err).toContain(says);
    expect(run.err).not.toContain("    at ");
  });

  it("keeps the systems apart", (): void => {
    expect([systemFolder("b", "darwin"), systemFolder("b", "win32"), systemFolder("b", "linux")]).toEqual(["macos", "windows", "linux"].map((name: string): string => path.join("b", name)));
  });
});
