import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ApiTokenInputError,
  createApiTokens,
  createSqlTokenStore,
  createTokenFormat,
  type ApiToken,
  type ApiTokens,
  type ApiTokensOptions,
  type ApiTokenStore,
  type CreatedToken,
  type CreateTokenInput,
  type SqlRow,
  type TokenFormat,
} from "../src/index.js";
import { DATABASES, type DatabaseChoice, type TestDatabase } from "./databases.js";

const START: Date = new Date("2026-06-01T12:00:00.000Z");
const DAY_MS: number = 86_400_000;
const format: TokenFormat = createTokenFormat({ prefix: "acme" });

function bearer(created: CreatedToken): string {
  return `Bearer ${created.token}`;
}

describe.each(DATABASES)("on $name", (choice: DatabaseChoice): void => {
  let database: TestDatabase;
  let now: Date = START;

  function tokens(overrides: Partial<ApiTokensOptions> = {}): ApiTokens {
    return createApiTokens({
      format,
      store: database.store,
      scopes: ["notes:read", "notes:write"],
      now: (): Date => now,
      ...overrides,
    });
  }
  function input(overrides: Partial<CreateTokenInput> = {}): CreateTokenInput {
    return { ownerId: "owner-1", name: "Laptop", scopes: ["notes:read"], ...overrides };
  }

  beforeAll(async (): Promise<void> => {
    database = await choice.open();
  }, 60_000);
  afterAll(async (): Promise<void> => database.close());
  beforeEach(async (): Promise<void> => {
    now = START;
    await database.query("DELETE FROM api_tokens", []);
  });

  it("makes a token that works, and keeps only its digest", async (): Promise<void> => {
    const created: CreatedToken = await tokens().create(input({ name: "  Laptop  " }));
    expect(created.token).toMatch(/^acme_[A-Za-z0-9_-]{43}$/);
    expect(await tokens().authenticate(bearer(created))).toMatchObject({
      kind: "authenticated",
      record: { id: created.record.id, ownerId: "owner-1", name: "Laptop", scopes: ["notes:read"], kind: null },
    });

    const [row]: readonly SqlRow[] = await database.query("SELECT * FROM api_tokens", []);
    const stored: string = JSON.stringify(row);
    expect(stored).toContain(createHash("sha256").update(created.token).digest("hex"));
    expect(stored).not.toContain(created.token);
    expect(stored).not.toContain(created.token.slice(12));
    expect(JSON.stringify([created.record, await tokens().list("owner-1")])).not.toContain(created.token.slice(12));
  });

  it("lasts 365 days when nobody says otherwise, to the millisecond", async (): Promise<void> => {
    const created: CreatedToken = await tokens().create(input());
    expect(created.record.expiresAt).toEqual(new Date("2027-06-01T12:00:00.000Z"));
    now = new Date(START.getTime() + 365 * DAY_MS - 1);
    expect(await tokens().authenticate(bearer(created))).toMatchObject({ kind: "authenticated" });
    now = new Date(START.getTime() + 365 * DAY_MS);
    expect(await tokens().authenticate(bearer(created))).toEqual({ kind: "refused", reason: "expired" });
  });

  it("can last for good, or as long as it is told", async (): Promise<void> => {
    const lasting: CreatedToken = await tokens().create(input({ lifetimeDays: null }));
    const short: CreatedToken = await tokens().create(input({ lifetimeDays: 1 }));
    now = new Date("2090-01-01T00:00:00.000Z");
    expect(await tokens().authenticate(bearer(lasting))).toMatchObject({ kind: "authenticated", record: { expiresAt: null } });
    expect(await tokens().authenticate(bearer(short))).toEqual({ kind: "refused", reason: "expired" });
  });

  it("stops at once when it is revoked, and only its owner can do that", async (): Promise<void> => {
    const created: CreatedToken = await tokens().create(input());
    expect(await tokens().revoke("owner-2", created.record.id)).toBe("not-found");
    expect(await tokens().authenticate(bearer(created))).toMatchObject({ kind: "authenticated" });
    expect(await tokens().revoke("owner-1", created.record.id)).toBe("revoked");
    expect(await tokens().authenticate(bearer(created))).toEqual({ kind: "refused", reason: "revoked" });

    now = new Date(START.getTime() + DAY_MS);
    expect(await tokens().revoke("owner-1", created.record.id)).toBe("already-revoked");
    expect(await tokens().revoke("owner-1", "no-such-id")).toBe("not-found");
    // The first time stays, so the record still says when it really ended.
    expect((await tokens().list("owner-1"))[0]?.revokedAt).toEqual(START);
  });

  it("refuses what it never issued", async (): Promise<void> => {
    await tokens().create(input());
    const foreign: string = createTokenFormat({ prefix: "acme" }).mint().token;
    expect(await tokens().authenticate(`Bearer ${foreign}`)).toEqual({ kind: "refused", reason: "unknown" });
  });

  it("lists one owner's tokens, newest first", async (): Promise<void> => {
    await tokens().create(input({ name: "First" }));
    now = new Date(START.getTime() + 1);
    await tokens().create(input({ name: "Second", scopes: ["notes:write", "notes:read", "notes:write"] }));
    await tokens().create(input({ name: "Someone else's", ownerId: "owner-2" }));
    const listed: readonly ApiToken[] = await tokens().list("owner-1");
    expect(listed.map((token: ApiToken): string => token.name)).toEqual(["Second", "First"]);
    expect(listed[0]?.scopes).toEqual(["notes:read", "notes:write"]);
    expect(await tokens().list("nobody")).toEqual([]);
  });

  it("writes the last use at most once an hour, and never moves it back", async (): Promise<void> => {
    const created: CreatedToken = await tokens().create(input());
    async function lastUse(minutes: number): Promise<Date | null | undefined> {
      now = new Date(START.getTime() + minutes * 60_000);
      await tokens().authenticate(bearer(created));
      return (await tokens().list("owner-1"))[0]?.lastUsedAt;
    }
    expect(await lastUse(1)).toEqual(new Date("2026-06-01T12:01:00.000Z"));
    expect(await lastUse(60)).toEqual(new Date("2026-06-01T12:01:00.000Z"));
    expect(await lastUse(61)).toEqual(new Date("2026-06-01T13:01:00.000Z"));
    await database.store.recordUse(created.record.id, START);
    expect((await tokens().list("owner-1"))[0]?.lastUsedAt).toEqual(new Date("2026-06-01T13:01:00.000Z"));
  });

  it("no longer grants a scope the application has dropped", async (): Promise<void> => {
    const created: CreatedToken = await tokens().create(input({ scopes: ["notes:read", "notes:write"] }));
    expect(await tokens({ scopes: ["notes:read"] }).authenticate(bearer(created))).toMatchObject({
      record: { scopes: ["notes:read"] },
    });
  });

  it("has a table that refuses a token without a real digest, and a digest twice", async (): Promise<void> => {
    const created: CreatedToken = await tokens().create(input());
    const other: ApiToken = { ...created.record, id: "another" };
    await expect(database.store.insert(other, created.token)).rejects.toThrow();
    await expect(database.store.insert(other, await format.digest(created.token))).rejects.toThrow();
    await expect(
      database.store.insert({ ...other, expiresAt: START }, await format.digest(format.mint().token)),
    ).rejects.toThrow();
    expect(await tokens().list("owner-1")).toHaveLength(1);
  });

  it("keeps odd names as they are, and lets none of them into the statement", async (): Promise<void> => {
    const name: string = `Bobby'); DROP TABLE api_tokens; -- "é" 😀`;
    await tokens().create(input({ name, ownerId: "o'1" }));
    expect((await tokens().list("o'1"))[0]?.name).toBe(name);
  });
});

describe("what does not need a database", (): void => {
  const failing: ApiTokenStore = createSqlTokenStore({
    dialect: "sqlite",
    query: async (): Promise<never> => {
      throw new Error("The database was asked");
    },
  });
  const tokens: ApiTokens = createApiTokens({ format, store: failing, scopes: ["read"] });
  const good: string = format.mint().token;

  it.each([
    ["missing", null],
    ["missing", undefined],
    ["missing", ""],
    ["malformed", "Bearer"],
    ["malformed", good],
    ["malformed", `Basic ${good}`],
    ["malformed", `Bearer ${good} `],
    ["malformed", `Bearer ${good}x`],
    ["malformed", `Bearer ${good.slice(0, -1)}`],
    ["malformed", `Bearer other_${good.slice(5)}`],
    ["malformed", `Bearer eyJhbGciOiJFUzI1NiJ9.e30.c2ln`],
    ["malformed", `Bearer ${"a".repeat(1_000_000)}`],
  ])("answers %s without a lookup: %.40s", async (reason: string, header: string | null | undefined): Promise<void> => {
    expect(await tokens.authenticate(header)).toEqual({ kind: "refused", reason });
  });

  it("does not turn a database failure into a refusal", async (): Promise<void> => {
    await expect(tokens.authenticate(`bearer ${good}`)).rejects.toThrow("The database was asked");
  });

  it.each([
    ["an empty name", { name: "  " }],
    ["a name that is too long", { name: "n".repeat(101) }],
    ["no scopes", { scopes: [] }],
    ["an unknown scope", { scopes: ["read", "admin"] }],
    ["no owner", { ownerId: "" }],
    ["a life of no days", { lifetimeDays: 0 }],
    ["part of a day", { lifetimeDays: 1.5 }],
    ["a life that is not a number", { lifetimeDays: Number.NaN }],
    ["a life longer than dates go", { lifetimeDays: 1e12 }],
  ])("refuses to make a token with %s", async (_name: string, wrong: Partial<CreateTokenInput>): Promise<void> => {
    const input: CreateTokenInput = { ownerId: "owner-1", name: "Laptop", scopes: ["read"], ...wrong };
    await expect(tokens.create(input)).rejects.toThrow(ApiTokenInputError);
  });

  it("refuses a table name that is more than a name", (): void => {
    expect((): ApiTokenStore =>
      createSqlTokenStore({ dialect: "sqlite", query: async (): Promise<[]> => [], table: "t; DROP TABLE t" }),
    ).toThrow("plain small-letter name");
  });
});

describe("a store that is only partly working", (): void => {
  const record: ApiToken = {
    id: "id-1",
    ownerId: "owner-1",
    name: "Laptop",
    kind: null,
    scopes: [],
    hint: "acme_abcd",
    createdAt: START,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
  };
  const problem: Error = new Error("read-only replica");
  const readOnly: ApiTokenStore = {
    insert: async (): Promise<void> => undefined,
    findByDigest: async (): Promise<ApiToken> => record,
    findById: async (): Promise<ApiToken> => record,
    listByOwner: async (): Promise<readonly ApiToken[]> => [record],
    revoke: async (): Promise<boolean> => false,
    recordUse: async (): Promise<never> => Promise.reject(problem),
  };

  it("still lets a good token in when the last use cannot be written, and reports it", async (): Promise<void> => {
    let reported: unknown[] = [];
    const tokens: ApiTokens = createApiTokens({
      format,
      store: readOnly,
      scopes: [],
      onLastUsedError: (error: unknown): void => {
        reported.push(error);
      },
    });
    expect(await tokens.check(format.mint().token)).toMatchObject({ kind: "authenticated" });
    expect(reported).toEqual([problem]);
  });

  it("hands the write over when it is given somewhere to put it", async (): Promise<void> => {
    let work: Promise<void>[] = [];
    let release: () => void = (): void => undefined;
    const slow: ApiTokenStore = {
      ...readOnly,
      recordUse: async (): Promise<void> =>
        new Promise((resolve: () => void): void => {
          release = resolve;
        }),
    };
    const tokens: ApiTokens = createApiTokens({ format, store: slow, scopes: [] });
    const result: unknown = await tokens.check(format.mint().token, {
      waitUntil: (written: Promise<void>): void => {
        work.push(written);
      },
    });
    expect(result).toMatchObject({ kind: "authenticated" });
    expect(work).toHaveLength(1);
    release();
    await Promise.all(work);
  });
});
