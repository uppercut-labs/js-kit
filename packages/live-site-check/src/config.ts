/** Text that must never reach a visitor, by a name that is safe to print. */
export type PrivateText = Readonly<Record<string, RegExp>>;

export type BuildMarker = {
  /** An address that says which build is live, such as `/deploy.json` or `/health`. It must answer with JSON. */
  readonly path: string;
  /** The field that holds the commit or version. `commit` when left out; `a.b` reads a nested one. */
  readonly field?: string;
};

export type PageCheck = {
  readonly path: string;
  /** 200 when left out, or any redirect status when `redirectsTo` is given. */
  readonly status?: number;
  /** The start of the content type, such as `text/html`. */
  readonly type?: string;
  /** Where the page redirects to: a path on this site, or a whole address elsewhere. */
  readonly redirectsTo?: string;
  /** Response headers by name. Text must be equal; a pattern must match; null means the header must not be there. */
  readonly headers?: Readonly<Record<string, string | RegExp | null>>;
  readonly contains?: readonly (string | RegExp)[];
  readonly lacks?: readonly (string | RegExp)[];
  /** A file of the build that must be served byte for byte. */
  readonly sameAs?: string;
  /** Set to false for a page that differs on every request, so that it cannot be compared with a fresh copy. */
  readonly checkCache?: boolean;
};

export type BuildFolder = {
  /** The build output, from the config file's folder. */
  readonly folder: string;
  /** Whether to compare a file, by its path in the folder with forward slashes. Every file when left out. */
  readonly include?: (path: string) => boolean;
};

export type MissingPages = {
  /** Addresses that must answer 404: old pages, source files, a host's own control files. */
  readonly paths: readonly string[];
  /** Text of the site's own not-found page. */
  readonly contains?: string;
};

export type SiteConfig = {
  /** The address to check. The command's own argument replaces it, for a preview. */
  readonly url: string;
  /** The address the pages and the sitemap name, when it is not `url`. */
  readonly canonicalUrl?: string;
  readonly build?: BuildMarker;
  readonly pages?: readonly PageCheck[];
  /** Compare every file of the build with what is served. */
  readonly files?: BuildFolder;
  /** Sitemaps, or sitemap indexes. Every address in them is fetched. */
  readonly sitemaps?: readonly string[];
  /** Text files with Markdown links, such as `/llms.txt`. Every link to this site is fetched. */
  readonly linkLists?: readonly string[];
  readonly missing?: MissingPages;
  readonly privateText?: PrivateText;
  /** Sent with every request, for a preview behind a bypass header. They go to this site only and are never printed. */
  readonly requestHeaders?: Readonly<Record<string, string>>;
  /** One request may take this long. 15 seconds when left out. */
  readonly requestTimeoutMs?: number;
  /** One response may be this long. 20 MB when left out. */
  readonly maxBytes?: number;
};

const CONFIG_KEYS: readonly string[] = [
  "url",
  "canonicalUrl",
  "build",
  "pages",
  "files",
  "sitemaps",
  "linkLists",
  "missing",
  "privateText",
  "requestHeaders",
  "requestTimeoutMs",
  "maxBytes",
];
const PAGE_KEYS: readonly string[] = ["path", "status", "type", "redirectsTo", "headers", "contains", "lacks", "sameAs", "checkCache"];

/** Gives an editor the type of the config. It returns what it was given. */
export function defineSite(config: SiteConfig): SiteConfig {
  return config;
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refuseUnknownKeys(value: object, known: readonly string[], where: string): void {
  const unknown: readonly string[] = Object.keys(value).filter((key: string): boolean => !known.includes(key));
  if (unknown.length > 0) throw new Error(`${where}: unknown ${unknown.join(", ")}. A check under a misspelled name would never run`);
}

/** An address on http or https, without a path, or an Error that says what was given. */
export function parseOrigin(value: string): string {
  if (!URL.canParse(value)) throw new Error(`${value} is not an address. Write it with https://`);
  const url: URL = new URL(value);
  if (!/^https?:$/.test(url.protocol)) throw new Error(`${value} is not an http or https address`);
  if (url.pathname !== "/" || url.search !== "") throw new Error(`${value} has a path. Give the site's address alone`);
  return url.origin;
}

/** Checks a config from a file that no compiler has seen. */
export function parseConfig(value: unknown, source: string): SiteConfig {
  if (!isObject(value)) throw new Error(`${source} must export an object named site`);
  refuseUnknownKeys(value, CONFIG_KEYS, source);
  if (typeof value["url"] !== "string") throw new Error(`${source}: url must be the site's address`);
  // The rest of the shape is the type's job; a config file that wants it checked calls defineSite.
  const config: SiteConfig = value as SiteConfig;
  parseOrigin(config.url);
  if (config.canonicalUrl !== undefined) parseOrigin(config.canonicalUrl);
  for (const page of config.pages ?? []) refuseUnknownKeys(page, PAGE_KEYS, `${source}, page ${page.path}`);
  const paths: readonly string[] = [
    ...(config.build === undefined ? [] : [config.build.path]),
    ...(config.pages ?? []).map(({ path }: PageCheck): string => path),
    ...(config.sitemaps ?? []),
    ...(config.linkLists ?? []),
    ...(config.missing?.paths ?? []),
  ];
  const relative: string | undefined = paths.find((path: string): boolean => typeof path !== "string" || !/^\/(?!\/)/.test(path));
  if (relative !== undefined) throw new Error(`${source}: ${String(relative)} must start with one /`);
  const missingHeader: string | undefined = Object.entries(config.requestHeaders ?? {}).find(
    ([, text]: [string, unknown]): boolean => typeof text !== "string" || text === "",
  )?.[0];
  if (missingHeader !== undefined) throw new Error(`${source}: the request header ${missingHeader} has no value. Is its environment variable set?`);
  if (paths.length === 0 && config.files === undefined) throw new Error(`${source} names nothing to check`);
  return config;
}
