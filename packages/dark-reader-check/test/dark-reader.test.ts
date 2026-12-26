import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDarkReader, PINNED_RELEASE } from "../src/index.js";
import type { DarkReader, DarkReaderOptions, DarkReaderOutcome } from "../src/index.js";
import { writeFakeExtension } from "./fake-extension.js";

/** A full Chromium named by QA_BROWSER, else the one Playwright installed. Without either the tests fail. */
const BROWSER: Pick<DarkReaderOptions, "chromium" | "launch"> = {
  chromium,
  launch: process.env["QA_BROWSER"] ? { executablePath: process.env["QA_BROWSER"] } : {},
};
const STYLE: string = "<style>body { background: #fafafa; color: #222; }</style><h1>Trips</h1>";
const PAGES: Readonly<Record<string, string>> = {
  "/open": `<!doctype html><title>Open</title>${STYLE}`,
  "/locked": `<!doctype html><title>Locked</title><meta name="darkreader-lock">${STYLE}`,
  "/late": `<!doctype html><title>Late</title>${STYLE}<script>setTimeout(() => { const lock = document.createElement("meta"); lock.name = "darkreader-lock"; document.head.append(lock); }, 300);</script>`,
};

let server: Server;
let origin: string;
let work: string;
let cacheDir: string;
let darkReader: DarkReader;
let page: Page;

beforeAll(async (): Promise<void> => {
  server = createServer((request: IncomingMessage, response: ServerResponse): void => {
    response.writeHead(200, { "content-type": "text/html" }).end(PAGES[request.url ?? ""] ?? "");
  });
  await new Promise<void>((resolve: () => void): void => { server.listen(0, "127.0.0.1", resolve); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  work = await mkdtemp(path.join(tmpdir(), "dark-reader-check-test-"));
  cacheDir = path.join(work, "cache");
  // A file cut short by an earlier run: it must be fetched again and not used.
  await mkdir(cacheDir);
  await writeFile(path.join(cacheDir, `darkreader-${PINNED_RELEASE.version}-chrome-mv3.zip`), "PK half a file");
  darkReader = await openDarkReader({ ...BROWSER, cacheDir, timeoutMs: 8_000 });
  page = await darkReader.context.newPage();
});

afterAll(async (): Promise<void> => {
  await darkReader?.close();
  server.close();
  await rm(work, { recursive: true, force: true });
});

describe("the real extension", (): void => {
  it("is the pinned release, kept for the next run", async (): Promise<void> => {
    expect(darkReader.version).toBe(PINNED_RELEASE.version);
    expect((await stat(path.join(cacheDir, `darkreader-${PINNED_RELEASE.version}-chrome-mv3.zip`))).size).toBeGreaterThan(500_000);
    expect(await readdir(cacheDir)).toHaveLength(1);
    expect(darkReader.context.pages().map((open: Page): string => open.url())).toEqual(["about:blank", "about:blank"]);
  });

  it("changes the colors of an open page", async (): Promise<void> => {
    await page.goto(`${origin}/open`);
    const outcome: DarkReaderOutcome = await darkReader.outcome(page);
    expect(outcome.kind).toBe("transformed");
    expect(outcome.colors.background).not.toBe("rgb(250, 250, 250)");
  });

  it("is kept out by a page with the lock, which keeps its own colors", async (): Promise<void> => {
    await page.goto(`${origin}/locked`);
    expect(await darkReader.outcome(page)).toEqual({ kind: "locked", colors: { text: "rgb(34, 34, 34)", background: "rgb(250, 250, 250)" } });
  });

  it("waits for a lock that a script adds later", async (): Promise<void> => {
    await page.goto(`${origin}/late`);
    await page.waitForSelector("meta[name='darkreader-lock']", { state: "attached" });
    expect((await darkReader.outcome(page)).kind).toBe("locked");
  });

  it("follows the switch on a page that is already open", async (): Promise<void> => {
    await page.goto(`${origin}/open`);
    expect((await darkReader.outcome(page)).kind).toBe("transformed");
    await darkReader.setEnabled(false);
    expect(await darkReader.outcome(page)).toEqual({ kind: "untouched", colors: { text: "rgb(34, 34, 34)", background: "rgb(250, 250, 250)" } });
    await darkReader.setEnabled(true);
    expect((await darkReader.outcome(page)).kind).toBe("transformed");
  });
});

describe("a page the extension cannot reach", (): void => {
  it("is untouched, which is not the same as locked", async (): Promise<void> => {
    await page.goto(`data:text/html,${encodeURIComponent(STYLE)}`);
    expect((await darkReader.outcome(page)).kind).toBe("untouched");
  });
});

describe("when nothing would be tested", (): void => {
  it("fails with an extension that starts and changes no page", async (): Promise<void> => {
    const folder: string = path.join(work, "idle");
    await writeFakeExtension({ name: "Dark Reader", folder });
    await expect(openDarkReader({ ...BROWSER, extensionDir: folder, timeoutMs: 3_000 })).rejects.toThrow("is loaded but does not work here");
  });

  it("fails with another extension, or a folder that holds none", async (): Promise<void> => {
    const folder: string = path.join(work, "other");
    await writeFakeExtension({ name: "Light Writer", folder });
    await expect(openDarkReader({ ...BROWSER, extensionDir: folder })).rejects.toThrow(`holds "Light Writer", not Dark Reader`);
    await expect(openDarkReader({ ...BROWSER, extensionDir: work })).rejects.toThrow("there is no manifest.json");
  });

  it("fails when the archive does not have the checksum it should", async (): Promise<void> => {
    const empty: string = path.join(work, "empty-cache");
    await expect(openDarkReader({ ...BROWSER, cacheDir: empty, release: { ...PINNED_RELEASE, sha256: "0".repeat(64) } })).rejects.toThrow("so it was not used");
    await expect(readFile(path.join(empty, `darkreader-${PINNED_RELEASE.version}-chrome-mv3.zip`))).rejects.toThrow("ENOENT");
  });

  it("says why when the extension never starts", async (): Promise<void> => {
    const folder: string = path.join(work, "asleep");
    await mkdir(folder);
    await writeFile(path.join(folder, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Dark Reader", version: "0.0.1" }));
    await expect(openDarkReader({ ...BROWSER, extensionDir: folder, timeoutMs: 1_500 })).rejects.toThrow("the extension never started");
  });

  it("leaves no browser profile behind", async (): Promise<void> => {
    const before: readonly string[] = (await readdir(tmpdir())).filter((name: string): boolean => /^dark-reader-check-\w{6}$/.test(name));
    const folder: string = path.join(work, "idle");
    await expect(openDarkReader({ ...BROWSER, extensionDir: folder, timeoutMs: 1_000 })).rejects.toThrow();
    const after: readonly string[] = (await readdir(tmpdir())).filter((name: string): boolean => /^dark-reader-check-\w{6}$/.test(name));
    expect(after).toEqual(before);
  });
});
