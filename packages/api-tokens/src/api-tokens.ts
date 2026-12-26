// Creating, checking, listing and revoking API tokens over a format and a store.

import type { MintedToken, TokenFormat } from "./token-format.js";
import { tokenState, type ApiToken, type TokenState } from "./token-record.js";

/** A year. Tokens are used by programs that run for months, so a shorter life is the caller's explicit choice. */
export const DEFAULT_LIFETIME_DAYS: number = 365;
const DAY_MS: number = 86_400_000;
const HOUR_SECONDS: number = 3_600;
const LONGEST_NAME: number = 100;
// Far longer than any token, and short enough that nobody makes the server search a megabyte.
const LONGEST_HEADER: number = 512;

/** Where tokens live. `createSqlTokenStore` is one; an application with its own table can write another. */
export interface ApiTokenStore {
  insert(token: ApiToken, digest: string): Promise<void>;
  findByDigest(digest: string): Promise<ApiToken | undefined>;
  findById(ownerId: string, id: string): Promise<ApiToken | undefined>;
  /** Newest first. */
  listByOwner(ownerId: string): Promise<readonly ApiToken[]>;
  /** True when this call revoked it; false when it was revoked already or is not this owner's. */
  revoke(ownerId: string, id: string, at: Date): Promise<boolean>;
  recordUse(id: string, at: Date): Promise<void>;
}

export type ApiTokensOptions = {
  readonly format: TokenFormat;
  readonly store: ApiTokenStore;
  /** Every scope the application has now. Empty when it has none. */
  readonly scopes: readonly string[];
  readonly now?: () => Date;
  /** `last_used_at` is written when it is at least this old. An hour by default; 0 writes on every use. */
  readonly lastUsedEverySeconds?: number;
  /** Told when that write fails. The request goes on either way. */
  readonly onLastUsedError?: (error: unknown) => void;
};

export type CreateTokenInput = {
  readonly ownerId: string;
  /** What the person calls it, up to 100 characters. */
  readonly name: string;
  readonly scopes: readonly string[];
  /** Needed when the format has kinds. */
  readonly kind?: string;
  /** 365 when left out. `null` for a token that never expires. */
  readonly lifetimeDays?: number | null;
};

export type CreatedToken = {
  /** Show it once. It cannot be read back. */
  readonly token: string;
  readonly record: ApiToken;
};

export type AuthenticatedToken = { readonly kind: "authenticated"; readonly record: ApiToken };
/**
 * `missing`: no Authorization header. `malformed`: not one of these tokens. `unknown`: well formed, but
 * never issued. Say no more than "invalid" to a caller for anything but `expired`.
 */
export type TokenRefusalReason = "expired" | "malformed" | "missing" | "revoked" | "unknown";
export type RefusedToken = { readonly kind: "refused"; readonly reason: TokenRefusalReason };
export type AuthenticationResult = AuthenticatedToken | RefusedToken;

export type AuthenticateOptions = {
  /** Lets the `last_used_at` write finish after the response, such as a Worker's `ctx.waitUntil`. */
  readonly waitUntil?: (work: Promise<void>) => void;
};

export type RevokeOutcome = "already-revoked" | "not-found" | "revoked";

export type ApiTokens = {
  readonly create: (input: CreateTokenInput) => Promise<CreatedToken>;
  /** Checks an `Authorization: Bearer ...` header. Throws only when the store does. */
  readonly authenticate: (
    authorization: string | null | undefined,
    options?: AuthenticateOptions,
  ) => Promise<AuthenticationResult>;
  /** Checks a bare token that came another way than the Authorization header. */
  readonly check: (token: string, options?: AuthenticateOptions) => Promise<AuthenticationResult>;
  readonly list: (ownerId: string) => Promise<readonly ApiToken[]>;
  readonly revoke: (ownerId: string, id: string) => Promise<RevokeOutcome>;
};

/** Thrown by `create` for input a person can correct. */
export class ApiTokenInputError extends Error {
  override readonly name: "ApiTokenInputError" = "ApiTokenInputError";
}

function refused(reason: TokenRefusalReason): RefusedToken {
  return { kind: "refused", reason };
}

function parseName(name: string): string {
  const trimmed: string = name.trim();
  if (trimmed === "" || trimmed.length > LONGEST_NAME) {
    throw new ApiTokenInputError(`A token name must be 1 to ${LONGEST_NAME} characters`);
  }
  return trimmed;
}

function parseScopes(requested: readonly string[], allowed: readonly string[]): readonly string[] {
  const unknown: string | undefined = requested.find((scope: string): boolean => !allowed.includes(scope));
  if (unknown !== undefined || (requested.length === 0 && allowed.length > 0)) {
    throw new ApiTokenInputError(`scopes must name one or more of: ${allowed.join(", ") || "(there are none)"}`);
  }
  // In the application's order, each once, so equal grants are stored equally.
  return allowed.filter((scope: string): boolean => requested.includes(scope));
}

function parseExpiry(lifetimeDays: number | null | undefined, now: Date): Date | null {
  if (lifetimeDays === null) {
    return null;
  }
  const days: number = lifetimeDays ?? DEFAULT_LIFETIME_DAYS;
  const expiresAt: Date = new Date(now.getTime() + days * DAY_MS);
  if (!Number.isInteger(days) || days < 1 || Number.isNaN(expiresAt.getTime())) {
    throw new ApiTokenInputError("lifetimeDays must be a whole number of days from 1 up, or null for no expiry");
  }
  return expiresAt;
}

export function createApiTokens(options: ApiTokensOptions): ApiTokens {
  const { format, store, scopes }: ApiTokensOptions = options;
  const now: () => Date = options.now ?? ((): Date => new Date());
  const lastUsedEveryMs: number = (options.lastUsedEverySeconds ?? HOUR_SECONDS) * 1000;

  async function create(input: CreateTokenInput): Promise<CreatedToken> {
    if (input.ownerId === "") {
      throw new ApiTokenInputError("A token needs an owner");
    }
    const createdAt: Date = now();
    const minted: MintedToken = format.mint(input.kind);
    const record: ApiToken = {
      id: minted.id,
      ownerId: input.ownerId,
      name: parseName(input.name),
      kind: input.kind ?? null,
      scopes: parseScopes(input.scopes, scopes),
      hint: minted.hint,
      createdAt,
      expiresAt: parseExpiry(input.lifetimeDays, createdAt),
      revokedAt: null,
      lastUsedAt: null,
    };
    await store.insert(record, await format.digest(minted.token));
    return { token: minted.token, record };
  }

  async function recordUse(record: ApiToken, at: Date): Promise<void> {
    if (record.lastUsedAt !== null && at.getTime() - record.lastUsedAt.getTime() < lastUsedEveryMs) {
      return;
    }
    try {
      await store.recordUse(record.id, at);
    } catch (error: unknown) {
      // The token was good. A missed time stamp is no reason to turn its owner away.
      options.onLastUsedError?.(error);
    }
  }

  async function check(token: string, checkOptions: AuthenticateOptions = {}): Promise<AuthenticationResult> {
    if (token.length > LONGEST_HEADER || format.parse(token) === undefined) {
      return refused("malformed");
    }
    // The database compares digests, not secrets, so how long that takes tells nobody anything.
    const record: ApiToken | undefined = await store.findByDigest(await format.digest(token));
    if (record === undefined) {
      return refused("unknown");
    }
    const at: Date = now();
    const state: TokenState = tokenState(record, at);
    if (state !== "active") {
      return refused(state);
    }
    const written: Promise<void> = recordUse(record, at);
    if (checkOptions.waitUntil === undefined) {
      await written;
    } else {
      checkOptions.waitUntil(written);
    }
    // A scope the application has dropped since is no longer granted.
    const current: readonly string[] = scopes.filter((scope: string): boolean => record.scopes.includes(scope));
    return { kind: "authenticated", record: { ...record, scopes: current } };
  }

  async function authenticate(
    authorization: string | null | undefined,
    authenticateOptions: AuthenticateOptions = {},
  ): Promise<AuthenticationResult> {
    if (authorization === null || authorization === undefined || authorization === "") {
      return refused("missing");
    }
    const token: string | undefined =
      authorization.length > LONGEST_HEADER ? undefined : /^Bearer +(\S+)$/i.exec(authorization)?.[1];
    return token === undefined ? refused("malformed") : check(token, authenticateOptions);
  }

  async function revoke(ownerId: string, id: string): Promise<RevokeOutcome> {
    if (await store.revoke(ownerId, id, now())) {
      return "revoked";
    }
    return (await store.findById(ownerId, id)) === undefined ? "not-found" : "already-revoked";
  }

  return {
    create,
    authenticate,
    check,
    list: async (ownerId: string): Promise<readonly ApiToken[]> => store.listByOwner(ownerId),
    revoke,
  };
}
