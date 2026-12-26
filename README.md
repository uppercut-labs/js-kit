# js-kit

Small, focused JavaScript and TypeScript packages from Uppercut Labs. Every package is at version 1.0.0 or later and published on its own under the `@uppercut-labs` scope on npm.

| Package | What it does |
| --- | --- |
| [`@uppercut-labs/agent-ready-site`](packages/agent-ready-site) | Make a static site readable by agents: per-page head tags and JSON-LD, Markdown copies of every page, `sitemap.xml` and `sitemap.md`, `llms.txt` and `llms-full.txt`, `robots.txt` with a crawler allow policy and its check, and `Link` headers for `_headers` |
| [`@uppercut-labs/android-app-links`](packages/android-app-links) | Serve `assetlinks.json` and a branded sign-in return page for Android App Links from package names and signing fingerprints, as a function from Request to Response |
| [`@uppercut-labs/api-tokens`](packages/api-tokens) | Personal API tokens: make one, show it once, store only its digest, check it, list, expire and revoke, with the table for Postgres, SQLite and Cloudflare D1. Tokens last 365 days or never expire. Web Crypto only |
| [`@uppercut-labs/app-icon-generator`](packages/app-icon-generator) | Build every app icon from one source image: PNG sizes, maskable icons, ICO, ICNS, Android and Linux sets and a web manifest icons array |
| [`@uppercut-labs/app-shell-service-worker`](packages/app-shell-service-worker) | Generate an app-shell service worker script from options: precache list, navigation fallback, cache versioning and update behavior. Function and CLI |
| [`@uppercut-labs/atomic-file`](packages/atomic-file) | Write a file so that a reader or a crash finds the old one or the new one, never half of it: a private temporary file, fsync, rename, retries on Windows and nothing left behind, async and sync. No dependencies |
| [`@uppercut-labs/browser-qa-harness`](packages/browser-qa-harness) | Headless browser QA helpers: serve a folder, launch a muted browser, open pages with error collection, and audit CSS and runtime motion |
| [`@uppercut-labs/canonical-json`](packages/canonical-json) | One JSON text and SHA-256 for a value: RFC 8785 key order and numbers, shared cases with known digests, and an error for anything JSON cannot hold exactly |
| [`@uppercut-labs/dark-reader-check`](packages/dark-reader-check) | Opens your site in Chromium with the real Dark Reader extension: downloads a pinned, checksum-checked release, proves on a plain page that it works, and says whether it changed your page, was locked out, or did nothing |
| [`@uppercut-labs/desktop-installed-check`](packages/desktop-installed-check) | Check an installed desktop app on macOS and Linux through files and its control channel, never through input events: one shell script with seven steps and a Node wrapper that reads the verdict |
| [`@uppercut-labs/desktop-premium-bar`](packages/desktop-premium-bar) | Judge `electron-qa-measurements` results against a premium bar (typing p95 and max, palette open time, focus and recovery) with a `premium-gate` command, plus shared Linux, macOS and Windows packaging templates |
| [`@uppercut-labs/electron-bridge-test-double`](packages/electron-bridge-test-double) | A fake preload bridge for Electron renderers: call log, event emitters, menu hook, fixture selection and safe storage, so the renderer runs in a plain browser |
| [`@uppercut-labs/electron-child-process-runner`](packages/electron-child-process-runner) | Start and stop child tools from a main process: streamed stdout, stderr tail, grace period then kill, process-tree kill and a done promise with exit info |
| [`@uppercut-labs/electron-command-menu`](packages/electron-command-menu) | Build Electron app and dock menus from one command list, route commands to the focused window, sync enabled and checked state from the page, and format and match shortcuts on Windows and macOS |
| [`@uppercut-labs/electron-control-channel`](packages/electron-control-channel) | Let scripts talk to a running Electron app over a named pipe or Unix socket instead of a second instance: launch classification, server and client |
| [`@uppercut-labs/electron-private-memory`](packages/electron-private-memory) | Private memory of a running Electron app over its processes, by each system's definition, against a budget and a ceiling |
| [`@uppercut-labs/electron-qa-measurements`](packages/electron-qa-measurements) | Measure typing latency, command-palette open time, launch marks and kill-and-relaunch recovery of an Electron window, with p50, p95 and max statistics |
| [`@uppercut-labs/env-file`](packages/env-file) | Read named keys from a .env file without ever printing a value: exact rules for quotes, comments and repeated keys, one error that names every missing key, and the environment first |
| [`@uppercut-labs/fgc-data`](packages/fgc-data) | Fighting-game rosters, gameplay summaries, a catalog of games with team-selection schemas, and builder helpers, as typed data. Art attaches through `withArt` |
| [`@uppercut-labs/fixed-window-limit`](packages/fixed-window-limit) | Fixed-window attempt limiter with atomic reservation, fail-closed errors and a fingerprinted subject, with in-memory, Cloudflare D1 and Postgres counter stores |
| [`@uppercut-labs/github-app`](packages/github-app) | Calls GitHub as a GitHub App over fetch and Web Crypto: takes the key file GitHub hands out, caches scoped installation tokens, pages through lists, says when a rate limit ends, and checks webhook signatures |
| [`@uppercut-labs/host-run`](packages/host-run) | Runs a command on another Mac or Linux machine over ssh against the working tree as it is, uncommitted files included: takes a turn in a queue, survives a dropped connection, brings results back and returns the command's own exit code |
| [`@uppercut-labs/http-retry`](packages/http-retry) | A fetch that retries on 429, 5xx and network errors: it waits as long as Retry-After says or backs off, repeats only requests that are safe to repeat, keeps to a total time limit and stops at once when aborted. No dependencies |
| [`@uppercut-labs/live-site-check`](packages/live-site-check) | After a deploy, prove that the live address serves this build: its commit, pages, headers, redirects, assets and real 404s, with no stale cache and no private text. It waits for a deploy, and always stops |
| [`@uppercut-labs/mcp-known-clients`](packages/mcp-known-clients) | Where Claude, Claude Code, ChatGPT, Cursor and VS Code send people back after an MCP sign-in, each with its source and the day it was read, and the checks that tell a real client from one that only uses its name |
| [`@uppercut-labs/model-prices`](packages/model-prices) | Token prices of widely used language models, each with the vendor's page and the day it was read, a cost function that refuses an unknown model, and a check that fails when a price is too old |
| [`@uppercut-labs/npm-tarball-check`](packages/npm-tarball-check) | Pack an npm package, install the tarball in an empty project, and check what a user gets: its files, every export at run time and to the type checker, and its commands. Works the same with npm 10, 11 and 12 |
| [`@uppercut-labs/page-gates`](packages/page-gates) | Checks a rendered page through the Playwright page you already have: sideways overflow, cut-off text, text and tap target size, contrast and visible focus in each theme, raw machine text, and empty or error states that never showed. Returns findings with a selector and a reason, and fails a page that never rendered |
| [`@uppercut-labs/picture-baselines`](packages/picture-baselines) | Compares a folder of PNG pictures with the kept ones: says which changed and where, which are new, missing or another size, draws the difference in red, and accepts new pictures only when told to |
| [`@uppercut-labs/postgres-migrations`](packages/postgres-migrations) | Applies a folder of numbered .sql files to Postgres once each, under a lock, one transaction per file, and refuses when an applied file was edited or is gone. Runs over node-postgres, Neon's serverless driver and PGlite, and keeps using the record table a database already has |
| [`@uppercut-labs/pwa-lifecycle-fixture`](packages/pwa-lifecycle-fixture) | A small server that serves version A of an installable web app and then version B, with switches for a broken file, a wrong answer and a cut connection, plus Playwright helpers to test updates, offline use and stale caches |
| [`@uppercut-labs/range-response`](packages/range-response) | Answer HTTP range requests from an R2 object, a file, a fetched response or bytes in memory: 206, 416, 304, If-Range, suffix ranges and HEAD, streamed, on Cloudflare Workers and Node. No dependencies |
| [`@uppercut-labs/react-modal-dialog`](packages/react-modal-dialog) | Accessible React modal dialog with focus trap, scroll lock, focus restore and Escape or backdrop close, unstyled by default |
| [`@uppercut-labs/react-pwa-install-and-update`](packages/react-pwa-install-and-update) | React hooks for PWAs: capture the install prompt, track standalone mode, register a service worker, and detect and apply updates |
| [`@uppercut-labs/read-body-with-size-limit`](packages/read-body-with-size-limit) | Read a fetch Request or Response body as bytes, text or JSON without buffering more than a byte limit |
| [`@uppercut-labs/review-page`](packages/review-page) | Phone-friendly review pages from a JSON manifest: media cards with approve or needs-changes verdicts, notes and questions, served on loopback with an API that saves answers to JSON files |
| [`@uppercut-labs/run-receipt`](packages/run-receipt) | One JSON record of a run and a checker for it: the commit, whether the tree had changes and which, tool versions, and every input and output with its SHA-256 |
| [`@uppercut-labs/sealed-value`](packages/sealed-value) | Encrypt a small secret for storage with AES-256-GCM as one string that names its key, can expire and opens only for the purpose it was sealed for, with key rotation and a way to open values older code stored. Web Crypto only, for Node and Cloudflare Workers |
| [`@uppercut-labs/security-headers`](packages/security-headers) | Build Content-Security-Policy strings from directive maps, derive per-route policies, set the usual security headers on a Response and edit Cloudflare Pages `_headers` files |
| [`@uppercut-labs/signed-webhooks`](packages/signed-webhooks) | Sign and verify webhooks with HMAC-SHA256: timestamp tolerance, constant-time checks, `Stripe-Signature` headers, a fixed-order event envelope and delivery receipt dedupe, on Web Crypto |
| [`@uppercut-labs/sqlite-schema-ladder`](packages/sqlite-schema-ladder) | Brings an app's own SQLite file up to its newest schema by PRAGMA user_version, all steps in one transaction, and refuses a file from a newer build or from another app without touching it |
| [`@uppercut-labs/static-file-server`](packages/static-file-server) | Dependency-free Node static file server with a path-traversal guard, MIME map, range requests and optional SPA fallback |
| [`@uppercut-labs/stripe-rest`](packages/stripe-rest) | The small part of the Stripe v1 API that Workers call over fetch: nested form encoding, a pinned version, idempotency keys, a timeout, paging, typed errors that keep Stripe's text out of logs, and signed webhook events |
| [`@uppercut-labs/test-d1`](packages/test-d1) | A Cloudflare D1 binding for tests with a folder of migrations in it: a fast one over node:sqlite and a true one in workerd through Miniflare, held to the same behaviour by one suite |
| [`@uppercut-labs/test-oidc-issuer`](packages/test-oidc-issuer) | An OpenID Connect provider for tests, behind a fetch function or on a local port: discovery, JWKS, the code flow with PKCE and client secrets checked, and userinfo. A test can ask for a wrong audience, an expired token, a stranger's signature or a rotated key |
| [`@uppercut-labs/test-postgres`](packages/test-postgres) | A throwaway Postgres for tests from whatever the machine has: a local Postgres server, PGlite, or a server you name. Each test gets its own database with the migrations already in it, and a stand-in answers Neon's HTTP driver from it |
| [`@uppercut-labs/third-party-notices`](packages/third-party-notices) | Write the third-party notices file an app ships from the npm packages in its bundle, its Rust crates and hand-written entries, and fail when the committed file is out of date |
| [`@uppercut-labs/transactional-email`](packages/transactional-email) | Send transactional email through the Resend REST API with fetch only: message validation, an idempotency key, a timeout, errors that never echo the provider response, and a mock capture for tests |
| [`@uppercut-labs/typescript-config`](packages/typescript-config) | Strict tsconfig presets for Node programs, published Node libraries, browser apps and Cloudflare Workers, on one shared set of safety flags |
| [`@uppercut-labs/webhook-notifier`](packages/webhook-notifier) | Post to Discord and Slack webhooks with 429 handling (Retry-After, Discord `retry_after`, jitter), no-ping defaults and URL redaction; the retry loop is exported for any `fetch` client |

Game development packages, `@uppercut-labs/fgc-data` among them, live in [game-kit](https://github.com/uppercut-labs/game-kit). They keep their npm names, so installing them is unchanged.

## Working in this repo

```sh
npm install
npm run check   # build every package, then run all tests; needs a browser and Postgres for some of them
```

Each package lives in `packages/<name>` with its own `package.json`, `README.md` and tests in `test/`. Packages have no runtime dependencies on each other unless their README says so.

See [RELEASING.md](RELEASING.md) for how a version is published.

## License

MIT
