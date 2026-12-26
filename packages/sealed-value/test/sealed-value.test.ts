import { describe, expect, it } from "vitest";
import {
  createSealer,
  generateSealingKey,
  type OpenResult,
  type Purpose,
  type Sealer,
  type SealerOptions,
} from "../src/index.js";
import { openOlderValue } from "../src/older-layouts.js";
import { SHARED_CASES, type OlderCase, type OpenedCase, type RefusedCase } from "./cases.js";

const PURPOSE: Purpose = ["calendar_grant.refresh_token", "user-1"];
const NOW: Date = new Date("2027-01-15T08:00:00.000Z");
const sealer: Sealer = createSealer({
  keys: SHARED_CASES.keys,
  currentKeyId: SHARED_CASES.currentKeyId,
  now: (): Date => new Date(SHARED_CASES.now),
});

describe("the shared cases, written by another library", (): void => {
  it.each(SHARED_CASES.opened)("opens $name", async (shared: OpenedCase): Promise<void> => {
    expect(await sealer.open(shared.sealed, shared.purpose)).toEqual({
      kind: "opened",
      plaintext: shared.plaintext,
      needsReseal: shared.needsReseal,
    });
  });

  it.each(SHARED_CASES.refused)("refuses $name", async (shared: RefusedCase): Promise<void> => {
    expect(await sealer.open(shared.sealed, shared.purpose)).toEqual({ kind: "refused", reason: shared.reason });
  });

  it.each(SHARED_CASES.older)("opens an older layout: $name", async (older: OlderCase): Promise<void> => {
    expect(await openOlderValue(older)).toEqual({ kind: "opened", plaintext: older.plaintext, needsReseal: true });
    expect(await openOlderValue({ ...older, additionalData: `${older.additionalData}x` })).toEqual({
      kind: "refused",
      reason: "not-authentic",
    });
  });
});

describe("seal", (): void => {
  it("opens what it sealed, and never seals the same text the same way twice", async (): Promise<void> => {
    const first: string = await sealer.seal("secret", { purpose: PURPOSE });
    const second: string = await sealer.seal("secret", { purpose: PURPOSE });
    expect(first).toMatch(/^sv1\.2026-b\.-\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(second).not.toBe(first);
    expect(await sealer.open(first, PURPOSE)).toEqual({ kind: "opened", plaintext: "secret", needsReseal: false });
  });

  it("refuses the value after any single letter of it changes", async (): Promise<void> => {
    const sealed: string = await sealer.seal("secret", { purpose: PURPOSE, expiresAt: new Date("2030-01-01T00:00:00Z") });
    for (let index: number = 0; index < sealed.length; index += 1) {
      const letter: string = sealed.charAt(index);
      const changed: string = `${sealed.slice(0, index)}${letter === "A" ? "B" : "A"}${sealed.slice(index + 1)}`;
      expect((await sealer.open(changed, PURPOSE)).kind, `letter ${index}`).toBe("refused");
    }
  });

  it("holds a text far larger than one call to String.fromCharCode can take", async (): Promise<void> => {
    const large: string = "0123456789".repeat(100_000);
    const opened: OpenResult = await sealer.open(await sealer.seal(large, { purpose: PURPOSE }), PURPOSE);
    expect(opened).toEqual({ kind: "opened", plaintext: large, needsReseal: false });
  });

  it("refuses text that UTF-8 would silently change", async (): Promise<void> => {
    await expect(sealer.seal("half \ud800", { purpose: PURPOSE })).rejects.toThrow("surrogate");
  });

  it("refuses a purpose that says nothing", async (): Promise<void> => {
    await expect(sealer.seal("secret", { purpose: ["user_token", ""] })).rejects.toThrow("no part may be empty");
    const sealed: string = await sealer.seal("secret", { purpose: PURPOSE });
    await expect(sealer.open(sealed, ["", "user-1"])).rejects.toThrow("no part may be empty");
  });

  it("refuses an expiry that is not a date", async (): Promise<void> => {
    await expect(sealer.seal("secret", { purpose: PURPOSE, expiresAt: new Date("soon") })).rejects.toThrow("expiresAt");
  });
});

describe("changing the key", (): void => {
  const oldKey: string = generateSealingKey();
  const newKey: string = generateSealingKey();

  it("opens old values, asks for them to be sealed again, and lets the old key go afterwards", async (): Promise<void> => {
    const before: Sealer = createSealer({ keys: { old: oldKey }, currentKeyId: "old" });
    const during: Sealer = createSealer({ keys: { old: oldKey, new: newKey }, currentKeyId: "new" });
    const after: Sealer = createSealer({ keys: { new: newKey }, currentKeyId: "new" });

    const stored: string = await before.seal("secret", { purpose: PURPOSE });
    expect(await during.open(stored, PURPOSE)).toEqual({ kind: "opened", plaintext: "secret", needsReseal: true });
    expect(await after.open(stored, PURPOSE)).toEqual({ kind: "refused", reason: "unknown-key" });

    const resealed: string = await during.seal("secret", { purpose: PURPOSE });
    expect(await after.open(resealed, PURPOSE)).toEqual({ kind: "opened", plaintext: "secret", needsReseal: false });
  });
});

describe("expiry", (): void => {
  it("follows the clock it is given, to the second", async (): Promise<void> => {
    let now: Date = NOW;
    const timed: Sealer = createSealer({ keys: SHARED_CASES.keys, currentKeyId: "2026-a", now: (): Date => now });
    const sealed: string = await timed.seal("secret", { purpose: PURPOSE, expiresAt: new Date(NOW.getTime() + 60_999) });
    now = new Date(NOW.getTime() + 59_999);
    expect((await timed.open(sealed, PURPOSE)).kind).toBe("opened");
    now = new Date(NOW.getTime() + 60_000);
    expect(await timed.open(sealed, PURPOSE)).toEqual({ kind: "refused", reason: "expired" });
  });
});

type BadConfiguration = { readonly name: string; readonly options: SealerOptions; readonly message: string };

const GOOD_KEY: string = generateSealingKey();
const BAD_CONFIGURATIONS: readonly BadConfiguration[] = [
  { name: "no keys", options: { keys: {}, currentKeyId: "a" }, message: "must name one of the keys" },
  { name: "a current key that is not there", options: { keys: { a: GOOD_KEY }, currentKeyId: "b" }, message: "must name" },
  { name: "a passphrase", options: { keys: { a: "correct horse" }, currentKeyId: "a" }, message: "key a must be 32 bytes" },
  { name: "a 16 byte key", options: { keys: { a: btoa("0123456789abcdef") }, currentKeyId: "a" }, message: "32 bytes" },
  { name: "an empty key", options: { keys: { a: "" }, currentKeyId: "a" }, message: "32 bytes" },
  { name: "a key id with a dot", options: { keys: { "a.b": GOOD_KEY }, currentKeyId: "a.b" }, message: "key id" },
];

describe("the configuration", (): void => {
  it.each(BAD_CONFIGURATIONS)("fails at once for $name", (bad: BadConfiguration): void => {
    expect((): Sealer => createSealer(bad.options)).toThrow(bad.message);
  });

  it("does not put a bad key in the message", (): void => {
    expect((): Sealer => createSealer({ keys: { a: "correct horse" }, currentKeyId: "a" })).toThrow(
      /^(?!.*correct horse)/,
    );
  });

  it("takes a key with a line end after it, as a secret file often has", async (): Promise<void> => {
    const trailing: Sealer = createSealer({ keys: { a: `${GOOD_KEY}\n` }, currentKeyId: "a" });
    const plain: Sealer = createSealer({ keys: { a: GOOD_KEY }, currentKeyId: "a" });
    expect((await plain.open(await trailing.seal("secret", { purpose: PURPOSE }), PURPOSE)).kind).toBe("opened");
  });
});

describe("older layouts", (): void => {
  const key: string = SHARED_CASES.keys["2026-a"] ?? "";

  it("calls a text that cannot hold an IV and a tag malformed", async (): Promise<void> => {
    for (const text of ["", "AAAA", "not base64!"]) {
      expect(
        await openOlderValue({ layout: { kind: "iv-tag-ciphertext", text }, key: { kind: "raw", base64: key }, additionalData: "" }),
      ).toEqual({ kind: "refused", reason: "malformed" });
    }
  });

  it("throws for a key that is too short, instead of calling every value forged", async (): Promise<void> => {
    await expect(
      openOlderValue({ layout: { kind: "iv-ciphertext-tag", text: "AAAA" }, key: { kind: "raw", base64: "AAAA" }, additionalData: "" }),
    ).rejects.toThrow("at least 32 bytes");
  });
});
