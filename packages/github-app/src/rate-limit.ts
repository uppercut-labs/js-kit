const SECONDARY_LIMIT_WAIT_MS: number = 60_000;

function positiveNumber(text: string | null): number | undefined {
  const value: number = text === null ? Number.NaN : Number(text);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * When to call again after a rate limit, or undefined when the answer is not about one. In GitHub's order:
 * `Retry-After`, then the reset time once nothing remains, then a minute, for a secondary limit that sends
 * neither. A plain 403 is a missing permission and never clears by waiting.
 */
export function rateLimitEnd(status: number, headers: Headers, message: string | undefined, now: Date): Date | undefined {
  const retryAfter: number | undefined = positiveNumber(headers.get("retry-after"));
  const reset: number | undefined = positiveNumber(headers.get("x-ratelimit-reset"));
  const isExhausted: boolean = headers.get("x-ratelimit-remaining") === "0";
  const isNamed: boolean = /rate limit|abuse detection/i.test(message ?? "");
  const isLimited: boolean = status === 429 || (status === 403 && (retryAfter !== undefined || isExhausted || isNamed));
  if (!isLimited) return undefined;
  if (retryAfter !== undefined) return new Date(now.getTime() + retryAfter * 1000);
  if (isExhausted && reset !== undefined) return new Date(reset * 1000);
  return new Date(now.getTime() + SECONDARY_LIMIT_WAIT_MS);
}
