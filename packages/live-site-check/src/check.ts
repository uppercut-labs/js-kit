import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { addressOfFile, servedFiles } from "./build-files.js";
import { type BuildMarker, type PageCheck, parseOrigin, type SiteConfig } from "./config.js";
import { canonicalLink, hasNoindex, isSitemapIndex, markdownLinks, pageAssets, sitemapAddresses, stylesheetAssets } from "./html.js";
import { NoAnswerError, type Requester, SiteRequester, type SiteResponse } from "./requester.js";

export type SiteFinding = {
  /** The path on the site. */
  readonly path: string;
  readonly message: string;
};

export type CheckSiteOptions = {
  /** Replaces the config's `url`, for a preview or a local server. */
  readonly url?: string;
  /** The commit or version that must be live. Needed when the config has `build`. */
  readonly expected?: string;
  /** How long to wait for that build. Five minutes when left out. */
  readonly waitMs?: number;
  /** How long the checks may take after that. Ten minutes when left out. */
  readonly checkMs?: number;
  /** The folder that `sameAs` and `files` start from. The current one when left out. */
  readonly folder?: string;
  /** Told once for each different answer while waiting. */
  readonly onWait?: (message: string) => void;
};

export type SiteReport = {
  readonly url: string;
  /** The commit or version the site gave, once it matched. */
  readonly live: string | undefined;
  readonly requests: number;
  /** How many addresses were checked, assets and links included. */
  readonly addresses: number;
  readonly findings: readonly SiteFinding[];
};

const CONCURRENCY: number = 8;
const POLL_MS: number = 3_000;
/** A new build reaches a host's machines one after another, so one right answer is not enough. */
const SETTLED_ANSWERS: number = 3;
const SETTLE_MS: number = 500;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const LONGEST_REDIRECT_CHAIN: number = 3;
/** Values that a host makes up for each request, or that say nothing about the site. */
const HOST_HEADERS: ReadonlySet<string> = new Set(["report-to", "nel", "cf-ray", "etag", "alt-svc", "x-vercel-id", "server-timing"]);

function freshPath(path: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}live-site-check=${crypto.randomUUID()}`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A field of an answer, or undefined when the answer has none. `a.b` is the field b inside a. */
function fieldOf(answer: unknown, field: string): unknown {
  return field
    .split(".")
    .reduce(
      (value: unknown, key: string): unknown =>
        typeof value === "object" && value !== null ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined,
      answer,
    );
}

/** Whether a site's own word for its build is the expected one. Seven or more digits stand for the whole commit. */
export function isExpectedBuild(served: string, expected: string): boolean {
  const [left, right]: readonly [string, string] = [served.toLowerCase(), expected.toLowerCase()];
  if (left === right) return true;
  const areCommits: boolean = /^[0-9a-f]{7,40}$/.test(left) && /^[0-9a-f]{7,40}$/.test(right);
  return areCommits && (left.startsWith(right) || right.startsWith(left));
}

type MarkerAnswer = {
  readonly value: string | undefined;
  readonly isDirty: boolean;
  /** What to say about an answer that is not the expected build. */
  readonly message: string;
  /** Waiting longer will not change it. */
  readonly isFinal: boolean;
};

async function readMarker(requester: Requester, path: string, field: string): Promise<MarkerAnswer> {
  function without(message: string, isFinal: boolean = false): MarkerAnswer {
    return { value: undefined, isDirty: false, message, isFinal };
  }
  let response: SiteResponse;
  try {
    response = await requester.getAgain(path);
  } catch (error: unknown) {
    if (error instanceof NoAnswerError) return without(error.message);
    throw error;
  }
  if (response.status === 401 || response.status === 403) {
    return without(`answers ${response.status}, so the site asks for a sign-in. Check a public address, or send a bypass header with requestHeaders`, true);
  }
  if (response.status !== 200) return without(`answers ${response.status}`);
  const answer: unknown = parseJson(response.text);
  const value: unknown = fieldOf(answer, field);
  if (typeof value !== "string" && typeof value !== "number") return without(`answers with no "${field}" in it`);
  return { value: String(value), isDirty: fieldOf(answer, "dirty") === true, message: `serves ${value}`, isFinal: false };
}

/** Waits until the site says it serves the expected build, several times in a row. */
async function waitForBuild(
  requester: Requester,
  { path, field = "commit" }: BuildMarker,
  expected: string,
  deadline: number,
  onWait: (message: string) => void,
): Promise<readonly SiteFinding[]> {
  let matches: number = 0;
  let told: string = "";
  for (;;) {
    // A query of its own gets past a cache that would repeat an old answer.
    const answer: MarkerAnswer = await readMarker(requester, freshPath(path), field);
    const isLive: boolean = answer.value !== undefined && isExpectedBuild(answer.value, expected);
    if (isLive && answer.isDirty) {
      return [{ path, message: `serves ${answer.value}, but built from a checkout with changes that no commit has` }];
    }
    matches = isLive ? matches + 1 : 0;
    if (matches === SETTLED_ANSWERS) break;
    const pause: number = isLive ? SETTLE_MS : POLL_MS;
    if (answer.isFinal || Date.now() + pause > deadline) {
      const reason: string = isLive ? "has not settled: it still gives different builds" : answer.message;
      return [{ path, message: `${reason.replace(/\.$/, "")}. ${expected} is not live` }];
    }
    if (!isLive && answer.message !== told) {
      told = answer.message;
      onWait(`${path} ${answer.message}, waiting for ${expected}`);
    }
    await delay(pause);
  }
  // What a visitor asks for has no such query, and a cache may still hold the old answer for it.
  const plain: MarkerAnswer = await readMarker(requester, path, field);
  if (plain.value !== undefined && isExpectedBuild(plain.value, expected)) return [];
  return [{ path, message: `a cache still holds the old answer: it ${plain.message} to visitors, and ${expected} only when asked past the cache` }];
}

function hasText(text: string, wanted: string | RegExp): boolean {
  // A pattern with the g or y flag remembers where it stopped, and would miss text on every second use.
  return typeof wanted === "string" ? text.includes(wanted) : new RegExp(wanted.source, wanted.flags.replace(/[gy]/g, "")).test(text);
}

function isHtml(response: SiteResponse): boolean {
  return /^(?:text\/html|application\/xhtml\+xml)/.test(response.type);
}

/** The type a browser insists on, or the plain fact that a page is not what the address promises. */
function assetTypeProblem(path: string, response: SiteResponse): string | undefined {
  const file: string = path.replace(/[?#].*$/, "");
  if (/\.m?js$/.test(file) && !/javascript/.test(response.type)) return `is served as ${response.type || "no type"}, so no browser runs it`;
  if (/\.css$/.test(file) && !/^text\/css/.test(response.type)) return `is served as ${response.type || "no type"}, so no browser applies it`;
  if (/\.\w+$/.test(file) && !/\.x?html?$/.test(file) && isHtml(response)) return "is served as a web page. The file is missing and the host answers with a page instead";
  return undefined;
}

/** One run of every check in a config. */
class SiteCheck {
  private readonly config: SiteConfig;
  private readonly origin: string;
  private readonly canonicalOrigin: string;
  private readonly folder: string;
  private readonly requester: Requester;
  private readonly findings: SiteFinding[];
  private readonly checked: Set<string>;
  private readonly assets: Set<string>;
  private unasked: number;

  constructor(config: SiteConfig, origin: string, folder: string, requester: Requester) {
    this.config = config;
    this.origin = origin;
    this.canonicalOrigin = parseOrigin(config.canonicalUrl ?? config.url);
    this.folder = folder;
    this.requester = requester;
    this.findings = [];
    this.checked = new Set<string>();
    this.assets = new Set<string>();
    this.unasked = 0;
  }

  async run(): Promise<{ readonly addresses: number; readonly findings: readonly SiteFinding[] }> {
    await this.each(this.config.pages ?? [], (page: PageCheck): Promise<void> => this.checkPage(page));
    if (this.config.files !== undefined) await this.checkFiles(this.config.files.folder, this.config.files.include);
    for (const sitemap of this.config.sitemaps ?? []) await this.checkSitemap(sitemap, 0);
    for (const list of this.config.linkLists ?? []) await this.checkLinkList(list);
    await this.checkMissing();
    await this.checkAssets();
    if (this.unasked > 0) this.report("/", `was not checked to the end: the time ran out with ${this.unasked} addresses left`);
    return { addresses: this.checked.size, findings: this.findings };
  }

  private report(path: string, message: string): void {
    if (!this.findings.some((known: SiteFinding): boolean => known.path === path && known.message === message)) this.findings.push({ path, message });
  }

  /** Runs a check for each item, a few at a time. */
  private async each<Item>(items: readonly Item[], check: (item: Item) => Promise<void>): Promise<void> {
    let next: number = 0;
    const work: () => Promise<void> = async (): Promise<void> => {
      for (;;) {
        const index: number = next;
        next += 1;
        const item: Item | undefined = items[index];
        if (index >= items.length || item === undefined) return;
        await check(item);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, work));
  }

  /** Fetches a path and applies what holds for every answer. Undefined when there was no answer, which is reported. */
  private async fetch(path: string): Promise<SiteResponse | undefined> {
    const isFirst: boolean = !this.checked.has(path);
    this.checked.add(path);
    try {
      const response: SiteResponse = await this.requester.get(path);
      if (isFirst) this.scan(path, response);
      return response;
    } catch (error: unknown) {
      if (!(error instanceof NoAnswerError)) throw error;
      if (error.kind === "out-of-time") this.unasked += 1;
      else this.report(path, error.message);
      return undefined;
    }
  }

  private scan(path: string, response: SiteResponse): void {
    const headers: string = [...response.headers]
      .filter(([name]: [string, string]): boolean => !HOST_HEADERS.has(name))
      .map(([name, value]: [string, string]): string => `${name}: ${value}`)
      .join("\n");
    for (const [name, pattern] of Object.entries(this.config.privateText ?? {})) {
      // The text itself is not printed: a build log is one more place it should not be.
      if (hasText(response.text, pattern)) this.report(path, `holds private text (${name})`);
      if (hasText(headers, pattern)) this.report(path, `has private text in its headers (${name})`);
    }
    if (response.status !== 200) return;
    const isStylesheet: boolean = /^text\/css/.test(response.type);
    const addresses: readonly string[] = isHtml(response) ? pageAssets(response.text) : isStylesheet ? stylesheetAssets(response.text) : [];
    for (const address of addresses) {
      const own: string | undefined = this.ownPath(address, path);
      if (own !== undefined) this.assets.add(own);
    }
  }

  /** The path of an address on this site, or undefined for another site's. The site's public address counts as this one. */
  private ownPath(address: string, from: string = "/"): string | undefined {
    if (!URL.canParse(address, this.origin + from)) return undefined;
    const url: URL = new URL(address, this.origin + from);
    return url.origin === this.origin || url.origin === this.canonicalOrigin ? url.pathname + url.search : undefined;
  }

  private async checkPage(page: PageCheck): Promise<void> {
    const response: SiteResponse | undefined = await this.fetch(page.path);
    if (response === undefined) return;
    if (page.redirectsTo !== undefined) this.checkRedirect(page.path, response, page.redirectsTo, page.status);
    else if (response.status !== (page.status ?? 200)) {
      this.report(page.path, `answers ${response.status}, not ${page.status ?? 200}${this.whereTo(response)}`);
      return;
    }
    if (page.type !== undefined && !response.type.toLowerCase().startsWith(page.type.toLowerCase())) {
      this.report(page.path, `is served as ${response.type || "no type"}, not ${page.type}`);
    }
    for (const [name, wanted] of Object.entries(page.headers ?? {})) this.checkHeader(page.path, response, name, wanted);
    for (const wanted of page.contains ?? []) if (!hasText(response.text, wanted)) this.report(page.path, `does not hold ${String(wanted)}`);
    for (const unwanted of page.lacks ?? []) if (hasText(response.text, unwanted)) this.report(page.path, `holds ${String(unwanted)}`);
    if (page.sameAs !== undefined) this.compareBytes(page.path, response, page.sameAs);
    if (response.status === 200 && page.checkCache !== false) await this.checkCache(page.path, response);
  }

  private whereTo(response: SiteResponse): string {
    const location: string | null = response.headers.get("location");
    return location === null ? "" : `. It leads to ${location}`;
  }

  private checkRedirect(path: string, response: SiteResponse, target: string, status: number | undefined): void {
    const isRight: boolean = status === undefined ? REDIRECTS.has(response.status) : response.status === status;
    if (!isRight) {
      this.report(path, `answers ${response.status}, not ${status ?? "a redirect"}`);
      return;
    }
    const location: string = response.headers.get("location") ?? "";
    const isSame: boolean =
      URL.canParse(location, this.origin + path) &&
      [this.origin, this.canonicalOrigin].some(
        (base: string): boolean => new URL(location, this.origin + path).href === new URL(target, base).href,
      );
    if (!isSame) this.report(path, `redirects to ${location || "nowhere"}, not ${target}`);
  }

  private checkHeader(path: string, response: SiteResponse, name: string, wanted: string | RegExp | null): void {
    const value: string | null = response.headers.get(name);
    if (wanted === null) {
      if (value !== null) this.report(path, `has the header ${name}, which must not be there`);
    } else if (value === null) this.report(path, `has no ${name} header`);
    else if (typeof wanted === "string" ? value !== wanted : !hasText(value, wanted)) this.report(path, `has ${name}: ${value}, not ${String(wanted)}`);
  }

  private compareBytes(path: string, response: SiteResponse, file: string): void {
    const built: Uint8Array = readFileSync(resolve(this.folder, file));
    if (Buffer.compare(built, response.bytes) !== 0) {
      this.report(path, `is not the same as ${file.replaceAll("\\", "/")} from this build (${response.bytes.length} bytes served, ${built.length} built)`);
    }
  }

  /**
   * Compares what visitors get with a copy asked for past the cache. Two such copies that agree with each other and not with
   * the visitor's mean the cache is out of date; two that differ mean the page changes by itself, which proves nothing.
   */
  private async checkCache(path: string, response: SiteResponse): Promise<void> {
    try {
      const fresh: SiteResponse = await this.requester.getAgain(freshPath(path));
      if (fresh.status !== 200 || Buffer.compare(fresh.bytes, response.bytes) === 0) return;
      const second: SiteResponse = await this.requester.getAgain(freshPath(path));
      const visitor: SiteResponse = await this.requester.getAgain(path);
      const isStale: boolean = Buffer.compare(fresh.bytes, second.bytes) === 0 && Buffer.compare(visitor.bytes, response.bytes) === 0;
      if (isStale) this.report(path, "is out of date in a cache: visitors get an older page than a request that goes past it");
    } catch (error: unknown) {
      // The page itself was checked. A site that cannot answer a second time shows up in the other requests.
      if (!(error instanceof NoAnswerError)) throw error;
    }
  }

  /** Follows a host's own tidy redirects, such as /about to /about/, and gives the address that answers. */
  private async follow(path: string): Promise<{ readonly path: string; readonly response: SiteResponse } | undefined> {
    let current: string = path;
    for (let step: number = 0; step <= LONGEST_REDIRECT_CHAIN; step += 1) {
      const response: SiteResponse | undefined = await this.fetch(current);
      if (response === undefined) return undefined;
      const next: string | undefined = REDIRECTS.has(response.status) ? this.ownPath(response.headers.get("location") ?? "", current) : undefined;
      if (next === undefined) return { path: current, response };
      current = next;
    }
    this.report(path, `redirects more than ${LONGEST_REDIRECT_CHAIN} times`);
    return undefined;
  }

  private async checkFiles(folder: string, include: ((path: string) => boolean) | undefined): Promise<void> {
    const files: readonly string[] = servedFiles(resolve(this.folder, folder)).filter((file: string): boolean => include?.(file) ?? true);
    if (files.length === 0) throw new Error(`${folder} holds no file to compare`);
    await this.each(files, async (file: string): Promise<void> => {
      const path: string = addressOfFile(file);
      const answer: { readonly path: string; readonly response: SiteResponse } | undefined = await this.follow(path);
      if (answer === undefined) return;
      const { response }: { readonly response: SiteResponse } = answer;
      if (response.status !== 200) this.report(path, `answers ${response.status} for ${file} of this build${this.whereTo(response)}`);
      else this.compareBytes(path, response, join(folder, file));
    });
  }

  private async checkSitemap(path: string, depth: number): Promise<void> {
    const response: SiteResponse | undefined = await this.fetch(path);
    if (response === undefined) return;
    if (response.status !== 200) {
      this.report(path, `answers ${response.status}, not 200`);
      return;
    }
    const addresses: readonly string[] = sitemapAddresses(response.text);
    if (addresses.length === 0) this.report(path, "lists no addresses");
    const own: readonly string[] = addresses.flatMap((address: string): readonly string[] => {
      const page: string | undefined = URL.canParse(address) ? this.ownPath(address) : undefined;
      if (page === undefined) this.report(path, `lists ${address}, which is not on ${this.canonicalOrigin}`);
      return page === undefined ? [] : [page];
    });
    if (isSitemapIndex(response.text)) {
      if (depth > 0) this.report(path, "is an index inside another index, which search engines do not read");
      else for (const each of own) await this.checkSitemap(each, depth + 1);
      return;
    }
    await this.each(own, (page: string): Promise<void> => this.checkSitemapPage(page));
  }

  private async checkSitemapPage(path: string): Promise<void> {
    const response: SiteResponse | undefined = await this.fetch(path);
    if (response === undefined) return;
    if (response.status !== 200) {
      this.report(path, `is in the sitemap and answers ${response.status}${this.whereTo(response)}`);
      return;
    }
    if (!isHtml(response)) return;
    const canonical: string | undefined = canonicalLink(response.text);
    if (canonical !== undefined && canonical !== this.canonicalOrigin + path) this.report(path, `is in the sitemap, and its canonical link names ${canonical}`);
    // A preview is meant to stay out of search engines.
    const isPublic: boolean = this.origin === this.canonicalOrigin;
    if (isPublic && (hasNoindex(response.text) || /noindex|none/i.test(response.headers.get("x-robots-tag") ?? ""))) {
      this.report(path, "is in the sitemap and tells search engines to leave it out");
    }
  }

  private async checkLinkList(path: string): Promise<void> {
    const response: SiteResponse | undefined = await this.fetch(path);
    if (response === undefined) return;
    if (response.status !== 200 || isHtml(response)) {
      this.report(path, response.status === 200 ? "is served as a web page, not as text" : `answers ${response.status}, not 200`);
      return;
    }
    const own: readonly string[] = markdownLinks(response.text).flatMap((address: string): readonly string[] => {
      const linked: string | undefined = this.ownPath(address, path);
      return linked === undefined ? [] : [linked];
    });
    if (own.length === 0) this.report(path, "links to nothing on this site");
    await this.each([...new Set(own)], async (linked: string): Promise<void> => {
      const target: SiteResponse | undefined = await this.fetch(linked);
      if (target !== undefined && target.status !== 200) this.report(linked, `is linked from ${path} and answers ${target.status}${this.whereTo(target)}`);
    });
  }

  private async checkMissing(): Promise<void> {
    if (this.config.missing === undefined) return;
    const { paths, contains }: NonNullable<SiteConfig["missing"]> = this.config.missing;
    await this.each([`/live-site-check-${crypto.randomUUID()}`, ...paths], async (path: string): Promise<void> => {
      const response: SiteResponse | undefined = await this.fetch(path);
      if (response === undefined) return;
      if (response.status !== 404 && response.status !== 410) this.report(path, `answers ${response.status}, not 404${this.whereTo(response)}`);
      else if (contains !== undefined && !response.text.includes(contains)) this.report(path, "is a 404 without the site's own not-found page");
    });
  }

  /** Every asset the pages asked for, and then what the stylesheets among them ask for. */
  private async checkAssets(): Promise<void> {
    let done: Set<string> = new Set<string>();
    for (;;) {
      const waiting: readonly string[] = [...this.assets].filter((path: string): boolean => !done.has(path));
      if (waiting.length === 0) return;
      await this.each(waiting, async (path: string): Promise<void> => {
        done.add(path);
        const answer: { readonly path: string; readonly response: SiteResponse } | undefined = await this.follow(path);
        // One that leads to another site is that site's to serve.
        if (answer === undefined || REDIRECTS.has(answer.response.status)) return;
        const { status }: SiteResponse = answer.response;
        const problem: string | undefined = status === 200 ? assetTypeProblem(path, answer.response) : `is used by a page and answers ${status}`;
        if (problem !== undefined) this.report(path, problem);
      });
    }
  }
}

/** Waits for a build to be live, then checks the whole site. Nothing it asks for changes the site: every request is a GET. */
export async function checkSite(config: SiteConfig, options: CheckSiteOptions = {}): Promise<SiteReport> {
  const origin: string = parseOrigin(options.url ?? config.url);
  const { expected, waitMs = 5 * 60_000, checkMs = 10 * 60_000, folder = ".", onWait = (): void => undefined }: CheckSiteOptions = options;
  if (config.build !== undefined && expected === undefined) throw new Error("The config has a build address, so the expected commit or version is needed");
  if (config.build === undefined && expected !== undefined) throw new Error("There is an expected build, but the config has no build address to read it from");
  const limits: { readonly headers: Readonly<Record<string, string>>; readonly timeoutMs: number; readonly maxBytes: number } = {
    headers: config.requestHeaders ?? {},
    timeoutMs: config.requestTimeoutMs ?? 15_000,
    maxBytes: config.maxBytes ?? 20_000_000,
  };
  let waiting: SiteRequester = new SiteRequester({ origin, ...limits, deadline: Date.now() + waitMs + limits.timeoutMs });
  if (config.build !== undefined && expected !== undefined) {
    const findings: readonly SiteFinding[] = await waitForBuild(waiting, config.build, expected, Date.now() + waitMs, onWait);
    // The rest would be about another build.
    if (findings.length > 0) return { url: origin, live: undefined, requests: waiting.requestCount(), addresses: 1, findings };
  }
  let requester: SiteRequester = new SiteRequester({ origin, ...limits, deadline: Date.now() + checkMs });
  let check: SiteCheck = new SiteCheck(config, origin, folder, requester);
  const { addresses, findings }: { readonly addresses: number; readonly findings: readonly SiteFinding[] } = await check.run();
  return { url: origin, live: expected, requests: waiting.requestCount() + requester.requestCount(), addresses: addresses + (config.build === undefined ? 0 : 1), findings };
}
