# @uppercut-labs/live-site-check

Run it after a deploy. It waits until the live address says it serves your commit, then checks pages, headers, redirects, assets, the sitemap and real 404s, and looks for stale caches and private text. It always stops, and it only reads.

When a host builds from Git, nothing on your side knows when the release is live. A check that starts too early passes against the previous one.

## Install

```sh
npm install --save-dev @uppercut-labs/live-site-check
```

Node 22 or later.

## Use

First let the site say which build it is. At the end of your build:

```sh
live-site-check stamp dist/deploy.json
```

```json
{
  "commit": "f84f2bf7de019818544a1468907ea50710097b2b",
  "branch": "main",
  "build": "local"
}
```

The commit comes from Cloudflare Workers Builds, Cloudflare Pages, Vercel or GitHub Actions, and from the checkout anywhere else. A health address that already answers with a commit or a version works as well.

Then write `site-check.config.mjs` beside `package.json`:

```js
export const site = {
  url: "https://example.org",
  build: { path: "/deploy.json" },
  pages: [
    { path: "/", type: "text/html", contains: ["<h1>Home</h1>"] },
    { path: "/old", redirectsTo: "/about/", status: 301 },
    { path: "/assets/app.js", headers: { "cache-control": /immutable/ } },
  ],
  files: { folder: "dist" },
  sitemaps: ["/sitemap.xml"],
  linkLists: ["/llms.txt"],
  missing: { paths: ["/_headers", "/.env"], contains: "<h1>Not found</h1>" },
  privateText: { "home folder": /\/Users\/\w+/ },
};
```

Push, then run it from the commit you pushed:

```sh
npx live-site-check --wait 10m
```

```text
/deploy.json serves 09503c08ef12a929655b2579a18fb618211a8c3c, waiting for f84f2bf7de019818544a1468907ea50710097b2b
https://example.org serves f84f2bf7de019818544a1468907ea50710097b2b, 13 addresses checked, nothing wrong
```

A build that never lands, or a fault, ends with a line for each and exit code 1:

```text
FAIL  /old redirects to /, not /about/
FAIL  /assets/app.js is served as text/html; charset=utf-8, so no browser runs it
```

`live-site-check http://127.0.0.1:8787` checks a local server or a preview with the same config.

## What it checks

| Key | Meaning |
| --- | --- |
| `url`, `canonicalUrl` | The site, and the address its pages and sitemap name when that is another one |
| `build` | `path` of a JSON answer and the `field` in it, `commit` when left out. `source.commit` reads a nested one. A served commit of seven or more digits is enough |
| `pages` | For each `path`: `status`, `type`, `redirectsTo`, `headers`, `contains`, `lacks`, `sameAs` a file of the build, and `checkCache: false` for a page that is never the same twice |
| `files` | Every file of a build folder is served byte for byte. `include` picks some of them |
| `sitemaps` | Every address answers 200, its canonical link agrees, and it is not hidden from search engines |
| `linkLists` | Every Markdown link to this site answers 200 |
| `missing` | Addresses that must answer 404, with the site's own not-found page. One made-up address is always added |
| `privateText` | Patterns that must not be in any page, asset or header, by name |
| `requestHeaders` | Sent with each request, such as a preview's bypass header from an environment variable |
| `requestTimeoutMs`, `maxBytes` | 15 seconds and 20 MB for one answer |

Scripts, stylesheets, icons, pictures and fonts that a page or stylesheet uses are fetched too, without being listed.

| Option | Meaning |
| --- | --- |
| `URL` | Check this address, not the config's |
| `--config FILE` | Another config. `.ts` works where Node runs it |
| `--expect BUILD` | The commit or version that must be live. The checkout's commit when left out |
| `--wait TIME` | How long to wait for it, such as `90s`. 5 minutes when left out |
| `--json` | The report as JSON |

| Exit code | Means |
| --- | --- |
| 0 | The build is live and nothing is wrong |
| 1 | It did not go live in time, or something is wrong |
| 2 | It could not check: a wrong config or argument, or nothing to check |

`checkSite(config, options)` and `deployStamp(environment, folder)` do the same from a script, which can then roll back.

## Rules it keeps

- The new build must answer three times in a row, because machines change over one after another. Until then no page is looked at.
- The build is asked for past the cache, and then once as a visitor would. A cache that still gives visitors the old one is a fault of its own.
- A stamp made from a checkout with uncommitted changes is refused.
- A request that fails, or answers 429, 502, 503 or 504, is tried three times. Every request has a time limit that covers its body, and the whole check has one of 10 minutes.
- Redirects are read, not followed off the site, so request headers never reach another host.
- The private text it finds is not printed, only the name you gave its pattern.
- A 401 or 403 from the build address ends the wait at once. It does not sign in anywhere.
- A misspelled key is an error, so a check cannot be skipped without a word.

## Limits

- It reads HTML and does not run scripts. What a page draws in the browser needs a browser test.
- `files` expects a static host that drops `.html` from addresses. A host that rewrites pages on the way out, for example to hide email addresses, will differ from the build; leave those pages out with `include`.
- It asks from one place. Another region can still have an older copy.

## Tests

```sh
npm install && npm test
```

Local servers misbehave in each way named above: old builds, machines that disagree, stale caches, pages in place of scripts, dropped, slow, endless and cut-off answers. It was also run against a Worker with static assets in `wrangler dev`.

## License

MIT
