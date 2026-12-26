export type GitHubErrorKind =
  | "authentication"
  | "permission"
  | "not-found"
  | "invalid-request"
  | "conflict"
  | "rate-limit"
  | "redirect"
  | "server"
  | "timeout"
  | "network"
  | "unreadable-response"
  | "grant-mismatch"
  | "list-changed";

export type GitHubErrorDetails = {
  readonly kind: GitHubErrorKind;
  readonly method: string;
  readonly path: string;
  readonly status?: number | undefined;
  readonly requestId?: string | undefined;
  readonly retryAt?: Date | undefined;
  readonly isOutcomeUnknown: boolean;
  readonly providerMessage?: string | undefined;
  /** What `fetch` threw, when GitHub never answered. */
  readonly cause?: unknown;
};

/** A call that did not give its result. `message` names the call and the status, never what GitHub wrote or a token. */
export class GitHubError extends Error {
  readonly kind: GitHubErrorKind;
  /** The HTTP status, when GitHub answered. */
  readonly status: number | undefined;
  /** GitHub's `X-GitHub-Request-Id`, which its support asks for. */
  readonly requestId: string | undefined;
  /** When the rate limit ends. Calling before then can get an App banned. */
  readonly retryAt: Date | undefined;
  /** True when a write may have happened anyway. Look before sending it again. */
  readonly isOutcomeUnknown: boolean;
  readonly #providerMessage: string | undefined;

  constructor(details: GitHubErrorDetails) {
    const status: string = details.status === undefined ? "" : `, HTTP ${details.status}`;
    super(`GitHub ${details.method} ${details.path} failed: ${details.kind}${status}`, details.cause === undefined ? {} : { cause: details.cause });
    this.name = "GitHubError";
    this.kind = details.kind;
    this.status = details.status;
    this.requestId = details.requestId;
    this.retryAt = details.retryAt;
    this.isOutcomeUnknown = details.isOutcomeUnknown;
    this.#providerMessage = details.providerMessage;
  }

  /** The sentence GitHub wrote. It is kept out of `message`, logs and JSON, because it can name private things. */
  readProviderMessage(): string | undefined {
    return this.#providerMessage;
  }
}
