import { setTimeout as delay } from "node:timers/promises";
import { BodyError, readBodyBytes } from "@uppercut-labs/read-body-with-size-limit";

export type SiteResponse = {
  readonly status: number;
  readonly headers: Headers;
  readonly type: string;
  readonly bytes: Uint8Array;
  /** The body as text, or empty for pictures, fonts and other binary types. */
  readonly text: string;
};

/** The site gave no usable answer, after every retry. The message is ready to print. */
export class NoAnswerError extends Error {
  readonly kind: "failed" | "too-large" | "out-of-time";

  constructor(kind: "failed" | "too-large" | "out-of-time", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NoAnswerError";
    this.kind = kind;
  }
}

export type RequesterOptions = {
  readonly origin: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  /** No request starts or retries after this time, in milliseconds since 1970. */
  readonly deadline: number;
};

export interface Requester {
  /** The answer for a path, asked for once and then remembered. */
  get(path: string): Promise<SiteResponse>;
  /** The answer for a path, asked for again each time, and once only. */
  getAgain(path: string): Promise<SiteResponse>;
  requestCount(): number;
}

const ATTEMPTS: number = 3;
const LONGEST_PAUSE_MS: number = 10_000;
/** Answers that often pass by themselves right after a deploy or under load. */
const PASSING_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);
const TEXT_TYPE: RegExp = /^(?:text\/|application\/(?:[\w.-]+\+)?(?:json|xml|javascript|xhtml\+xml)|image\/svg)/;

function pauseBefore(attempt: number, retryAfter: string | null): number {
  const asked: number = Number(retryAfter ?? Number.NaN) * 1000;
  return Math.min(Number.isFinite(asked) ? asked : 500 * 2 ** attempt, LONGEST_PAUSE_MS);
}

function describeFailure(error: unknown, timeoutMs: number, maxBytes: number): string {
  if (error instanceof BodyError) return error.code === "body_too_large" ? `is larger than ${maxBytes} bytes` : `sent a damaged answer (${error.code})`;
  if (!(error instanceof Error)) return `failed: ${String(error)}`;
  if (error.name === "TimeoutError") return `did not answer in ${timeoutMs / 1000} seconds`;
  const cause: string = error.cause instanceof Error ? (error.cause.message || error.cause.name) : error.message;
  return `could not be fetched: ${cause}`;
}

/** Asks one site for its pages. It never follows a redirect, so a request never leaves the site. */
export class SiteRequester implements Requester {
  private readonly options: RequesterOptions;
  private readonly answers: Map<string, Promise<SiteResponse>>;
  private count: number;

  constructor(options: RequesterOptions) {
    this.options = options;
    this.answers = new Map<string, Promise<SiteResponse>>();
    this.count = 0;
  }

  get(path: string): Promise<SiteResponse> {
    const known: Promise<SiteResponse> | undefined = this.answers.get(path);
    if (known !== undefined) return known;
    const answer: Promise<SiteResponse> = this.getWithRetries(path);
    this.answers.set(path, answer);
    return answer;
  }

  getAgain(path: string): Promise<SiteResponse> {
    return this.request(path);
  }

  requestCount(): number {
    return this.count;
  }

  private async getWithRetries(path: string): Promise<SiteResponse> {
    for (let attempt: number = 0; ; attempt += 1) {
      const isLast: boolean = attempt === ATTEMPTS - 1;
      let pause: number = pauseBefore(attempt, null);
      try {
        const response: SiteResponse = await this.request(path);
        if (isLast || !PASSING_STATUSES.has(response.status)) return response;
        pause = pauseBefore(attempt, response.headers.get("retry-after"));
        if (Date.now() + pause > this.options.deadline) return response;
      } catch (error: unknown) {
        const isWorthAnother: boolean = error instanceof NoAnswerError && error.kind === "failed";
        if (isLast || !isWorthAnother || Date.now() + pause > this.options.deadline) throw error;
      }
      await delay(pause);
    }
  }

  private async request(path: string): Promise<SiteResponse> {
    const { origin, headers, timeoutMs, maxBytes, deadline }: RequesterOptions = this.options;
    const left: number = Math.min(timeoutMs, deadline - Date.now());
    if (left <= 0) throw new NoAnswerError("out-of-time", "was not asked for: the time ran out");
    this.count += 1;
    try {
      // The signal also covers the body, so a server that sends a byte now and then cannot hold the check.
      const response: Response = await fetch(origin + path, { headers, redirect: "manual", signal: AbortSignal.timeout(left) });
      const bytes: Uint8Array = await readBodyBytes(response, { maxBytes });
      const type: string = response.headers.get("content-type") ?? "";
      const text: string = TEXT_TYPE.test(type) || type === "" ? new TextDecoder().decode(bytes) : "";
      return { status: response.status, headers: response.headers, type, bytes, text };
    } catch (error: unknown) {
      const isTooLarge: boolean = error instanceof BodyError && error.code === "body_too_large";
      throw new NoAnswerError(isTooLarge ? "too-large" : "failed", describeFailure(error, left, maxBytes), { cause: error });
    }
  }
}
