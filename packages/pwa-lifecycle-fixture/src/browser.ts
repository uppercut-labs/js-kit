import type { BrowserContext, Page } from "playwright-core";
import type { PwaSite } from "./site.js";

/** What the page's service worker is doing. */
export type WorkerStatus = {
  /** Whether a worker answers this page's requests. */
  readonly isControlled: boolean;
  /** A new version is installed and waits for the page to let it take over. */
  readonly isWaiting: boolean;
  readonly activeState: string | null;
};

/**
 * How asking for an update ended. `no-update`: the worker is the one the browser has. `waiting`: a new one
 * is installed and waits. `active`: a new one took over. `install-failed`: a new one was found and gave up,
 * so the old one stays. `check-failed`: the worker's script could not be fetched. `page-reloaded`: the page
 * went away while asking, which a worker that reloads its pages causes.
 */
export type UpdateOutcome = "no-update" | "waiting" | "active" | "install-failed" | "check-failed" | "page-reloaded";

export type CachedEntry = {
  readonly cacheName: string;
  readonly url: string;
};

export interface LoadCounter {
  /** Whole-page loads since the counter started. */
  loads(): number;
  stop(): void;
}

const DEFAULT_TIMEOUT_MS: number = 20_000;

/** Opens an address and waits until a service worker answers the page's requests, loading it a second time when the worker does not claim it. */
export async function openControlled(page: Page, url: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<void> {
  await page.goto(url);
  const isReady: boolean = await page.evaluate(async (limitMs: number): Promise<boolean> => {
    const late: Promise<boolean> = new Promise<boolean>((resolve: (isReady: boolean) => void): void => { setTimeout((): void => resolve(false), limitMs); });
    return await Promise.race([navigator.serviceWorker.ready.then((): boolean => true), late]);
  }, timeoutMs);
  if (!isReady) throw new Error(`pwa-lifecycle-fixture: ${url} had no active service worker after ${timeoutMs} ms`);
  if (!(await readWorker(page)).isControlled) await page.reload();
  await page.waitForFunction((): boolean => navigator.serviceWorker.controller !== null, null, { timeout: timeoutMs });
}

export async function readWorker(page: Page): Promise<WorkerStatus> {
  return await page.evaluate(async (): Promise<WorkerStatus> => {
    const registration: ServiceWorkerRegistration | undefined = await navigator.serviceWorker.getRegistration();
    return { isControlled: navigator.serviceWorker.controller !== null, isWaiting: Boolean(registration?.waiting), activeState: registration?.active?.state ?? null };
  });
}

/** Asks the browser to look for a new worker now, and waits until it is known how that ended. */
export async function checkForUpdate(page: Page): Promise<UpdateOutcome> {
  try {
    return await page.evaluate(async (): Promise<UpdateOutcome> => {
      const registration: ServiceWorkerRegistration | undefined = await navigator.serviceWorker.getRegistration();
      if (registration === undefined) throw new Error("pwa-lifecycle-fixture: this page has no service worker to update");
      const known: readonly (ServiceWorker | null)[] = [registration.active, registration.waiting];
      let found: ServiceWorker | null = null;
      registration.addEventListener("updatefound", (): void => { found = registration.installing; }, { once: true });
      try {
        await registration.update();
      } catch {
        return "check-failed";
      }
      // The event may come a moment after update() is done.
      await new Promise<void>((resolve: () => void): void => { setTimeout(resolve, 100); });
      const next: ServiceWorker | null = found ?? registration.installing ?? registration.waiting ?? registration.active;
      if (next === null || known.includes(next)) return "no-update";
      for (;;) {
        if (next.state === "redundant") return "install-failed";
        if (next.state === "activated") return "active";
        if (next.state === "installed") {
          // A worker that calls skipWaiting is installed only for an instant.
          await new Promise<void>((resolve: () => void): void => { setTimeout(resolve, 300); });
          if (registration.waiting === next) return "waiting";
          continue;
        }
        await new Promise<void>((resolve: () => void): void => { next.addEventListener("statechange", (): void => resolve(), { once: true }); });
      }
    });
  } catch (error) {
    if (error instanceof Error && /context was destroyed|because of a navigation|Frame was detached/i.test(error.message)) return "page-reloaded";
    throw error;
  }
}

/** Everything in Cache Storage, whichever cache it is in. */
export async function cachedEntries(page: Page): Promise<readonly CachedEntry[]> {
  return await page.evaluate(async (): Promise<readonly CachedEntry[]> => {
    let entries: CachedEntry[] = [];
    for (const cacheName of await caches.keys()) {
      const cache: Cache = await caches.open(cacheName);
      for (const request of await cache.keys()) entries.push({ cacheName, url: request.url });
    }
    return entries;
  });
}

/** The text a cache holds for a path, or null when no cache has it. */
export async function cachedText(page: Page, urlPath: string, cacheName?: string): Promise<string | null> {
  return await page.evaluate(async ([wanted, name]: readonly [string, string | undefined]): Promise<string | null> => {
    const hit: Response | undefined = await caches.match(wanted, { ignoreSearch: true, ...(name === undefined ? {} : { cacheName: name }) });
    return hit ? await hit.text() : null;
  }, [urlPath, cacheName] as const);
}

/** Counts whole-page loads, so "it reloaded exactly once" is measured. Start it before the first `goto`. */
export function countLoads(page: Page): LoadCounter {
  let count: number = 0;
  const add: () => void = (): void => { count += 1; };
  page.on("domcontentloaded", add);
  return { loads: (): number => count, stop: (): void => { page.off("domcontentloaded", add); } };
}

/**
 * Takes the browser and the server offline together. The browser's emulation has been seen to leave a
 * service worker's own requests online; with the server cut off as well, nothing can answer them.
 */
export async function goOffline<Name extends string>(context: BrowserContext, site: PwaSite<Name>): Promise<void> {
  site.disconnect();
  await context.setOffline(true);
}

export async function goOnline<Name extends string>(context: BrowserContext, site: PwaSite<Name>): Promise<void> {
  site.reconnect();
  await context.setOffline(false);
}
