import { retryAfterMs } from "./retry-after.js";

/** When a status is worth another try, and how long to wait first. */
export type RetryPolicy = {
  /** Tries in all, the first one included. 1 never retries. Default 4. */
  readonly attempts?: number;
  /** Statuses worth another try. Default 429, 500, 502, 503 and 504. */
  readonly statuses?: readonly number[];
  /** The wait before the first retry when the server names none. Default 1000. */
  readonly baseDelayMs?: number;
  /** What each later wait is multiplied by. Default 2. */
  readonly factor?: number;
  /** The longest single wait, `Retry-After` included. Null trusts the server however long it asks. Default 30 000. */
  readonly maxDelayMs?: number | null;
  /** The shortest wait. Default 0. */
  readonly minDelayMs?: number;
  /** The wait when the server sends no usable `Retry-After`, instead of backing off. Default null: back off. */
  readonly defaultRetryAfterMs?: number | null;
  /** Adds a random share of the wait, up to this much: 0.2 is up to 20% more. Default 0. */
  readonly jitter?: number;
};

export type RetryResponse = {
  readonly kind: "response";
  readonly response: Response;
};

/** No answer came: the network failed or a try ran out of time. */
export type RetryFailure = {
  readonly kind: "failure";
  readonly error: unknown;
};

export type RetryOutcome = RetryResponse | RetryFailure;

export type RetryNotice = {
  /** The try that just ended, counting from 1. */
  readonly attempt: number;
  readonly delayMs: number;
  readonly outcome: RetryOutcome;
};

export type RetryFetchOptions = RetryPolicy & {
  /**
   * The time for everything together: every try and every wait. A wait that would use it up is not started, and a
   * try that is still waiting for its answer is stopped. Reading the returned body is not counted. Default none.
   */
  readonly budgetMs?: number;
  /** The time for one try to answer. A try that runs out counts as a network failure. Default none. */
  readonly attemptTimeoutMs?: number;
  /**
   * Whether sending the request twice does no harm. Default: true for GET, HEAD, OPTIONS, TRACE, PUT and DELETE, and
   * for any request with an `Idempotency-Key` header.
   */
  readonly isIdempotent?: boolean;
  /** Asked first about every outcome: true retries, false stops, undefined leaves it to the rules. */
  readonly retryIf?: (outcome: RetryOutcome) => boolean | undefined | Promise<boolean | undefined>;
  /** Told before each wait, for a log or a count. */
  readonly onRetry?: (notice: RetryNotice) => void;
  /** Default the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Default a timer that stops when the signal aborts. A test can pass its own. */
  readonly sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  /** A number from 0 up to 1, for the jitter. Default `Math.random`. */
  readonly random?: () => number;
};

type WaitRules = Required<Omit<RetryPolicy, "attempts" | "statuses">>;

export const RETRIED_STATUSES: readonly number[] = [429, 500, 502, 503, 504];
const IDEMPOTENT_METHODS: readonly string[] = ["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"];
/** 429 means the server turned the request away unread, so nothing happened and any method may be sent again. */
const TOO_MANY_REQUESTS: number = 429;
/** A longer timer fires at once. */
const LONGEST_TIMER_MS: number = 2 ** 31 - 1;

function waitRules(policy: RetryPolicy): WaitRules {
  const rules: WaitRules = {
    baseDelayMs: policy.baseDelayMs ?? 1000,
    factor: policy.factor ?? 2,
    maxDelayMs: policy.maxDelayMs === undefined ? 30_000 : policy.maxDelayMs,
    minDelayMs: policy.minDelayMs ?? 0,
    defaultRetryAfterMs: policy.defaultRetryAfterMs ?? null,
    jitter: policy.jitter ?? 0,
  };
  if (!(rules.baseDelayMs >= 0 && rules.minDelayMs >= 0 && rules.jitter >= 0 && rules.factor >= 1)) {
    throw new RangeError("delays and jitter must not be negative, and factor must be at least 1");
  }
  if (rules.maxDelayMs !== null && !(rules.maxDelayMs >= rules.minDelayMs)) {
    throw new RangeError("maxDelayMs must not be below minDelayMs");
  }
  return rules;
}

/**
 * The milliseconds to wait before retry number `retry` (0 for the first). `retryAfter` is the raw header; a usable
 * one beats the backoff. For a caller with its own loop: `retryFetch` does this itself.
 */
export function retryDelayMs(
  retry: number,
  retryAfter: string | null | undefined,
  policy: RetryPolicy = {},
  random: () => number = Math.random,
): number {
  const rules: WaitRules = waitRules(policy);
  const wanted: number =
    retryAfterMs(retryAfter) ?? rules.defaultRetryAfterMs ?? rules.baseDelayMs * rules.factor ** retry;
  const spread: number = rules.jitter === 0 ? wanted : wanted + wanted * rules.jitter * random();
  return Math.min(Math.max(spread, rules.minDelayMs), rules.maxDelayMs ?? Number.POSITIVE_INFINITY);
}

function sleepWithTimer(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve: () => void, reject: (reason: unknown) => void): void => {
    function stop(): void {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

function isRequest(input: RequestInfo | URL): input is Request {
  return typeof input === "object" && "url" in input;
}

/** Whether the same body can be sent a second time. A stream is gone once it is read. */
function isRepeatable(init: RequestInit): boolean {
  const body: unknown = init.body;
  return typeof body !== "object" || body === null || !(Symbol.asyncIterator in body || body instanceof ReadableStream);
}

/**
 * The request without its body, as `fetch` would read it. Throws on a bad URL, method or header, which `fetch`
 * reports with the same TypeError as a lost connection.
 */
function readRequest(input: RequestInfo | URL, init: RequestInit): Request {
  const given: Request | undefined = isRequest(input) ? input : undefined;
  return new Request(isRequest(input) ? input.url : input, {
    ...init,
    method: init.method ?? given?.method ?? "GET",
    headers: init.headers ?? given?.headers ?? {},
    body: null,
    signal: null,
  });
}

function isIdempotentRequest(request: Request): boolean {
  return IDEMPOTENT_METHODS.includes(request.method.toUpperCase()) || request.headers.has("idempotency-key");
}

/** One try, stopped with a TimeoutError when no answer has come after `limitMs`. */
async function sendOnce(
  send: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit,
  signal: AbortSignal | undefined,
  limitMs: number,
): Promise<Response> {
  if (limitMs > LONGEST_TIMER_MS) {
    return send(input, init);
  }
  let limit: AbortController = new AbortController();
  const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
    limit.abort(new DOMException(`No answer after ${Math.round(limitMs)} ms`, "TimeoutError"));
  }, limitMs);
  try {
    // The caller's signal stays on the body that is returned. The limit does not: its timer ends with this try.
    const either: AbortSignal = signal === undefined ? limit.signal : AbortSignal.any([signal, limit.signal]);
    return await send(input, { ...init, signal: either });
  } finally {
    clearTimeout(timer);
  }
}

async function discardBody(response: Response): Promise<void> {
  try {
    // An unread body holds its connection open.
    await response.body?.cancel();
  } catch {
    // The connection is already gone, which is all this was for.
  }
}

/**
 * `fetch` that tries again after 429, 500, 502, 503, 504 or no answer at all.
 *
 * A 429 is retried for any method. The rest are retried only when sending the request twice does no harm. When the
 * tries or the time run out, the last response is returned as it came, or the last error is thrown. An abort through
 * `init.signal` ends a try or a wait at once and is never retried, nor is a bad URL or a bad header.
 */
export async function retryFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: RetryFetchOptions = {},
): Promise<Response> {
  const attempts: number = options.attempts ?? 4;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError("attempts must be a whole number of at least 1");
  }
  const budgetMs: number = options.budgetMs ?? Number.POSITIVE_INFINITY;
  const attemptTimeoutMs: number = options.attemptTimeoutMs ?? Number.POSITIVE_INFINITY;
  if (!(budgetMs > 0 && attemptTimeoutMs > 0)) {
    throw new RangeError("budgetMs and attemptTimeoutMs must be more than 0");
  }
  waitRules(options);
  const request: Request = readRequest(input, init);

  const send: typeof fetch = options.fetch ?? fetch;
  const sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void> = options.sleep ?? sleepWithTimer;
  const signal: AbortSignal | undefined = init.signal ?? (isRequest(input) ? input.signal : undefined);
  const statuses: readonly number[] = options.statuses ?? RETRIED_STATUSES;
  const mayRepeat: boolean = options.isIdempotent ?? isIdempotentRequest(request);
  const lastAttempt: number = isRepeatable(init) ? attempts : 1;
  const startedAt: number = performance.now();

  async function tryOnce(attempt: number): Promise<RetryOutcome> {
    const remainingMs: number = budgetMs - (performance.now() - startedAt);
    // A Request's body can be read once, so every try but the last sends a copy.
    const sent: RequestInfo | URL = isRequest(input) && attempt < lastAttempt ? input.clone() : input;
    try {
      const response: Response = await sendOnce(send, sent, init, signal, Math.min(remainingMs, attemptTimeoutMs));
      return { kind: "response", response };
    } catch (error: unknown) {
      signal?.throwIfAborted();
      return { kind: "failure", error };
    }
  }

  async function isWorthRetrying(outcome: RetryOutcome): Promise<boolean> {
    const verdict: boolean | undefined = await options.retryIf?.(outcome);
    if (verdict !== undefined) {
      return verdict;
    }
    if (outcome.kind === "failure") {
      return mayRepeat;
    }
    const status: number = outcome.response.status;
    return statuses.includes(status) && (mayRepeat || status === TOO_MANY_REQUESTS);
  }

  for (let attempt: number = 1; ; attempt += 1) {
    signal?.throwIfAborted();
    const outcome: RetryOutcome = await tryOnce(attempt);
    const canRetry: boolean = attempt < lastAttempt && (await isWorthRetrying(outcome));
    const retryAfter: string | null = outcome.kind === "response" ? outcome.response.headers.get("retry-after") : null;
    const delayMs: number = retryDelayMs(attempt - 1, retryAfter, options, options.random);
    const hasTime: boolean = delayMs < budgetMs - (performance.now() - startedAt) && delayMs <= LONGEST_TIMER_MS;
    if (!canRetry || !hasTime) {
      if (outcome.kind === "failure") {
        throw outcome.error;
      }
      return outcome.response;
    }
    options.onRetry?.({ attempt, delayMs, outcome });
    if (outcome.kind === "response") {
      await discardBody(outcome.response);
    }
    // An abort that came before the wait started would not wake it.
    signal?.throwIfAborted();
    await sleep(delayMs, signal);
  }
}
