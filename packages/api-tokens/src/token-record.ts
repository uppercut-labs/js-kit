// A stored token as the application sees it. The digest is left out on purpose: nothing that is
// listed, logged or returned from an API should carry it.

export type ApiToken = {
  readonly id: string;
  readonly ownerId: string;
  readonly name: string;
  readonly kind: string | null;
  readonly scopes: readonly string[];
  readonly hint: string;
  readonly createdAt: Date;
  /** `null` for a token that never expires. */
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
  readonly lastUsedAt: Date | null;
};

export type TokenState = "active" | "expired" | "revoked";

export type TokenTimes = {
  readonly expiresAt: Date | string | null;
  readonly revokedAt: Date | string | null;
};

/** Reads a stored time. Throws when it is not one, because comparing with an invalid date is always false. */
export function parseTime(value: Date | string, column: string): Date {
  const time: Date = new Date(value);
  if (Number.isNaN(time.getTime())) {
    throw new Error(`${column} does not hold a time`);
  }
  return time;
}

/**
 * Whether a token may be used at `now`. A token expires at its expiry, not after it. For an
 * application with its own table; `createApiTokens` calls it for you.
 */
export function tokenState(times: TokenTimes, now: Date): TokenState {
  if (times.revokedAt !== null) {
    return "revoked";
  }
  if (times.expiresAt !== null && parseTime(times.expiresAt, "expiresAt").getTime() <= now.getTime()) {
    return "expired";
  }
  return "active";
}
