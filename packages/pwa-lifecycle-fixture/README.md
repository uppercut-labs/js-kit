# @uppercut-labs/pwa-lifecycle-fixture

A small test server that serves version A of an installable web app and then version B, with switches for a broken file, a wrong answer and a cut connection. Playwright helpers beside it tell you whether a new version waited, took over or failed, what is cached, and how often the page reloaded.

Use it to test updates, offline use and stale caches in a real browser.

## Install

```sh
npm install --save-dev @uppercut-labs/pwa-lifecycle-fixture playwright-core
```

It depends on `@uppercut-labs/static-file-server` and nothing else. Playwright is a peer dependency.

## Use

Point it at two builds of your app, or at one build that plays both versions:

```ts
import { checkForUpdate, countLoads, goOffline, openControlled, startPwaSite } from "@uppercut-labs/pwa-lifecycle-fixture";

const site = await startPwaSite({
  first: "a",
  releases: {
    a: { root: "dist" },
    b: { root: "dist", editWorker: (source) => `${source}\n// version b` },
  },
});

const counter = countLoads(page);
await openControlled(page, site.origin);       // a worker answers the page now
const before = counter.loads();

await site.publish("b");
expect(await checkForUpdate(page)).toBe("waiting");
await page.getByRole("button", { name: "Reload now" }).click();
await expect.poll(() => counter.loads()).toBe(before + 1);   // exactly one reload

await goOffline(page.context(), site);
await page.reload();
await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

await site.close();
```

## The server

`startPwaSite(options)` listens on a free port of 127.0.0.1, where browsers allow a service worker without HTTPS.

| Option | Default | Meaning |
| --- | --- | --- |
| `releases` | required | The versions by name. Each has `root` (the built folder) and, if needed, `workerFile` (serve this file as the worker: a recovery worker, or the one users still have) or `editWorker(source)` |
| `first` | required | The version served at the start |
| `workerPath` | `/sw.js` | Where the worker is served |
| `spaFallback` | `false` | Answer an unknown path without a file extension with the index page |
| `cacheControl` | `no-cache` | `(urlPath) => string`. The worker itself is always `no-cache` |
| `before` | none | `(request, response) => boolean`: answer an API call yourself |

| On the site | What it does |
| --- | --- |
| `publish(name)` | Serves another version. Reads its worker again, so a test may rebuild first |
| `release()` | The version being served |
| `answer(path, { status, body?, contentType?, headers? })` | Answers one path with this until `restore(path)`; `restore()` clears them all |
| `disconnect()`, `reconnect()` | Cuts every connection, open and new |
| `requests(path?)` | What browsers asked for: `{ method, path, headers, wasRefused }` |
| `origin`, `close()` | The address, and the end |

`publish` throws when the new version's worker is byte for byte the one already served, because no browser would see an update and the test would prove nothing. To test that very mistake, new files behind an unchanged worker, pass `{ allowSameWorker: true }`.

## The helpers

| Function | Returns |
| --- | --- |
| `openControlled(page, url, timeoutMs?)` | Opens the address and waits until a worker answers the page's requests. Throws when none does in time |
| `checkForUpdate(page)` | Asks for an update now and says how it ended (below) |
| `readWorker(page)` | `{ isControlled, isWaiting, activeState }` |
| `cachedEntries(page)` | `{ cacheName, url }` for everything in Cache Storage |
| `cachedText(page, path, cacheName?)` | The cached text, or null |
| `countLoads(page)` | `{ loads(), stop() }`: whole-page loads from now on |
| `goOffline(context, site)`, `goOnline(context, site)` | Takes the browser and the server offline together |

| `checkForUpdate` says | Means |
| --- | --- |
| `no-update` | The worker is the one the browser already has |
| `waiting` | The new version is installed and waits for the page |
| `active` | The new version took over |
| `install-failed` | A new version was found and gave up, for example over a file that answered 503. The old one stays |
| `check-failed` | The worker's script could not be fetched |
| `page-reloaded` | The page went away while asking, which a worker that reloads its pages causes |

## Limits

- `goOffline` cuts the server as well as the browser because the browser's emulation has been reported to leave a service worker's own requests online. That was not seen in Chromium 156 or 158, where both ways fail alike.
- The browser's HTTP cache still answers while offline. A file you serve as `immutable` can come from there and not from your worker's cache.
- Playwright does not show service workers in WebKit the way it does in Chromium. The helpers ask the page and not Playwright, and are tested in Chromium.
- It does not test installing the app on a phone or a desktop.

## Tests

```sh
npm install && npm test
```

The tests publish two small builds and drive a real browser: the one named by `QA_BROWSER`, else an installed Edge or Chrome, else Playwright's own Chromium. They fail when there is none.

## License

MIT
