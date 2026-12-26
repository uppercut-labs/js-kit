import { writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { cachedEntries, cachedText, checkForUpdate, countLoads, goOffline, goOnline, openControlled, readWorker, startPwaSite } from "../src/index.js";
import type { CachedEntry, LoadCounter, PwaSite, SeenRequest } from "../src/index.js";
import { buildApp } from "./app.js";
import type { BuiltApp } from "./app.js";
import { openBrowser } from "./browser.js";

type VersionName = "a" | "b" | "recovery" | "staleFiles";

/** Takes over at once, clears the app's caches and hands every request back to the network. */
const RECOVERY_WORKER: string = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith("trips")) await caches.delete(name);
  await self.clients.claim();
  for (const client of await self.clients.matchAll({ type: "window" })) client.navigate(client.url);
})()));`;

let browser: Browser;
let app: BuiltApp;
let site: PwaSite<VersionName>;
let context: BrowserContext;
let page: Page;

beforeAll(async (): Promise<void> => {
  browser = await openBrowser();
  app = await buildApp();
  await writeFile(path.join(app.folder, "recovery.js"), RECOVERY_WORKER);
});

afterAll(async (): Promise<void> => {
  await browser.close();
  await app.remove();
});

beforeEach(async (): Promise<void> => {
  site = await startPwaSite<VersionName>({
    first: "a",
    releases: {
      a: { root: app.a },
      b: { root: app.b },
      recovery: { root: app.b, workerFile: path.join(app.folder, "recovery.js") },
      staleFiles: { root: app.b, workerFile: path.join(app.a, "sw.js") },
    },
    before: (request: IncomingMessage, response: ServerResponse): boolean => {
      if (!request.url?.startsWith("/api/")) return false;
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(`{"weather":"sunny"}`);
      return true;
    },
  });
  context = await browser.newContext();
  page = await context.newPage();
});

afterEach(async (): Promise<void> => {
  await context.close();
  await site.close();
});

async function shownVersion(target: Page): Promise<string | null> {
  return await target.locator("#version").textContent();
}

describe("the first visit", (): void => {
  it("ends controlled by the worker, with only the app's own files cached", async (): Promise<void> => {
    await openControlled(page, site.origin);
    expect(await readWorker(page)).toEqual({ isControlled: true, isWaiting: false, activeState: "activated" });
    await page.evaluate(async (): Promise<void> => { await fetch("/api/weather"); });
    expect((await cachedEntries(page)).map((entry: CachedEntry): string => new URL(entry.url).pathname).sort()).toEqual(["/", "/app.js"]);
    expect(await cachedText(page, "/app.js")).toContain("Version a");
    expect(await cachedText(page, "/api/weather")).toBeNull();
  });

  it("fails with the reason when the app never gets a worker", async (): Promise<void> => {
    site.answer("/sw.js", { status: 404 });
    await expect(openControlled(page, site.origin, 500)).rejects.toThrow("had no active service worker after 500 ms");
  });
});

describe("publishing version b", (): void => {
  it("waits, and takes over in exactly one reload when the user says so", async (): Promise<void> => {
    let counter: LoadCounter = countLoads(page);
    await openControlled(page, site.origin);
    const before: number = counter.loads();
    expect(await checkForUpdate(page)).toBe("no-update");
    await site.publish("b");
    expect(site.release()).toBe("b");
    expect(await checkForUpdate(page)).toBe("waiting");
    expect((await readWorker(page)).isWaiting).toBe(true);
    expect(await shownVersion(page)).toBe("Version a");
    expect(counter.loads()).toBe(before);
    await page.locator("#update").click();
    await page.getByText("Version b").waitFor();
    await page.waitForTimeout(1_000);
    expect(counter.loads()).toBe(before + 1);
    expect(new Set((await cachedEntries(page)).map((entry: CachedEntry): string => entry.cacheName))).toEqual(new Set(["trips-b"]));
    counter.stop();
    await page.reload();
    expect(counter.loads()).toBe(before + 1);
  });

  it("leaves a second tab on its version until it is told", async (): Promise<void> => {
    await openControlled(page, site.origin);
    const second: Page = await context.newPage();
    await openControlled(second, site.origin);
    let secondLoads: LoadCounter = countLoads(second);
    await site.publish("b");
    expect(await checkForUpdate(page)).toBe("waiting");
    expect((await readWorker(second)).isWaiting).toBe(true);
    expect(secondLoads.loads()).toBe(0);
    expect(await shownVersion(second)).toBe("Version a");
  });

  it("keeps the old version when one file of the new one cannot be fetched", async (): Promise<void> => {
    await openControlled(page, site.origin);
    await site.publish("b");
    site.answer("/app.js", { status: 503 });
    expect(await checkForUpdate(page)).toBe("install-failed");
    expect(await readWorker(page)).toEqual({ isControlled: true, isWaiting: false, activeState: "activated" });
    expect(await cachedText(page, "/app.js")).toContain("Version a");
    site.restore("/app.js");
    expect(await checkForUpdate(page)).toBe("waiting");
  });

  it("says when the worker's script could not be fetched", async (): Promise<void> => {
    await openControlled(page, site.origin);
    site.answer("/sw.js", { status: 500 });
    expect(await checkForUpdate(page)).toBe("check-failed");
    site.restore();
    expect(await checkForUpdate(page)).toBe("no-update");
  });

  it("serves a recovery worker that clears the caches and reloads the page", async (): Promise<void> => {
    await openControlled(page, site.origin);
    let counter: LoadCounter = countLoads(page);
    await site.publish("recovery");
    expect(["page-reloaded", "active"]).toContain(await checkForUpdate(page));
    await expect.poll((): number => counter.loads()).toBe(1);
    await page.waitForLoadState();
    expect(await cachedEntries(page)).toEqual([]);
    expect(await shownVersion(page)).toBe("Version b");
  });
});

describe("stale caches", (): void => {
  it("refuses to publish a version no browser would notice", async (): Promise<void> => {
    await expect(site.publish("staleFiles")).rejects.toThrow("the same worker as a, byte for byte");
    expect(site.release()).toBe("a");
  });

  it("shows new files hidden behind an unchanged worker", async (): Promise<void> => {
    await openControlled(page, site.origin);
    await site.publish("staleFiles", { allowSameWorker: true });
    expect(await checkForUpdate(page)).toBe("no-update");
    await page.reload();
    expect(await shownVersion(page)).toBe("Version a");
    expect(await (await page.request.get(`${site.origin}/app.js`)).text()).toContain("Version b");
  });

  it("plays two versions of one build with editWorker", async (): Promise<void> => {
    const one: PwaSite<"first" | "second"> = await startPwaSite({
      first: "first",
      releases: { first: { root: app.a }, second: { root: app.a, editWorker: (source: string): string => `${source}\n// second` } },
    });
    await openControlled(page, one.origin);
    await one.publish("second");
    expect(await checkForUpdate(page)).toBe("waiting");
    await one.close();
  });
});

describe("offline", (): void => {
  it("opens the app from its cache, and comes back", async (): Promise<void> => {
    await openControlled(page, site.origin);
    await goOffline(context, site);
    await page.reload();
    expect(await shownVersion(page)).toBe("Version a");
    const isApiReached: boolean = await page.evaluate(async (): Promise<boolean> => fetch("/api/weather").then((): boolean => true, (): boolean => false));
    expect(isApiReached).toBe(false);
    await goOnline(context, site);
    expect(await page.evaluate(async (): Promise<number> => (await fetch("/api/weather")).status)).toBe(200);
  });

  it("cuts off a browser that still believes it is online", async (): Promise<void> => {
    await openControlled(page, site.origin);
    site.disconnect();
    const isApiReached: boolean = await page.evaluate(async (): Promise<boolean> => fetch("/api/weather").then((): boolean => true, (): boolean => false));
    expect(isApiReached).toBe(false);
    expect(site.requests("/api/weather").at(-1)?.wasRefused).toBe(true);
  });

  it("fails an app whose worker only passes requests on, because the worker is cut off too", async (): Promise<void> => {
    const passing: string = `self.addEventListener("install", () => self.skipWaiting()); self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim())); self.addEventListener("fetch", (event) => event.respondWith(fetch(event.request)));`;
    const online: PwaSite<"a"> = await startPwaSite({ first: "a", releases: { a: { root: app.a, editWorker: (): string => passing } } });
    await openControlled(page, online.origin);
    await goOffline(context, online);
    await expect(page.reload()).rejects.toThrow();
    await online.close();
  });
});

describe("the server", (): void => {
  it("answers planned paths, falls back to the app for client routes, and records what it was asked", async (): Promise<void> => {
    const routed: PwaSite<"a"> = await startPwaSite({ first: "a", releases: { a: { root: app.a } }, spaFallback: true, cacheControl: (urlPath: string): string => urlPath === "/app.js" ? "public, max-age=31536000, immutable" : "no-store" });
    expect(await (await fetch(`${routed.origin}/trips/12`)).text()).toContain("<h1>Trips</h1>");
    expect((await fetch(`${routed.origin}/app.js`)).headers.get("cache-control")).toContain("immutable");
    expect((await fetch(`${routed.origin}/sw.js`)).headers.get("cache-control")).toBe("no-cache");
    expect((await fetch(`${routed.origin}/missing.js`)).status).toBe(404);
    routed.answer("/lyrics.json", { status: 200, body: `{"revision":"A"}`, contentType: "application/json", headers: { etag: `"A"` } });
    const planned: Response = await fetch(`${routed.origin}/lyrics.json?x=1`, { headers: { "if-none-match": `"old"` } });
    expect([planned.headers.get("etag"), await planned.text()]).toEqual([`"A"`, `{"revision":"A"}`]);
    expect(routed.requests("/lyrics.json").map((request: SeenRequest): string | undefined => request.headers["if-none-match"])).toEqual([`"old"`]);
    routed.disconnect();
    await expect(fetch(`${routed.origin}/`)).rejects.toThrow();
    routed.reconnect();
    expect((await fetch(`${routed.origin}/`)).status).toBe(200);
    await routed.close();
    await expect(fetch(`${routed.origin}/`)).rejects.toThrow();
  });

  it("refuses a version without an index page, without a worker, or with an unknown name", async (): Promise<void> => {
    await expect(startPwaSite({ first: "a", releases: { a: { root: app.folder } } })).rejects.toThrow("version a has no index.html");
    await expect(startPwaSite({ first: "a", releases: { a: { root: app.a } }, workerPath: "/service-worker.js" })).rejects.toThrow("ENOENT");
    await expect(site.publish("c" as VersionName)).rejects.toThrow("no version called c");
  });
});
