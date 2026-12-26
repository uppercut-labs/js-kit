export type StripeErrorKind =
  | "card"
  | "invalid-request"
  | "idempotency"
  | "authentication"
  | "permission"
  | "not-found"
  | "conflict"
  | "rate-limit"
  | "api"
  | "timeout"
  | "network"
  | "unreadable-response";

export type StripeErrorDetails = {
  readonly kind: StripeErrorKind;
  readonly method: string;
  readonly path: string;
  readonly status?: number | undefined;
  readonly code?: string | undefined;
  readonly declineCode?: string | undefined;
  readonly param?: string | undefined;
  readonly requestId?: string | undefined;
  readonly shouldRetry: boolean;
  readonly isOutcomeUnknown: boolean;
  readonly providerMessage?: string | undefined;
  /** What `fetch` threw, when Stripe never answered. */
  readonly cause?: unknown;
};

/**
 * A call that did not give its result. `message` names the call, the status and Stripe's own short
 * codes, and never the sentence Stripe wrote, which can repeat what the request held.
 */
export class StripeError extends Error {
  readonly kind: StripeErrorKind;
  /** The HTTP status, when Stripe answered. */
  readonly status: number | undefined;
  /** Stripe's `code`, such as `resource_missing`. */
  readonly code: string | undefined;
  /** Stripe's `decline_code`, for a declined card. */
  readonly declineCode: string | undefined;
  /** The request field Stripe objected to. */
  readonly param: string | undefined;
  /** Stripe's `Request-Id`, to look the call up in the Dashboard. */
  readonly requestId: string | undefined;
  /** Whether sending the same request again, with the same idempotency key, can help. */
  readonly shouldRetry: boolean;
  /** True when a write may have happened anyway. Look before sending it again under a new key. */
  readonly isOutcomeUnknown: boolean;
  readonly #providerMessage: string | undefined;

  constructor(details: StripeErrorDetails) {
    const facts: readonly string[] = [
      details.kind,
      details.status === undefined ? "" : `HTTP ${details.status}`,
      details.code ?? "",
      details.declineCode ?? "",
    ].filter((fact: string): boolean => fact !== "");
    super(`Stripe ${details.method} ${details.path} failed: ${facts.join(", ")}`, details.cause === undefined ? {} : { cause: details.cause });
    this.name = "StripeError";
    this.kind = details.kind;
    this.status = details.status;
    this.code = details.code;
    this.declineCode = details.declineCode;
    this.param = details.param;
    this.requestId = details.requestId;
    this.shouldRetry = details.shouldRetry;
    this.isOutcomeUnknown = details.isOutcomeUnknown;
    this.#providerMessage = details.providerMessage;
  }

  /** The sentence Stripe wrote. It is kept out of `message`, logs and JSON, because it can quote the request. */
  readProviderMessage(): string | undefined {
    return this.#providerMessage;
  }
}
