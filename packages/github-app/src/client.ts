import { GitHubError } from "./errors.js";
import type { GitHubErrorKind } from "./errors.js";
import { importAppKey, signAppJwt } from "./key.js";
import { rateLimitEnd } from "./rate-limit.js";
import { checkScope, isGrantAsAsked, scopeBody } from "./scope.js";
import type { TokenScope } from "./scope.js";
import { isObject, textField } from "./values.js";
import type { GitHubObject } from "./values.js";

export type GitHubAppOptions = {
  /** The App's client id or its numeric id. */
  readonly appId: string;
  /** The key file GitHub hands out (PKCS#1), or the same key as PKCS#8. */
  readonly privateKey: string;
  /** GitHub refuses calls without one. Your project's name. */
  readonly userAgent: string;
  /** Sent as `X-GitHub-Api-Version`. Default `2026-03-10`. */
  readonly apiVersion?: string | undefined;
  /** For one request, its answer's body included. Default 15 000. */
  readonly timeoutMs?: number | undefined;
  /** Where to send requests instead of GitHub, for tests. */
  readonly baseUrl?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly now?: (() => Date) | undefined;
};

export type InstallationToken = {
  readonly token: string;
  readonly expiresAt: Date;
};

export type RequestOptions = {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | undefined;
  readonly body?: unknown;
  /** Ask for a file's own text instead of JSON. */
  readonly isRaw?: boolean | undefined;
};

export type GitHubAnswer = {
  readonly status: number;
  /** Decoded JSON, the text of a raw file, or undefined for an empty answer. */
  readonly data: unknown;
  readonly headers: Headers;
};

export type ListOptions = {
  /** The field that holds the rows, when a page is an object, such as `repositories`. */
  readonly field?: string | undefined;
  /** Fail when `total_count` changes between pages or differs from the rows read. */
  readonly mustBeComplete?: boolean | undefined;
};

export type GraphqlAnswer = {
  readonly data: GitHubObject | undefined;
  readonly errors: readonly GitHubObject[];
};

export interface GitHubCaller {
  request(path: string, options?: RequestOptions): Promise<GitHubAnswer>;
  /** Every row of a list, following GitHub's own links from page to page. */
  list(path: string, options?: ListOptions): AsyncGenerator<unknown, void, undefined>;
}

export interface GitHubInstallation extends GitHubCaller {
  /** The current token, for handing to git or another tool. */
  token(): Promise<InstallationToken>;
  graphql(query: string, variables?: GitHubObject): Promise<GraphqlAnswer>;
}

export interface GitHubApp {
  /** Calls made as the App itself, such as `/app/installations`. */
  readonly asApp: GitHubCaller;
  /** Calls made as one installation, with a token limited to `scope`. */
  installation(installationId: number | string, scope?: TokenScope): GitHubInstallation;
}

type Method = NonNullable<RequestOptions["method"]>;

type Call = {
  readonly method: Method;
  readonly path: string;
  readonly body?: unknown;
  readonly isRaw?: boolean | undefined;
  /** Whether it changes something at GitHub that the caller asked for. */
  readonly isWrite: boolean;
};

type TokenEntry = {
  readonly pending: Promise<InstallationToken>;
  settled: InstallationToken | undefined;
};

const DEFAULT_BASE_URL: string = "https://api.github.com";
const DEFAULT_API_VERSION: string = "2026-03-10";
const DEFAULT_TIMEOUT_MS: number = 15_000;
const LARGEST_PAGE: string = "100";
/** A token is replaced this long before it ends, so a call that starts with it can finish. */
const RENEW_BEFORE_MS: number = 5 * 60_000;
const MAX_REDIRECTS: number = 3;
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];
const PRINTABLE_ASCII: RegExp = /^[\x21-\x7e]+$/;

function checkOptions(options: GitHubAppOptions): void {
  if (!/^[A-Za-z0-9._-]+$/.test(options.appId)) throw new TypeError("appId must be the App's client id or numeric id");
  if (options.userAgent.trim() === "") throw new TypeError("userAgent must not be empty");
  if (options.apiVersion !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(options.apiVersion)) {
    throw new TypeError("apiVersion must be a date such as 2026-03-10");
  }
  if (options.timeoutMs !== undefined && !(Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0)) {
    throw new TypeError("timeoutMs must be a whole number of milliseconds above 0");
  }
}

function parseBaseUrl(text: string): string {
  const url: URL = new URL(text);
  const isPrivate: boolean = url.protocol === "https:" || LOOPBACK_HOSTS.includes(url.hostname);
  if (!isPrivate) throw new TypeError("baseUrl must be https, or a server on this machine");
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** The address of an API path. A path that a URL parser would read as another one is refused. */
function apiUrl(baseUrl: string, path: string): URL {
  const pathname: string = path.split("?", 1)[0] ?? "";
  const url: URL | null = path.startsWith("/") ? URL.parse(`${baseUrl}${path}`) : null;
  const isPlain: boolean = url !== null && `${url.origin}${url.pathname}` === `${baseUrl}${pathname}` && url.hash === "";
  if (url === null || !isPlain || pathname.slice(1).split("/").includes("")) {
    throw new TypeError(`Not a GitHub API path, or a part of it is not percent-encoded: ${JSON.stringify(path)}`);
  }
  return url;
}

function installationPath(installationId: number | string): string {
  if (!/^[1-9]\d*$/.test(String(installationId))) throw new TypeError("installationId must be a number above 0");
  return `/app/installations/${installationId}/access_tokens`;
}

function refusalKind(status: number): GitHubErrorKind {
  if (status === 401) return "authentication";
  if (status === 403) return "permission";
  if (status === 404 || status === 410) return "not-found";
  if (status === 409) return "conflict";
  if (status >= 300 && status < 400) return "redirect";
  return status < 500 ? "invalid-request" : "server";
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

function failure(call: Call, kind: GitHubErrorKind, response?: Response, more: { readonly cause?: unknown; readonly message?: string | undefined; readonly retryAt?: Date } = {}): GitHubError {
  const status: number | undefined = response?.status;
  const isAnswered: boolean = status !== undefined && status >= 300 && status < 500;
  return new GitHubError({
    kind,
    method: call.method,
    path: call.path,
    status,
    requestId: response?.headers.get("x-github-request-id") ?? undefined,
    retryAt: more.retryAt,
    isOutcomeUnknown: call.isWrite && !isAnswered,
    providerMessage: more.message,
    cause: more.cause,
  });
}

function nextLink(headers: Headers): string | undefined {
  for (const [, url, parameters] of (headers.get("link") ?? "").matchAll(/<([^>]+)>([^<]*)/g)) {
    if (/;\s*rel="next"/.test(parameters ?? "")) return url;
  }
  return undefined;
}

function decodeBody(call: Call, response: Response, text: string): unknown {
  if (call.isRaw === true && response.ok) return text;
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // A refusal still has its status. A success that is not JSON has no result.
    if (response.ok) throw failure(call, "unreadable-response", response);
    return undefined;
  }
}

function requireRows(call: Call, answer: GitHubAnswer, field: string | undefined): readonly unknown[] {
  const rows: unknown = field === undefined ? answer.data : isObject(answer.data) && answer.data[field];
  if (!Array.isArray(rows)) throw new TypeError(`${call.path} did not answer with a list${field === undefined ? "" : ` in ${field}`}`);
  return rows;
}

/** Calls to GitHub as a GitHub App, for Cloudflare Workers and Node 22 or later. */
export function createGitHubApp(options: GitHubAppOptions): GitHubApp {
  checkOptions(options);
  const baseUrl: string = parseBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  const timeoutMs: number = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now: () => Date = options.now ?? ((): Date => new Date());
  // Workers refuse a fetch called as a method of another object.
  const send: typeof fetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => fetch(input, init));
  let appKey: Promise<CryptoKey> | undefined;
  let tokens: Map<string, TokenEntry> = new Map<string, TokenEntry>();

  async function appJwt(): Promise<string> {
    appKey ??= importAppKey(options.privateKey);
    return signAppJwt(options.appId, await appKey, now());
  }

  async function sendOnce(call: Call, url: string, bearer: string): Promise<{ readonly response: Response; readonly text: string }> {
    let response: Response | undefined;
    try {
      response = await send(url, {
        method: call.method,
        headers: {
          accept: call.isRaw === true ? "application/vnd.github.raw+json" : "application/vnd.github+json",
          authorization: `Bearer ${bearer}`,
          "user-agent": options.userAgent,
          "x-github-api-version": options.apiVersion ?? DEFAULT_API_VERSION,
          ...(call.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { response, text: await response.text() };
    } catch (error: unknown) {
      throw failure(call, isTimeout(error) ? "timeout" : "network", response, { cause: error });
    }
  }

  /**
   * GitHub redirects the paths of a renamed or moved repository. A read is followed, and so is a write
   * that GitHub says to repeat as it is (307, 308), but only inside the API, so the token goes nowhere else.
   */
  function redirectTarget(call: Call, response: Response, from: string): string | undefined {
    const canRepeat: boolean = [307, 308].includes(response.status) || (call.method === "GET" && [301, 302].includes(response.status));
    const target: URL | null = URL.parse(response.headers.get("location") ?? "", from);
    return canRepeat && target?.href.startsWith(`${baseUrl}/`) === true ? target.href : undefined;
  }

  async function perform(call: Call, start: string, bearer: string): Promise<GitHubAnswer> {
    let url: string = start;
    for (let redirects: number = 0; ; redirects += 1) {
      const { response, text }: { readonly response: Response; readonly text: string } = await sendOnce(call, url, bearer);
      const data: unknown = decodeBody(call, response, text);
      if (response.ok) return { status: response.status, data, headers: response.headers };
      const target: string | undefined = redirects < MAX_REDIRECTS ? redirectTarget(call, response, url) : undefined;
      if (target === undefined) {
        const message: string | undefined = textField(data, "message");
        const retryAt: Date | undefined = rateLimitEnd(response.status, response.headers, message, now());
        if (retryAt !== undefined) throw failure(call, "rate-limit", response, { message, retryAt });
        throw failure(call, refusalKind(response.status), response, { message });
      }
      url = target;
    }
  }

  async function mintToken(installationId: number | string, scope: TokenScope): Promise<InstallationToken> {
    const call: Call = { method: "POST", path: installationPath(installationId), body: scopeBody(scope), isWrite: false };
    const { data }: GitHubAnswer = await perform(call, apiUrl(baseUrl, call.path).href, await appJwt());
    const token: string | undefined = textField(data, "token");
    const expiresAt: Date = new Date(textField(data, "expires_at") ?? "");
    // The token's length and form change, so only its characters are checked.
    if (!isObject(data) || token === undefined || !PRINTABLE_ASCII.test(token) || !(expiresAt.getTime() > now().getTime())) {
      throw failure(call, "unreadable-response");
    }
    if (!isGrantAsAsked(scope, data)) throw failure(call, "grant-mismatch");
    return { token, expiresAt };
  }

  function startToken(cacheKey: string, installationId: number | string, scope: TokenScope): TokenEntry {
    let entry: TokenEntry = {
      pending: mintToken(installationId, scope).then((token: InstallationToken): InstallationToken => {
        entry.settled = token;
        return token;
      }, (error: unknown): never => {
        if (tokens.get(cacheKey) === entry) tokens.delete(cacheKey);
        throw error;
      }),
      settled: undefined,
    };
    tokens.set(cacheKey, entry);
    return entry;
  }

  /** One token per installation and scope. Calls that arrive together wait for the same one. */
  function currentToken(cacheKey: string, installationId: number | string, scope: TokenScope): Promise<InstallationToken> {
    const entry: TokenEntry | undefined = tokens.get(cacheKey);
    const isEnding: boolean = entry?.settled !== undefined && entry.settled.expiresAt.getTime() - now().getTime() <= RENEW_BEFORE_MS;
    return entry === undefined || isEnding ? startToken(cacheKey, installationId, scope).pending : entry.pending;
  }

  function caller(call: (details: Call, url: string) => Promise<GitHubAnswer>): GitHubCaller {
    async function request(path: string, settings: RequestOptions = {}): Promise<GitHubAnswer> {
      const { method = "GET", body, isRaw }: RequestOptions = settings;
      return call({ method, path, body, isRaw, isWrite: method !== "GET" }, apiUrl(baseUrl, path).href);
    }

    async function* list(path: string, settings: ListOptions = {}): AsyncGenerator<unknown, void, undefined> {
      const details: Call = { method: "GET", path, isWrite: false };
      let first: URL = apiUrl(baseUrl, path);
      if (!first.searchParams.has("per_page")) first.searchParams.set("per_page", LARGEST_PAGE);
      let url: string | undefined = first.href;
      let total: number | undefined;
      let count: number = 0;
      while (url !== undefined) {
        const answer: GitHubAnswer = await call(details, url);
        const rows: readonly unknown[] = requireRows(details, answer, settings.field);
        if (settings.mustBeComplete === true) {
          const reported: unknown = isObject(answer.data) ? answer.data["total_count"] : undefined;
          if (typeof reported !== "number") throw new TypeError(`${path} has no total_count to check against`);
          if (total !== undefined && reported !== total) throw failure(details, "list-changed");
          total = reported;
        }
        count += rows.length;
        yield* rows;
        const next: string | undefined = nextLink(answer.headers);
        // A page that leads to itself or out of the API would loop, or hand the token to someone else.
        if (next !== undefined && (next === url || !next.startsWith(`${baseUrl}/`))) throw failure(details, "unreadable-response");
        url = next;
      }
      if (total !== undefined && count !== total) throw failure(details, "list-changed");
    }

    return { request, list };
  }

  function installation(installationId: number | string, scope: TokenScope = {}): GitHubInstallation {
    installationPath(installationId);
    checkScope(scope);
    const cacheKey: string = JSON.stringify([
      String(installationId), scope.repositories?.toSorted(), scope.repositoryIds?.toSorted(), Object.entries(scope.permissions ?? {}).sort(),
    ]);
    const token = (): Promise<InstallationToken> => currentToken(cacheKey, installationId, scope);

    async function call(details: Call, url: string): Promise<GitHubAnswer> {
      const { token: bearer }: InstallationToken = await token();
      try {
        return await perform(details, url, bearer);
      } catch (error: unknown) {
        // A token that was revoked early must not be used for the rest of its hour.
        if (error instanceof GitHubError && error.kind === "authentication") tokens.delete(cacheKey);
        throw error;
      }
    }

    async function graphql(query: string, variables: GitHubObject = {}): Promise<GraphqlAnswer> {
      const isWrite: boolean = /(^|\n)\s*mutation\b/.test(query);
      const details: Call = { method: "POST", path: "/graphql", body: { query, variables }, isWrite };
      const { data, headers }: GitHubAnswer = await call(details, apiUrl(baseUrl, details.path).href);
      if (!isObject(data)) throw failure(details, "unreadable-response");
      const errors: readonly GitHubObject[] = Array.isArray(data["errors"]) ? data["errors"].filter(isObject) : [];
      const limit: GitHubObject | undefined = errors.find((error: GitHubObject): boolean =>
        error["type"] === "RATE_LIMITED" || /rate limit/i.test(textField(error, "message") ?? ""));
      // GraphQL reports its rate limit in a 200.
      const retryAt: Date | undefined = limit && rateLimitEnd(429, headers, undefined, now());
      if (retryAt !== undefined) throw failure(details, "rate-limit", undefined, { retryAt, message: textField(limit, "message") });
      return { data: isObject(data["data"]) ? data["data"] : undefined, errors };
    }

    return { ...caller(call), token, graphql };
  }

  const asApp: GitHubCaller = caller(
    async (details: Call, url: string): Promise<GitHubAnswer> => perform(details, url, await appJwt()),
  );
  return { asApp, installation };
}
