import { describe, expect, it } from "vitest";
import { createTokenFormat, tokenState, type MintedToken, type TokenFormat, type TokenFormatOptions } from "../src/index.js";

const SECRET: string = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const UUID: string = "0f8fad5b-d9cb-469f-a165-70867728950e";
const PEPPER: string = "a pepper of more than 32 characters";

type FormatCase = {
  readonly name: string;
  readonly options: TokenFormatOptions;
  readonly kind?: string;
  readonly token: string;
  readonly hint: string;
  /** From `printf %s <input> | openssl dgst -sha256`, with `-hmac <pepper>` where there is one. */
  readonly digest: string;
};

// The shapes hand-written code already issues, so that tokens people hold today keep working.
const FORMATS: readonly FormatCase[] = [
  {
    name: "the default",
    options: { prefix: "acme" },
    token: `acme_${SECRET}`,
    hint: "acme_AAEC",
    digest: "43f4cf5a15d6942465cfbd22f773423e1f5d03e58fdf206bcd7a0ab149350549",
  },
  {
    name: "a kind",
    options: { prefix: "acme", kinds: ["api", "agent"] },
    kind: "agent",
    token: `acme_agent_${SECRET}`,
    hint: "acme_agent_AAEC",
    digest: "23ee1f7417581dd8ede0bb653392df45fd3f17229aadd0e3794f44dac21d11dd",
  },
  {
    name: "a kind and a UUID",
    options: { prefix: "tk", kinds: ["preview", "production"], idStyle: "uuid" },
    kind: "preview",
    token: `tk_preview_${UUID}_${SECRET}`,
    hint: `tk_preview_${UUID}_AAEC`,
    digest: "33e3fb3ce6830d48757df020c7ff0489d0caa9e5fb94211560970341387a057f",
  },
  {
    name: "dots, a UUID and a digest of the secret alone",
    options: { prefix: "app1", idStyle: "uuid", separator: ".", digestInput: "secret" },
    token: `app1.${UUID}.${SECRET}`,
    hint: `app1.${UUID}.AAEC`,
    digest: "ea866a757e4c38babfa8127cbe9a409d3e1f93a00ff1488ff735fcf917afffd0",
  },
  {
    name: "a short id and a peppered digest of the secret alone",
    options: { prefix: "acme", idStyle: "hex16", digestInput: "secret", pepper: PEPPER },
    token: `acme_00112233445566ff_${SECRET}`,
    hint: "acme_00112233445566ff_AAEC",
    digest: "e1760f6954d79e87dcae2cccf01f979b6522a10b096cdf3dfc9330dc5347993e",
  },
  {
    name: "24 random bytes and a peppered digest",
    options: { prefix: "acme", secretBytes: 24, pepper: PEPPER },
    token: `acme_${SECRET.slice(0, 32)}`,
    hint: "acme_AAEC",
    digest: "6f094cb355c79eadc11e5c00ff5ff171c110e35537cc7052c25adb9c7524a58d",
  },
];

describe("token formats", (): void => {
  it.each(FORMATS)("reads, digests and makes $name", async (shape: FormatCase): Promise<void> => {
    const format: TokenFormat = createTokenFormat(shape.options);
    expect(format.parse(shape.token)?.kind).toBe(shape.kind ?? null);
    expect(shape.token.endsWith(format.parse(shape.token)?.secret ?? "?")).toBe(true);
    expect(format.hasPrefix(shape.token)).toBe(true);
    expect(await format.digest(shape.token)).toBe(shape.digest);

    const minted: MintedToken = format.mint(shape.kind);
    const id: string | null | undefined = format.parse(minted.token)?.id;
    expect(id).not.toBeUndefined();
    expect(id ?? minted.id).toBe(minted.id);
    expect(minted.token).toHaveLength(shape.token.length);
    expect(minted.token.startsWith(minted.hint)).toBe(true);
    expect(minted.hint).toHaveLength(shape.hint.length);
    expect(format.mint(shape.kind).token).not.toBe(minted.token);
  });

  it("finds the secret when it starts with the separator itself", (): void => {
    const format: TokenFormat = createTokenFormat({ prefix: "acme", idStyle: "hex16" });
    const secret: string = `_${SECRET.slice(1)}`;
    expect(format.parse(`acme_00112233445566ff_${secret}`)).toEqual({ kind: null, id: "00112233445566ff", secret });
  });

  it.each([
    ["nothing", ""],
    ["the prefix alone", "acme_"],
    ["another prefix", `acmf_${SECRET}`],
    ["a longer secret", `acme_${SECRET}A`],
    ["a letter outside base64url", `acme_${SECRET.slice(1)}+`],
    ["a line end after it", `acme_${SECRET}\n`],
    ["text before it", `x acme_${SECRET}`],
  ])("does not take %s for a token", async (_name: string, text: string): Promise<void> => {
    const format: TokenFormat = createTokenFormat({ prefix: "acme" });
    expect(format.parse(text)).toBeUndefined();
    await expect(format.digest(text)).rejects.toThrow("well-formed");
  });

  it("holds a format to its kinds", (): void => {
    const format: TokenFormat = createTokenFormat({ prefix: "acme", kinds: ["api"] });
    expect((): MintedToken => format.mint()).toThrow("kind must be one of: api");
    expect((): MintedToken => format.mint("admin")).toThrow("kind must be one of: api");
    expect((): MintedToken => createTokenFormat({ prefix: "acme" }).mint("api")).toThrow("no kinds");
    expect(format.parse(`acme_admin_${SECRET}`)).toBeUndefined();
  });

  it.each([
    ["a prefix with a separator", { prefix: "ac_me" }],
    ["a prefix that would change the pattern", { prefix: "a.*" }],
    ["an empty prefix", { prefix: "" }],
    ["an empty list of kinds", { prefix: "acme", kinds: [] }],
    ["a kind with a bar", { prefix: "acme", kinds: ["a|b"] }],
    ["a short pepper", { prefix: "acme", pepper: "short" }],
  ])("refuses %s", (_name: string, options: TokenFormatOptions): void => {
    expect((): TokenFormat => createTokenFormat(options)).toThrow();
  });
});

describe("tokenState", (): void => {
  const now: Date = new Date("2026-06-01T12:00:00.000Z");

  it.each([
    ["active", null, null],
    ["active", "2026-06-01T12:00:00.001Z", null],
    ["expired", "2026-06-01T12:00:00.000Z", null],
    ["expired", new Date("2026-05-31T00:00:00Z"), null],
    ["revoked", null, "2026-01-01T00:00:00Z"],
    ["revoked", "2020-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
  ])("is %s for expiry %s and revocation %s", (state: string, expiresAt: Date | string | null, revokedAt: string | null): void => {
    expect(tokenState({ expiresAt, revokedAt }, now)).toBe(state);
  });

  it("throws for an expiry that is not a time, which would otherwise never come", (): void => {
    expect((): string => tokenState({ expiresAt: "soon", revokedAt: null }, now)).toThrow("expiresAt does not hold a time");
  });
});
