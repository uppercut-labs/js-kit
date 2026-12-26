import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileChangedError,
  writeFileAtomic,
  writeFileAtomicSync,
  writeJsonAtomic,
  writeJsonAtomicSync,
  type AtomicWriteOptions,
} from "../src/index.js";

type Writer = {
  readonly name: string;
  readonly write: (file: string, data: string | Uint8Array, options?: AtomicWriteOptions) => Promise<void>;
  readonly writeJson: (file: string, value: unknown, options?: AtomicWriteOptions) => Promise<void>;
  /** The rename this writer calls, to make it fail the way only Windows does. */
  readonly failRename: (code: string, times: number) => { readonly calls: () => number };
};

const isPosix: boolean = process.platform !== "win32";
const DIST: string = path.join(import.meta.dirname, "..", "dist", "index.js");

function refused(code: string): Error {
  return Object.assign(new Error(`${code}: the file is open elsewhere`), { code });
}

const WRITERS: readonly Writer[] = [
  {
    name: "async",
    write: writeFileAtomic,
    writeJson: writeJsonAtomic,
    failRename: (code: string, times: number): { readonly calls: () => number } => {
      const real: typeof fsp.rename = fsp.rename;
      let calls: number = 0;
      vi.spyOn(fsp, "rename").mockImplementation(async (from: fs.PathLike, to: fs.PathLike): Promise<void> => {
        calls += 1;
        if (calls <= times) {
          throw refused(code);
        }
        await real(from, to);
      });
      return { calls: (): number => calls };
    },
  },
  {
    name: "sync",
    write: async (file: string, data: string | Uint8Array, options?: AtomicWriteOptions): Promise<void> =>
      writeFileAtomicSync(file, data, options),
    writeJson: async (file: string, value: unknown, options?: AtomicWriteOptions): Promise<void> =>
      writeJsonAtomicSync(file, value, options),
    failRename: (code: string, times: number): { readonly calls: () => number } => {
      const real: typeof fs.renameSync = fs.renameSync;
      let calls: number = 0;
      vi.spyOn(fs, "renameSync").mockImplementation((from: fs.PathLike, to: fs.PathLike): void => {
        calls += 1;
        if (calls <= times) {
          throw refused(code);
        }
        real(from, to);
      });
      return { calls: (): number => calls };
    },
  },
];

let folder: string = "";

beforeEach((): void => {
  folder = fs.mkdtempSync(path.join(tmpdir(), "atomic-file-"));
});

afterEach((): void => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(folder, { recursive: true, force: true });
});

function inFolder(name: string): string {
  return path.join(folder, name);
}

function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function modeOf(file: string): string {
  return (fs.statSync(file).mode & 0o777).toString(8);
}

/** Makes the package take its Windows path. What Windows itself does is not tested here. */
function pretendWindows(): void {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
}

describe.each(WRITERS)("the $name writer", ({ write, writeJson, failRename }: Writer): void => {
  it("makes missing folders and writes text and bytes exactly", async (): Promise<void> => {
    const file: string = inFolder("a/b/notes.txt");
    await write(file, "caf\u00e9\r\nline two\nlone\rcr");
    expect(fs.readFileSync(file)).toEqual(Buffer.from("caf\u00e9\r\nline two\nlone\rcr", "utf8"));
    const bytes: Uint8Array = Uint8Array.from({ length: 256 }, (_: unknown, index: number): number => index);
    await write(file, bytes);
    expect(new Uint8Array(fs.readFileSync(file))).toEqual(bytes);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["notes.txt"]);
  });

  it("replaces a longer file whole", async (): Promise<void> => {
    await write(inFolder("f"), "a much longer first version");
    await write(inFolder("f"), "short");
    expect(fs.readFileSync(inFolder("f"), "utf8")).toBe("short");
  });

  it("leaves a file called .tmp alone", async (): Promise<void> => {
    fs.writeFileSync(inFolder("settings.json.tmp"), "another writer's bytes");
    await write(inFolder("settings.json"), "{}");
    expect(fs.readFileSync(inFolder("settings.json.tmp"), "utf8")).toBe("another writer's bytes");
  });

  it("writes JSON in its own order, indented, with a newline", async (): Promise<void> => {
    await writeJson(inFolder("s.json"), { b: [1, { y: null }], a: "caf\u00e9" });
    expect(fs.readFileSync(inFolder("s.json"), "utf8")).toBe(
      '{\n  "b": [\n    1,\n    {\n      "y": null\n    }\n  ],\n  "a": "caf\u00e9"\n}\n',
    );
  });

  it("refuses what JSON cannot hold, before it touches the disk", async (): Promise<void> => {
    fs.writeFileSync(inFolder("s.json"), "kept");
    await expect(writeJson(inFolder("s.json"), { size: { width: Number.NaN } })).rejects.toThrow('NaN, found at "width"');
    await expect(writeJson(inFolder("s.json"), undefined)).rejects.toThrow("JSON cannot hold undefined");
    await expect(writeJson(inFolder("s.json"), { n: 1n })).rejects.toThrow(TypeError);
    expect(fs.readFileSync(inFolder("s.json"), "utf8")).toBe("kept");
    expect(fs.readdirSync(folder)).toEqual(["s.json"]);
  });

  it("removes its temporary file when the write fails", async (): Promise<void> => {
    fs.mkdirSync(inFolder("taken/inside"), { recursive: true });
    await expect(write(inFolder("taken"), "x")).rejects.toMatchObject({ code: expect.stringMatching(/EISDIR|ENOTEMPTY|EEXIST|EPERM/) });
    expect(fs.readdirSync(folder)).toEqual(["taken"]);
  });

  it.runIf(isPosix)("keeps the permission bits of the file it replaces", async (): Promise<void> => {
    fs.writeFileSync(inFolder("run.sh"), "old");
    fs.chmodSync(inFolder("run.sh"), 0o755);
    await write(inFolder("run.sh"), "new");
    expect(modeOf(inFolder("run.sh"))).toBe("755");
  });

  it.runIf(isPosix)("gives a new file the usual bits, and any file the bits it is told", async (): Promise<void> => {
    const before: number = process.umask(0o027);
    try {
      await write(inFolder("plain"), "x");
      expect(modeOf(inFolder("plain"))).toBe("640");
      await write(inFolder("plain"), "x", { mode: 0o600 });
      expect(modeOf(inFolder("plain"))).toBe("600");
      await write(inFolder("open"), "x", { mode: 0o666 });
      expect(modeOf(inFolder("open"))).toBe("666");
    } finally {
      process.umask(before);
    }
  });

  it("never replaces when told not to, and leaves nothing behind", async (): Promise<void> => {
    // Looking first and then renaming would still replace a file that appears in between.
    const rename: { readonly calls: () => number } = failRename("EIO", 0);
    await write(inFolder("once"), "first", { replace: "never" });
    await expect(write(inFolder("once"), "second", { replace: "never" })).rejects.toMatchObject({ code: "EEXIST" });
    expect(rename.calls()).toBe(0);
    expect(fs.readFileSync(inFolder("once"), "utf8")).toBe("first");
    expect(fs.readdirSync(folder)).toEqual(["once"]);
  });

  it("lets one of many writers create a file that none may replace", async (): Promise<void> => {
    const results: readonly PromiseSettledResult<void>[] = await Promise.allSettled(
      Array.from({ length: 20 }, (_: unknown, index: number): Promise<void> => write(inFolder("claim"), `writer ${index}`, { replace: "never" })),
    );
    const winners: readonly number[] = results.flatMap((result: PromiseSettledResult<void>, index: number): readonly number[] =>
      result.status === "fulfilled" ? [index] : [],
    );
    expect(winners).toHaveLength(1);
    expect(fs.readFileSync(inFolder("claim"), "utf8")).toBe(`writer ${winners[0]}`);
  });

  it("replaces only the content the caller read", async (): Promise<void> => {
    fs.writeFileSync(inFolder("page"), "v1");
    await write(inFolder("page"), "v2", { replace: { ifSha256: sha256("v1").toUpperCase() } });
    const stale: Promise<void> = write(inFolder("page"), "v3", { replace: { ifSha256: sha256("v1") } });
    await expect(stale).rejects.toThrow(FileChangedError);
    await expect(stale).rejects.toMatchObject({ path: inFolder("page") });
    await expect(write(inFolder("gone"), "x", { replace: { ifSha256: sha256("v1") } })).rejects.toThrow(FileChangedError);
    expect(fs.readFileSync(inFolder("page"), "utf8")).toBe("v2");
    expect(fs.readdirSync(folder)).toEqual(["page"]);
  });

  it.each(["EPERM", "EACCES", "EBUSY"])("tries a rename again on Windows after %s", async (code: string): Promise<void> => {
    pretendWindows();
    const rename: { readonly calls: () => number } = failRename(code, 1);
    const startedAt: number = performance.now();
    await write(inFolder("busy"), "saved");
    expect(performance.now() - startedAt).toBeGreaterThan(190);
    expect(rename.calls()).toBe(2);
    expect(fs.readFileSync(inFolder("busy"), "utf8")).toBe("saved");
  });

  it("gives up on Windows after five tries, and at once elsewhere or for another error", async (): Promise<void> => {
    const elsewhere: { readonly calls: () => number } = failRename("EPERM", 99);
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    await expect(write(inFolder("busy"), "x")).rejects.toMatchObject({ code: "EPERM" });
    expect(elsewhere.calls()).toBe(1);
    vi.restoreAllMocks();
    pretendWindows();
    const locked: { readonly calls: () => number } = failRename("EPERM", 99);
    await expect(write(inFolder("busy"), "x")).rejects.toMatchObject({ code: "EPERM" });
    expect(locked.calls()).toBe(5);
    vi.restoreAllMocks();
    pretendWindows();
    const other: { readonly calls: () => number } = failRename("EXDEV", 99);
    await expect(write(inFolder("busy"), "x")).rejects.toMatchObject({ code: "EXDEV" });
    expect(other.calls()).toBe(1);
    expect(fs.readdirSync(folder)).toEqual([]);
  });
});

describe("the disk is told in the right order", (): void => {
  function recordSync(): string[] {
    let steps: string[] = [];
    const sync: typeof fs.fsyncSync = fs.fsyncSync;
    const rename: typeof fs.renameSync = fs.renameSync;
    vi.spyOn(fs, "fsyncSync").mockImplementation((descriptor: number): void => {
      steps.push(fs.fstatSync(descriptor).isDirectory() ? "sync folder" : "sync file");
      sync(descriptor);
    });
    vi.spyOn(fs, "renameSync").mockImplementation((from: fs.PathLike, to: fs.PathLike): void => {
      steps.push("rename");
      rename(from, to);
    });
    return steps;
  }

  it.runIf(isPosix)("syncs the file, renames it, then syncs the folder", (): void => {
    const steps: readonly string[] = recordSync();
    writeFileAtomicSync(inFolder("f"), "x");
    expect(steps).toEqual(["sync file", "rename", "sync folder"]);
  });

  it.runIf(isPosix)("does the same when it does not block", async (): Promise<void> => {
    let steps: string[] = [];
    const handle: fsp.FileHandle = await fsp.open(inFolder("probe"), "w");
    const prototype: Pick<fsp.FileHandle, "sync" | "stat"> = Object.getPrototypeOf(handle);
    await handle.close();
    const sync: () => Promise<void> = prototype.sync;
    vi.spyOn(prototype, "sync").mockImplementation(async function record(this: fsp.FileHandle): Promise<void> {
      steps.push((await this.stat()).isDirectory() ? "sync folder" : "sync file");
      await sync.call(this);
    });
    const rename: typeof fsp.rename = fsp.rename;
    vi.spyOn(fsp, "rename").mockImplementation(async (from: fs.PathLike, to: fs.PathLike): Promise<void> => {
      steps.push("rename");
      await rename(from, to);
    });
    await writeFileAtomic(inFolder("f"), "x");
    expect(steps).toEqual(["sync file", "rename", "sync folder"]);
  });

  it("keeps the old file when the sync fails", (): void => {
    fs.writeFileSync(inFolder("f"), "old");
    vi.spyOn(fs, "fsyncSync").mockImplementation((): never => {
      throw refused("EIO");
    });
    expect((): void => writeFileAtomicSync(inFolder("f"), "new")).toThrow("EIO");
    expect(fs.readFileSync(inFolder("f"), "utf8")).toBe("old");
    expect(fs.readdirSync(folder)).toEqual(["f"]);
  });
});

describe("real writers that are killed", (): void => {
  /** Another process that writes 300,000 of one letter, over and over. */
  function startWriter(call: string, letters: string): ChildProcess {
    const script: string = `
      import { ${call} } from ${JSON.stringify(DIST)};
      process.stdout.write("ready");
      for (let turn = 0; ; turn += 1) {
        await ${call}(${JSON.stringify(inFolder("shared"))}, ${JSON.stringify(letters)}[turn % 2].repeat(300_000));
      }`;
    return spawn(process.execPath, ["--input-type=module", "--eval", script], { stdio: ["ignore", "pipe", "inherit"] });
  }

  it("never lets a reader, or whoever comes after a kill, see part of a file", async (): Promise<void> => {
    fs.writeFileSync(inFolder("shared"), "z".repeat(300_000));
    let kills: number = 0;
    let versions: Set<string> = new Set<string>();
    while (kills < 6) {
      const writers: readonly ChildProcess[] = [startWriter("writeFileAtomic", "ab"), startWriter("writeFileAtomicSync", "cd")];
      await Promise.all(writers.map((writer: ChildProcess): Promise<unknown> => (writer.stdout === null ? Promise.reject(new Error("no output")) : once(writer.stdout, "data"))));
      const until: number = performance.now() + 60 + kills * 17;
      while (performance.now() < until) {
        const text: string = fs.readFileSync(inFolder("shared"), "utf8");
        expect(text.length).toBe(300_000);
        expect(new Set<string>(text).size).toBe(1);
        versions.add(text.charAt(0));
      }
      for (const writer of writers) {
        const exit: Promise<unknown> = once(writer, "exit");
        writer.kill("SIGKILL");
        await exit;
        kills += 1;
      }
    }
    const last: string = fs.readFileSync(inFolder("shared"), "utf8");
    expect([last.length, new Set<string>(last).size]).toEqual([300_000, 1]);
    // Both kinds of writer were seen, so the reads above did race them.
    expect([versions.has("a") || versions.has("b"), versions.has("c") || versions.has("d")]).toEqual([true, true]);
  }, 30_000);
});
