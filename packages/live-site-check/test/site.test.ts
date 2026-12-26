import type { IncomingMessage, ServerResponse } from "node:http";
import { afterAll, describe, expect, it } from "vitest";
import { checkSite, type SiteConfig, type SiteReport } from "../src/index.ts";
import { type Answer, cleanUp, createFolder, type Handler, siteOf, startServer, type TestServer } from "./server.ts";

afterAll(cleanUp);

const COMMIT: string = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3";
const OLD: string = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";

type Rest = Omit<SiteConfig, "url">;

async function check(handler: Handler, config: Rest, more: Parameters<typeof checkSite>[1] = {}): Promise<SiteReport & { readonly asked: readonly string[] }> {
  const { url, requests }: TestServer = await startServer(handler);
  return { ...(await checkSite({ url, ...config }, more)), asked: requests };
}

/** The findings of a run, a line each, without the server's own port. */
function lines({ findings, url }: SiteReport): readonly string[] {
  return findings.map(({ path, message }: SiteReport["findings"][number]): string => `${path} ${message}`.replaceAll(url, "SITE"));
}

function stamp(commit: string, more: Readonly<Record<string, unknown>> = {}): Answer {
  return { body: JSON.stringify({ commit, ...more }) };
}

describe("which build is live", (): void => {
  const build: Rest = { build: { path: "/deploy.json" } };

  it("waits for a deploy to land, and checks nothing before it has", async (): Promise<void> => {
    let polls: number = 0;
    let waited: string[] = [];
    const report: Awaited<ReturnType<typeof check>> = await check(
      (path: string): Answer => {
        if (path !== "/deploy.json") return { body: polls > 2 ? "new" : "too early" };
        polls += 1;
        return polls === 1 ? { status: 404 } : stamp(polls === 2 ? OLD : COMMIT);
      },
      { ...build, pages: [{ path: "/", contains: ["new"] }] },
      { expected: COMMIT, onWait: (message: string): void => void waited.push(message) },
    );
    expect(lines(report)).toEqual([]);
    expect(report.live).toBe(COMMIT);
    expect(waited).toEqual([`/deploy.json answers 404, waiting for ${COMMIT}`, `/deploy.json serves ${OLD}, waiting for ${COMMIT}`]);
  });

  it("gives up on a build that never lands, says what is live, and asks for no page", async (): Promise<void> => {
    const started: number = Date.now();
    const report: Awaited<ReturnType<typeof check>> = await check(siteOf({ "/deploy.json": stamp(OLD) }), { ...build, pages: [{ path: "/" }] }, { expected: COMMIT, waitMs: 4_000 });
    expect(lines(report)).toEqual([`/deploy.json serves ${OLD}. ${COMMIT} is not live`]);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(report.asked.every((path: string): boolean => path.startsWith("/deploy.json?"))).toBe(true);
  });

  it("does not trust one right answer while other machines still serve the old build", async (): Promise<void> => {
    let polls: number = 0;
    const report: SiteReport = await check(
      (): Answer => {
        polls += 1;
        return stamp(polls % 2 === 0 ? OLD : COMMIT);
      },
      build,
      { expected: COMMIT, waitMs: 5_000 },
    );
    expect(report.findings).toHaveLength(1);
    expect(lines(report)[0]).toContain(`${COMMIT} is not live`);
  });

  it("finds a cache that repeats the old answer to visitors", async (): Promise<void> => {
    const report: SiteReport = await check((_path: string, request: IncomingMessage): Answer => stamp(request.url?.includes("?") === true ? COMMIT : OLD), build, { expected: COMMIT });
    expect(lines(report)).toEqual([`/deploy.json a cache still holds the old answer: it serves ${OLD} to visitors, and ${COMMIT} only when asked past the cache`]);
  });

  it("refuses a build from a checkout with uncommitted changes", async (): Promise<void> => {
    const report: SiteReport = await check(siteOf({ "/deploy.json": stamp(COMMIT, { dirty: true }) }), build, { expected: COMMIT });
    expect(lines(report)).toEqual([`/deploy.json serves ${COMMIT}, but built from a checkout with changes that no commit has`]);
  });

  it("does not wait at a site that asks for a sign-in", async (): Promise<void> => {
    const report: SiteReport = await check((): Answer => ({ status: 401 }), build, { expected: COMMIT });
    expect(report.requests).toBe(1);
    expect(lines(report)[0]).toContain("answers 401, so the site asks for a sign-in");
  });

  it("reads a version, a nested field and a short commit", async (): Promise<void> => {
    const health: Handler = siteOf({ "/health.json": { body: JSON.stringify({ version: "2.10.1", source: { commit: COMMIT.slice(0, 7) } }) } });
    expect((await check(health, { build: { path: "/health.json", field: "version" } }, { expected: "2.10.1" })).findings).toEqual([]);
    expect((await check(health, { build: { path: "/health.json", field: "source.commit" } }, { expected: COMMIT })).findings).toEqual([]);
    const other: SiteReport = await check(health, { build: { path: "/health.json", field: "version" } }, { expected: "2.10.10", waitMs: 0 });
    expect(lines(other)).toEqual(["/health.json serves 2.10.1. 2.10.10 is not live"]);
    const gone: SiteReport = await check(health, { build: { path: "/health.json", field: "gone.commit" } }, { expected: COMMIT, waitMs: 0 });
    expect(lines(gone)[0]).toContain('answers with no "gone.commit" in it');
  });
});

describe("pages", (): void => {
  it("reports the status, type, text, headers and bytes that are not as written", async (): Promise<void> => {
    const folder: string = createFolder({ "dist/a.txt": "built", "dist/same.txt": "same" });
    const headers: Readonly<Record<string, string>> = { "x-frame-options": "DENY", "x-powered-by": "Something", "cache-control": "max-age=0" };
    const report: SiteReport = await check(
      siteOf({ "/": { body: "<p>Hello draft</p>", headers }, "/a.txt": { body: "served" }, "/same.txt": { body: "same" }, "/gone": { status: 410 } }),
      {
        pages: [
          {
            path: "/",
            type: "text/plain",
            contains: ["Goodbye", /Hello/g, /Hello/g],
            lacks: [/draft/],
            headers: { "X-Frame-Options": "DENY", "cache-control": /immutable/, "content-security-policy": /./, "x-powered-by": null },
          },
          { path: "/a.txt", sameAs: "dist/a.txt" },
          { path: "/same.txt", sameAs: "dist/same.txt", type: "text/plain" },
          { path: "/gone", status: 410 },
          { path: "/other" },
        ],
      },
      { folder },
    );
    expect(lines(report).toSorted()).toEqual([
      "/ does not hold Goodbye",
      "/ has cache-control: max-age=0, not /immutable/",
      "/ has no content-security-policy header",
      "/ has the header x-powered-by, which must not be there",
      "/ holds /draft/",
      "/ is served as text/html; charset=utf-8, not text/plain",
      "/a.txt is not the same as dist/a.txt from this build (6 bytes served, 5 built)",
      "/other answers 404, not 200",
    ]);
  });

  it("checks where a redirect leads, and never follows it off the site", async (): Promise<void> => {
    let isVisited: boolean = false;
    const { url: elsewhere }: TestServer = await startServer((): Answer => {
      isVisited = true;
      return {};
    });
    function to(location: string, status: number = 308): Answer {
      return { status, headers: { location } };
    }
    const report: SiteReport = await check(
      siteOf({ "/a": to("/b/"), "/c": to("https://example.org/b/"), "/d": to("/z", 302), "/e": to(elsewhere), "/f": {}, "/g": to("/b/", 302), "/h": to(`${elsewhere}/x`) }),
      {
        canonicalUrl: "https://example.org",
        pages: [
          { path: "/a", redirectsTo: "/b/" },
          { path: "/c", redirectsTo: "/b/" },
          { path: "/d", redirectsTo: "/b/" },
          { path: "/e" },
          { path: "/f", redirectsTo: "/b/" },
          { path: "/g", redirectsTo: "/b/", status: 308 },
          { path: "/h", redirectsTo: `${elsewhere}/x` },
        ],
      },
    );
    expect(lines(report).toSorted()).toEqual([
      "/d redirects to /z, not /b/",
      `/e answers 308, not 200. It leads to ${elsewhere}`,
      "/f answers 200, not a redirect",
      "/g answers 302, not 308",
    ]);
    expect(isVisited).toBe(false);
  });

  it("tells a stale cache from a page that changes by itself", async (): Promise<void> => {
    let count: number = 0;
    const report: SiteReport = await check(
      (path: string, request: IncomingMessage): Answer => {
        count += 1;
        const isFresh: boolean = request.url?.includes("?") === true;
        if (path === "/stale") return { body: isFresh ? "new page" : "old page" };
        return { body: path === "/clock" ? `request ${count}` : "same" };
      },
      { pages: [{ path: "/stale" }, { path: "/clock" }, { path: "/same" }] },
    );
    expect(lines(report)).toEqual(["/stale is out of date in a cache: visitors get an older page than a request that goes past it"]);
  });
});

describe("assets", (): void => {
  it("fetches what pages and stylesheets use, and notices a page served in place of a script", async (): Promise<void> => {
    const page: string = `<!doctype html>
<!-- <script src="/commented.js"></script> -->
<script>const markup = '<img src="/not-real.png">';</script>
<script type=module src=/app.js></script>
<script src="/gone.js"></script>
<link rel="stylesheet" href='/site.css?v=1&amp;x=2'><link rel="prev" href="/not-an-asset">
<img alt="a > b" src="/moved.svg"><img src="https://other.example/x.png"><img src="data:image/png;base64,AA==">
<script src="https://example.org/absolute.js"></script>`;
    const known: Readonly<Record<string, Answer>> = {
      "/": { body: page },
      "/app.js": { body: "1" },
      "/site.css": { body: '/* url(/old.png) */ @import "./more.css"; a { background: url(/missing.png) } b { background: url("data:x") }' },
      "/more.css": { body: '@font-face { src: url("fonts/a.woff2") }' },
      "/fonts/a.woff2": { body: "font" },
      "/moved.svg": { status: 301, headers: { location: "/new.svg" } },
      "/new.svg": { body: "<svg/>" },
      "/absolute.js": { body: "1", headers: { "content-type": "text/plain" } },
      "/missing.png": { status: 404 },
    };
    // Like a host with a single-page fallback: an unknown address gets the home page with a 200.
    const report: Awaited<ReturnType<typeof check>> = await check((path: string): Answer => known[path] ?? { body: page, headers: { "content-type": "text/html" } }, {
      canonicalUrl: "https://example.org",
      pages: [{ path: "/" }],
    });
    expect(lines(report).toSorted()).toEqual([
      "/absolute.js is served as text/plain, so no browser runs it",
      "/gone.js is served as text/html, so no browser runs it",
      "/missing.png is used by a page and answers 404",
    ]);
    expect(report.asked).toContain("/fonts/a.woff2");
    expect(report.asked).toContain("/site.css?v=1&x=2");
    for (const never of ["/commented.js", "/not-real.png", "/not-an-asset", "/old.png"]) expect(report.asked).not.toContain(never);
  });
});

describe("the whole build", (): void => {
  const built: Readonly<Record<string, string>> = {
    "dist/index.html": "home",
    "dist/about/index.html": "about",
    "dist/plain.html": "plain",
    "dist/assets/a b.txt": "text",
    "dist/_headers": "/*",
    "dist/404.html": "none",
  };

  it("is compared file by file, through the host's own redirects", async (): Promise<void> => {
    const folder: string = createFolder(built);
    const site: Readonly<Record<string, Answer>> = {
      "/": { body: "home" },
      "/about/": { status: 308, headers: { location: "/about" } },
      "/about": { body: "about" },
      "/plain": { body: "plain" },
      "/assets/a%20b.txt": { body: "text" },
    };
    const report: SiteReport = await check(siteOf(site), { files: { folder: "dist" } }, { folder });
    expect(lines(report)).toEqual([]);
    expect(report.addresses).toBe(5);
    const old: SiteReport = await check(siteOf({ ...site, "/plain": { body: "plaim" }, "/assets/a%20b.txt": { status: 404 } }), { files: { folder: "dist" } }, { folder });
    expect(lines(old).toSorted()).toEqual([
      "/assets/a%20b.txt answers 404 for assets/a b.txt of this build",
      "/plain is not the same as dist/plain.html from this build (5 bytes served, 5 built)",
    ]);
  });

  it("cannot be an empty folder, and stops at a redirect loop", async (): Promise<void> => {
    const folder: string = createFolder(built);
    await expect(check(siteOf({}), { files: { folder: "dist", include: (): boolean => false } }, { folder })).rejects.toThrow("dist holds no file to compare");
    const loop: SiteReport = await check(
      (path: string): Answer => ({ status: 308, headers: { location: `${path}x` } }),
      { files: { folder: "dist", include: (path: string): boolean => path === "plain.html" } },
      { folder },
    );
    expect(lines(loop)).toEqual(["/plain redirects more than 3 times"]);
  });
});

describe("sitemaps, link lists and missing pages", (): void => {
  function sitemap(...paths: readonly string[]): string {
    return `<urlset>${paths.map((path: string): string => `<url><loc>https://example.org${path}</loc></url>`).join("")}</urlset>`;
  }

  it("fetches every address a sitemap names, on the site that is checked", async (): Promise<void> => {
    const report: SiteReport = await check(
      siteOf({
        "/sitemap.xml": { body: "<sitemapindex><sitemap><loc>https://example.org/pages.xml</loc></sitemap><sitemap><loc>https://example.org/empty.xml</loc></sitemap></sitemapindex>" },
        "/pages.xml": { body: `${sitemap("/", "/moved", "/gone", "/wrong", "/search?a=1&amp;b=2")}<url><loc>https://elsewhere.example/</loc></url>` },
        "/empty.xml": { body: "<urlset></urlset>" },
        "/": { body: '<link href="https://example.org/" rel="canonical">' },
        "/moved": { status: 301, headers: { location: "/" } },
        "/wrong": { body: '<link rel="canonical" href="https://example.org/">' },
        "/search": { body: "results" },
      }),
      { canonicalUrl: "https://example.org", sitemaps: ["/sitemap.xml"] },
    );
    expect(lines(report).toSorted()).toEqual([
      "/empty.xml lists no addresses",
      "/gone is in the sitemap and answers 404",
      "/moved is in the sitemap and answers 301. It leads to /",
      "/pages.xml lists https://elsewhere.example/, which is not on https://example.org",
      "/wrong is in the sitemap, and its canonical link names https://example.org/",
    ]);
  });

  it("reports a page that is hidden from search engines, but not on a preview", async (): Promise<void> => {
    let url: string = "";
    const handler: Handler = (path: string): Answer => {
      if (path === "/sitemap.xml") return { body: `<urlset><loc>${url}/a</loc><loc>${url}/b</loc></urlset>` };
      return path === "/a" ? { body: '<meta content="noindex, follow" name="ROBOTS">' } : { headers: { "x-robots-tag": "noindex" } };
    };
    const server: TestServer = await startServer(handler);
    url = server.url;
    const live: SiteReport = await checkSite({ url, sitemaps: ["/sitemap.xml"] });
    expect(lines(live).toSorted()).toEqual(["/a is in the sitemap and tells search engines to leave it out", "/b is in the sitemap and tells search engines to leave it out"]);
    url = "https://example.org";
    expect((await checkSite({ url, sitemaps: ["/sitemap.xml"] }, { url: server.url })).findings).toEqual([]);
  });

  it("follows every link of a link list to this site", async (): Promise<void> => {
    const list: string = "[One](https://example.org/one.txt) [Two](/two.txt \"Title\") <https://example.org/three.txt> [Out](https://elsewhere.example/)";
    const report: SiteReport = await check(siteOf({ "/llms.txt": { body: list }, "/one.txt": {}, "/page": {}, "/none.txt": { body: "no links" } }), {
      canonicalUrl: "https://example.org",
      linkLists: ["/llms.txt", "/page", "/none.txt"],
    });
    expect(lines(report).toSorted()).toEqual([
      "/none.txt links to nothing on this site",
      "/page is served as a web page, not as text",
      "/three.txt is linked from /llms.txt and answers 404",
      "/two.txt is linked from /llms.txt and answers 404",
    ]);
  });

  it("wants a real 404, also for an address nobody listed", async (): Promise<void> => {
    const soft: SiteReport = await check((path: string): Answer => (path === "/old" ? { status: 404, body: "nginx" } : { body: "home" }), {
      missing: { paths: ["/old", "/.env"], contains: "Not found" },
    });
    expect(lines(soft).map((line: string): string => line.replace(/check-[\w-]+/, "check-ID")).toSorted()).toEqual([
      "/.env answers 200, not 404",
      "/live-site-check-ID answers 200, not 404",
      "/old is a 404 without the site's own not-found page",
    ]);
    expect((await check(siteOf({}), { missing: { paths: ["/old"], contains: "Not found" } })).findings).toEqual([]);
  });
});

describe("private text", (): void => {
  it("is found in pages, assets and headers, and never printed", async (): Promise<void> => {
    const secret: string = "/Users/someone/project";
    const report: SiteReport = await check(
      siteOf({
        "/": { body: '<script src="/a.js"></script>', headers: { "x-built-in": secret } },
        "/a.js": { body: `//# sourceRoot=${secret}` },
        "/b": { body: secret },
        "/c": { headers: { "cf-ray": secret } },
      }),
      { privateText: { "home folder": /\/Users\/\w+/g }, pages: [{ path: "/" }, { path: "/b" }, { path: "/c" }] },
    );
    expect(lines(report).toSorted()).toEqual(["/ has private text in its headers (home folder)", "/a.js holds private text (home folder)", "/b holds private text (home folder)"]);
    expect(JSON.stringify(report)).not.toContain("someone");
  });
});

describe("a server in trouble", (): void => {
  function flaky(failures: number, fail: (response: ServerResponse) => Answer | undefined): Handler {
    let seen: number = 0;
    return (_path: string, _request: IncomingMessage, response: ServerResponse): Answer | undefined => {
      seen += 1;
      return seen <= failures ? fail(response) : { body: "fine" };
    };
  }
  const page: Rest = { pages: [{ path: "/", checkCache: false }], requestTimeoutMs: 400 };

  it.each<readonly [string, (response: ServerResponse) => Answer | undefined, string]>([
    ["drops the connection", (response: ServerResponse): undefined => void response.destroy(), "/ could not be fetched: other side closed"],
    ["answers 503", (): Answer => ({ status: 503, headers: { "retry-after": "1" } }), "/ answers 503, not 200"],
    ["never answers", (): undefined => undefined, "/ did not answer in 0.4 seconds"],
    [
      "stops in the middle of a body",
      (response: ServerResponse): undefined => {
        response.writeHead(200, { "content-length": "100" });
        response.write("half", (): void => void response.destroy());
      },
      "/ could not be fetched: other side closed",
    ],
  ])("is asked three times when it %s, and then reported", async (_case: string, fail: (response: ServerResponse) => Answer | undefined, message: string): Promise<void> => {
    expect((await check(flaky(2, fail), page)).findings).toEqual([]);
    const report: SiteReport = await check(flaky(99, fail), page);
    expect(lines(report)).toEqual([message]);
    expect(report.requests).toBe(3);
  });

  it("cannot hold the check with a slow drip, or fill the memory", async (): Promise<void> => {
    const drip: Handler = (_path: string, _request: IncomingMessage, response: ServerResponse): undefined => {
      response.writeHead(200, { "content-type": "text/plain" });
      const timer: NodeJS.Timeout = setInterval((): void => void response.write("x"), 50);
      response.on("close", (): void => clearInterval(timer));
    };
    expect(lines(await check(drip, page))).toEqual(["/ did not answer in 0.4 seconds"]);
    const large: Awaited<ReturnType<typeof check>> = await check((): Answer => ({ body: "x".repeat(5_000) }), { ...page, maxBytes: 4_000 });
    expect(lines(large)).toEqual(["/ is larger than 4000 bytes"]);
    expect(large.asked).toHaveLength(1);
  });

  it("does not keep the check past its own time", async (): Promise<void> => {
    const started: number = Date.now();
    const pages: Rest["pages"] = Array.from({ length: 40 }, (_unused: unknown, index: number): { readonly path: string } => ({ path: `/${index}` }));
    const report: SiteReport = await check((): undefined => undefined, { pages, requestTimeoutMs: 1_000 }, { checkMs: 1_500 });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(lines(report).at(-1)).toMatch(/^\/ was not checked to the end: the time ran out with \d+ addresses left$/);
  });

  it("sends the request headers to the site, and nothing to a host nobody named", async (): Promise<void> => {
    let seen: unknown[] = [];
    await check(
      (_path: string, request: IncomingMessage): Answer => {
        seen.push(request.headers["x-bypass"], request.method);
        return {};
      },
      { requestHeaders: { "x-bypass": "token" }, pages: [{ path: "/", checkCache: false }] },
    );
    expect(seen).toEqual(["token", "GET"]);
  });
});
