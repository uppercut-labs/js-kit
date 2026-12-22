# @uppercut-labs/js-kit

Every js-kit module for JavaScript and TypeScript in one package. Each module is its own import, so you load only what you use.

```sh
npm install @uppercut-labs/js-kit
```

```ts
import * as signedWebhooks from '@uppercut-labs/js-kit/signed-webhooks';
```

Install the library in the last column only for the modules you use that need one. Each link opens the module's own documentation. It shows the module's separate npm name; from this package, import it as in the table.

<!-- modules: written by tools/build-kit.mjs -->
| Import | What it does | Also install |
| --- | --- | --- |
| [`@uppercut-labs/js-kit/agent-ready-site`](https://github.com/uppercut-labs/js-kit/tree/main/packages/agent-ready-site#readme) | Make a static site readable by agents: per-page head tags and JSON-LD, Markdown copies of every page, sitemap.xml and sitemap.md, llms.txt and llms-full.txt, robots.txt with a crawler allow policy and its check, and Link headers for _headers files. |  |
| [`@uppercut-labs/js-kit/android-app-links`](https://github.com/uppercut-labs/js-kit/tree/main/packages/android-app-links#readme) | Serve Android App Links for a web product: the assetlinks.json Digital Asset Links file from package names and signing fingerprints, and a branded sign-in return page, as a function from Request to Response. |  |
| [`@uppercut-labs/js-kit/app-icon-generator`](https://github.com/uppercut-labs/js-kit/tree/main/packages/app-icon-generator#readme) | Build every app icon from one source image: PNG sizes, maskable icons, ICO, ICNS, Android and Linux sets and a web manifest icons array. | `sharp` |
| [`@uppercut-labs/js-kit/app-shell-service-worker`](https://github.com/uppercut-labs/js-kit/tree/main/packages/app-shell-service-worker#readme) | Generate an app-shell service worker script from options: precache list, navigation fallback, cache versioning and update behavior. Function and CLI. |  |
| [`@uppercut-labs/js-kit/browser-qa-harness`](https://github.com/uppercut-labs/js-kit/tree/main/packages/browser-qa-harness#readme) | Headless browser QA helpers: serve a folder, launch a muted browser, open pages with error collection, and audit CSS and runtime motion. | `playwright-core` |
| [`@uppercut-labs/js-kit/desktop-installed-check`](https://github.com/uppercut-labs/js-kit/tree/main/packages/desktop-installed-check#readme) | Check an installed desktop app on macOS and Linux through files and its control channel, never through input events: one POSIX shell script with seven steps, and a Node wrapper that runs a step and reads its verdict. |  |
| [`@uppercut-labs/js-kit/desktop-premium-bar`](https://github.com/uppercut-labs/js-kit/tree/main/packages/desktop-premium-bar#readme) | Judge @uppercut-labs/electron-qa-measurements results against a premium bar for desktop apps (typing p95 and max, palette open time, focus and recovery checks), plus the shared Linux, macOS and Windows packaging templates. |  |
| [`@uppercut-labs/js-kit/electron-bridge-test-double`](https://github.com/uppercut-labs/js-kit/tree/main/packages/electron-bridge-test-double#readme) | A fake preload bridge for Electron renderers: call log, event emitters, menu hook, fixture selection and safe storage, so the renderer runs in a plain browser. |  |
| [`@uppercut-labs/js-kit/electron-child-process-runner`](https://github.com/uppercut-labs/js-kit/tree/main/packages/electron-child-process-runner#readme) | Start and stop child tools from a main process: streamed stdout, stderr tail, grace period then kill, process-tree kill and a done promise with exit info, and a bounded line reader for its output. |  |
| [`@uppercut-labs/js-kit/electron-command-menu`](https://github.com/uppercut-labs/js-kit/tree/main/packages/electron-command-menu#readme) | Build Electron app and dock menus from one command list, route commands to the focused window, sync enabled and checked state from the page, and format and match shortcuts on Windows and macOS. | `electron` |
| [`@uppercut-labs/js-kit/electron-control-channel`](https://github.com/uppercut-labs/js-kit/tree/main/packages/electron-control-channel#readme) | A control channel between scripts and a running Electron app over a named pipe or Unix socket, so a script never starts a second instance: launch classification, server and client. |  |
| [`@uppercut-labs/js-kit/electron-private-memory`](https://github.com/uppercut-labs/js-kit/tree/main/packages/electron-private-memory#readme) | Private memory of a running Electron app summed over its processes, by each system's definition (private bytes, phys_footprint, anonymous plus swap), with a budget and ceiling verdict. |  |
| [`@uppercut-labs/js-kit/electron-qa-measurements`](https://github.com/uppercut-labs/js-kit/tree/main/packages/electron-qa-measurements#readme) | Measure typing latency, command-palette open time, launch marks and kill-and-relaunch recovery of an Electron window, with p50, p95 and max statistics. | `electron` |
| [`@uppercut-labs/js-kit/fixed-window-limit`](https://github.com/uppercut-labs/js-kit/tree/main/packages/fixed-window-limit#readme) | Fixed-window attempt limiter with atomic reservation, fail-closed errors and pluggable counter stores: in-memory, Cloudflare D1 and Postgres. |  |
| [`@uppercut-labs/js-kit/react-modal-dialog`](https://github.com/uppercut-labs/js-kit/tree/main/packages/react-modal-dialog#readme) | Accessible React modal dialog with focus trap, scroll lock, focus restore and Escape or backdrop close, unstyled by default. | `react`, `react-dom` |
| [`@uppercut-labs/js-kit/react-pwa-install-and-update`](https://github.com/uppercut-labs/js-kit/tree/main/packages/react-pwa-install-and-update#readme) | React hooks for PWAs: capture the install prompt, track standalone mode, register a service worker, and detect and apply updates. | `react` |
| [`@uppercut-labs/js-kit/read-body-with-size-limit`](https://github.com/uppercut-labs/js-kit/tree/main/packages/read-body-with-size-limit#readme) | Read a fetch Request or Response body as bytes, text or JSON without buffering more than a byte limit. |  |
| [`@uppercut-labs/js-kit/review-page`](https://github.com/uppercut-labs/js-kit/tree/main/packages/review-page#readme) | Phone-friendly review pages from a JSON manifest: videos, images, audio, links and files with optional approve or needs-changes verdicts, comments, and numbered questions that carry their own information, videos and images and let the reviewer answer in their own words, saved to JSON files by a small loopback server. |  |
| [`@uppercut-labs/js-kit/security-headers`](https://github.com/uppercut-labs/js-kit/tree/main/packages/security-headers#readme) | Build Content-Security-Policy strings from directive maps, merge policies, set the usual response security headers on a Response, and edit Cloudflare Pages _headers files. No dependencies. |  |
| [`@uppercut-labs/js-kit/signed-webhooks`](https://github.com/uppercut-labs/js-kit/tree/main/packages/signed-webhooks#readme) | Sign and verify webhooks with HMAC-SHA256: timestamped signatures, tolerance windows, constant-time checks, Stripe-Signature headers and delivery receipt dedupe. Web Crypto only. |  |
| [`@uppercut-labs/js-kit/static-file-server`](https://github.com/uppercut-labs/js-kit/tree/main/packages/static-file-server#readme) | Dependency-free Node static file server with a path-traversal guard, MIME map, range requests and optional SPA fallback. |  |
| [`@uppercut-labs/js-kit/transactional-email`](https://github.com/uppercut-labs/js-kit/tree/main/packages/transactional-email#readme) | Send transactional email through the Resend REST API with fetch only: an idempotency key, a timeout, error text that never echoes the provider response, and a mock capture for tests. Runs in Cloudflare Workers, Deno, Bun and Node 18+. |  |
| [`@uppercut-labs/js-kit/webhook-notifier`](https://github.com/uppercut-labs/js-kit/tree/main/packages/webhook-notifier#readme) | Post messages to Discord and Slack webhooks, and any JSON endpoint, with 429 handling: Retry-After, Discord retry_after, jitter and a wait cap. fetch only. |  |
<!-- end of modules -->

## License

MIT
