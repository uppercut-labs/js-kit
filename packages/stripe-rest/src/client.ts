import { encodeForm } from "./encode-form.js";
import type { StripeParams } from "./encode-form.js";
import { StripeError } from "./errors.js";
import type { StripeErrorKind } from "./errors.js";

export type StripeMode = "live" | "test";

/** A decoded Stripe object. Check the fields you use: nothing here vouches for them. */
export type StripeObject = { readonly [field: string]: unknown };

export type StripeOptions = {
  /** A secret (`sk_`) or restricted (`rk_`) key. */
  readonly secretKey: string;
  /** Sent as `Stripe-Version` on every call, such as `2026-12-16.endive`. */
  readonly apiVersion: string;
  /** Refuse to start when the key belongs to the other mode. */
  readonly mode?: StripeMode | undefined;
  /** A connected account to act for, sent as `Stripe-Account`. */
  readonly account?: string | undefined;
  /** For one request, its answer's body included. Default 20 000. */
  readonly timeoutMs?: number | undefined;
  /** Where to send requests instead of Stripe, for tests. */
  readonly baseUrl?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
};

export type WriteOptions = {
  /**
   * The same key for every attempt at one operation, 1 to 255 characters, with nothing personal in it.
   * `null` says out loud that doing this twice does no harm, as for a portal session.
   */
  readonly idempotencyKey: string | null;
};

export interface StripeClient {
  get(path: string, params?: StripeParams): Promise<StripeObject>;
  post(path: string, params: StripeParams, options: WriteOptions): Promise<StripeObject>;
  delete(path: string, params?: StripeParams): Promise<StripeObject>;
  /** Every object of a list, page after page, 100 at a time unless `limit` says otherwise. */
  list(path: string, params?: StripeParams): AsyncGenerator<StripeObject, void, undefined>;
}

type Method = "GET" | "POST" | "DELETE";

type Call = {
  readonly method: Method;
  readonly path: string;
  readonly params: StripeParams;
  readonly idempotencyKey?: string | undefined;
};

const DEFAULT_BASE_URL: string = "https://api.stripe.com";
const DEFAULT_TIMEOUT_MS: number = 20_000;
const LARGEST_PAGE: number = 100;
const API_VERSION: RegExp = /^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/;
const PRINTABLE_ASCII: RegExp = /^[\x21-\x7e]+$/;
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

function isObject(value: unknown): value is StripeObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textField(value: unknown, field: string): string | undefined {
  const found: unknown = isObject(value) ? value[field] : undefined;
  return typeof found === "string" ? found : undefined;
}

function checkOptions(options: StripeOptions): void {
  // The key itself never goes into a message.
  if (!PRINTABLE_ASCII.test(options.secretKey)) throw new TypeError("secretKey is empty or holds a space or line break");
  if (options.mode !== undefined && !new RegExp(`^(sk|rk)_${options.mode}_`).test(options.secretKey)) {
    throw new TypeError(`secretKey is not a ${options.mode}-mode key`);
  }
  if (!API_VERSION.test(options.apiVersion)) throw new TypeError("apiVersion must look like 2026-12-16.endive");
  if (options.account !== undefined && !/^acct_[A-Za-z0-9]+$/.test(options.account)) {
    throw new TypeError("account must be an acct_ id");
  }
  if (options.timeoutMs !== undefined && !(Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0)) {
    throw new TypeError("timeoutMs must be a whole number of milliseconds above 0");
  }
}

function parseBaseUrl(text: string): string {
  const url: URL = new URL(text);
  const isPrivate: boolean = url.protocol === "https:" || LOOPBACK_HOSTS.includes(url.hostname);
  if (!isPrivate) throw new TypeError("baseUrl must be https, or a server on this machine");
  return url.origin;
}

/**
 * The address of `customers/cus_1` or `/v1/customers/cus_1`. A path that a URL parser would read as
 * something else is refused, so an id with `/..` or `?` in it, or an empty one, cannot change the call.
 */
function resourceUrl(baseUrl: string, path: string): URL {
  const resource: string = path.replace(/^\/?v1\//, "").replace(/^\//, "");
  const wanted: string = `/v1/${resource}`;
  const url: URL = new URL(`${baseUrl}${wanted}`);
  const isPlain: boolean = url.pathname === wanted && url.search === "" && url.hash === "";
  if (!isPlain || resource.split("/").includes("") || /^\/?v2\//.test(path)) {
    throw new TypeError(`Not a Stripe v1 path: ${JSON.stringify(path)}`);
  }
  return url;
}

function checkIdempotencyKey(key: string | null): void {
  if (key !== null && (key.length > 255 || !PRINTABLE_ASCII.test(key))) {
    throw new TypeError("idempotencyKey must be 1 to 255 printable characters with no space, or null");
  }
}

function refusalKind(status: number, type: string | undefined): StripeErrorKind {
  if (type === "card_error") return "card";
  if (type === "idempotency_error") return "idempotency";
  if (status === 401) return "authentication";
  if (status === 403) return "permission";
  if (status === 404) return "not-found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate-limit";
  return status >= 400 && status < 500 ? "invalid-request" : "api";
}

function refusal(call: Call, response: Response, body: unknown): StripeError {
  const status: number = response.status;
  const error: unknown = isObject(body) ? body["error"] : undefined;
  const kind: StripeErrorKind = refusalKind(status, textField(error, "type"));
  // A conflict on one key means the first request may still be running; a 5xx can follow a finished write.
  const isUnsettled: boolean = status < 400 || status === 408 || status === 409 || status === 424 || status >= 500;
  const advice: string | null = response.headers.get("stripe-should-retry");
  return new StripeError({
    kind,
    method: call.method,
    path: call.path,
    status,
    code: textField(error, "code"),
    declineCode: textField(error, "decline_code"),
    param: textField(error, "param"),
    requestId: response.headers.get("request-id") ?? undefined,
    shouldRetry: advice === null ? status === 409 || status === 429 || status >= 500 : advice === "true",
    isOutcomeUnknown: call.method !== "GET" && kind !== "idempotency" && isUnsettled,
    providerMessage: textField(error, "message"),
  });
}

function unanswered(call: Call, kind: StripeErrorKind, response?: Response, cause?: unknown): StripeError {
  return new StripeError({
    kind,
    method: call.method,
    path: call.path,
    status: response?.status,
    requestId: response?.headers.get("request-id") ?? undefined,
    shouldRetry: true,
    isOutcomeUnknown: call.method !== "GET",
    cause,
  });
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** The last object's id, which is the cursor for the next page. */
function nextCursor(path: string, rows: readonly unknown[], previous: unknown): string {
  const id: string | undefined = textField(rows.at(-1), "id");
  if (id === undefined || id === previous) {
    throw new StripeError({
      kind: "unreadable-response", method: "GET", path, shouldRetry: false, isOutcomeUnknown: false,
    });
  }
  return id;
}

/** Calls to the Stripe v1 API over `fetch`, for Cloudflare Workers and Node 22 or later. */
export function createStripe(options: StripeOptions): StripeClient {
  checkOptions(options);
  const baseUrl: string = parseBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  const timeoutMs: number = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Workers refuse a fetch called as a method of another object.
  const send: typeof fetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => fetch(input, init));

  function headersFor(call: Call): Record<string, string> {
    return {
      authorization: `Bearer ${options.secretKey}`,
      "stripe-version": options.apiVersion,
      ...(options.account === undefined ? {} : { "stripe-account": options.account }),
      ...(call.method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      ...(call.idempotencyKey === undefined ? {} : { "idempotency-key": call.idempotencyKey }),
    };
  }

  async function request(call: Call): Promise<StripeObject> {
    let url: URL = resourceUrl(baseUrl, call.path);
    const form: string = encodeForm(call.params);
    if (call.method !== "POST") url.search = form;
    let response: Response | undefined;
    let body: unknown;
    try {
      response = await send(url.href, {
        method: call.method,
        headers: headersFor(call),
        ...(call.method === "POST" ? { body: form } : {}),
        // Workers have no "error" setting, so a redirect is returned here and refused below.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text: string = await response.text();
      body = text === "" ? undefined : JSON.parse(text);
    } catch (error: unknown) {
      if (isTimeout(error)) throw unanswered(call, "timeout", response, error);
      if (!(error instanceof SyntaxError)) throw unanswered(call, "network", response, error);
      // Not JSON: a refusal still has its status, and a success is reported below.
      body = undefined;
    }
    if (response === undefined) throw unanswered(call, "network");
    if (!response.ok) throw refusal(call, response, body);
    if (!isObject(body)) throw unanswered(call, "unreadable-response", response);
    return body;
  }

  async function* list(path: string, params: StripeParams = {}): AsyncGenerator<StripeObject, void, undefined> {
    if (params["ending_before"] !== undefined) throw new TypeError("list reads forwards; use starting_after");
    let cursor: string | undefined;
    for (;;) {
      const page: StripeObject = await request({
        method: "GET",
        path,
        params: { limit: LARGEST_PAGE, ...params, ...(cursor === undefined ? {} : { starting_after: cursor }) },
      });
      const rows: unknown = page["data"];
      if (page["object"] !== "list" || !Array.isArray(rows) || !rows.every(isObject)) {
        throw new TypeError(`${path} did not answer with a Stripe list`);
      }
      yield* rows;
      if (page["has_more"] !== true) return;
      cursor = nextCursor(path, rows, cursor);
    }
  }

  return {
    get: (path: string, params: StripeParams = {}): Promise<StripeObject> => request({ method: "GET", path, params }),
    post: async (path: string, params: StripeParams, write: WriteOptions): Promise<StripeObject> => {
      checkIdempotencyKey(write.idempotencyKey);
      return request({ method: "POST", path, params, idempotencyKey: write.idempotencyKey ?? undefined });
    },
    delete: (path: string, params: StripeParams = {}): Promise<StripeObject> => request({ method: "DELETE", path, params }),
    list,
  };
}
