// Encrypts a small secret for storage as one string that names its key, can expire, and opens only
// for the purpose it was sealed for. AES-256-GCM through Web Crypto; the README has the format.

import {
  decryptText,
  deriveAesKey,
  fromBase64,
  IV_BYTES,
  KEY_BYTES,
  TAG_BYTES,
  toBase64Url,
  utf8Bytes,
} from "./bytes.js";

const VERSION: "sv1" = "sv1";
// Never changes within a version: it keeps this key apart from anything else derived from the same secret.
const KEY_INFO: string = "sealed-value v1";
const NO_EXPIRY: "-" = "-";
const KEY_ID: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
const SEALED: RegExp = /^sv1\.([A-Za-z0-9_-]{1,64})\.(-|[1-9][0-9]{0,11})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22,})$/;

/**
 * What a value is for and whose it is, such as `["calendar_grant.refresh_token", userId]`. It is not
 * stored in the sealed text; opening needs exactly the same parts in the same order.
 */
export type Purpose = readonly [string, ...string[]];

export type SealerOptions = {
  /** Every key that may still have to open something, by id. Each is 32 random bytes in base64 or base64url. */
  readonly keys: Readonly<Record<string, string>>;
  /** The id of the key that seals new values. */
  readonly currentKeyId: string;
  /** The clock for expiry. Tests pass their own. */
  readonly now?: () => Date;
};

export type SealOptions = {
  readonly purpose: Purpose;
  /** From this moment on the value is refused as expired. Counted in whole seconds, rounded down. */
  readonly expiresAt?: Date;
};

export type OpenedValue = {
  readonly kind: "opened";
  readonly plaintext: string;
  /** True when another key than the current one sealed it: seal the plaintext again and store that. */
  readonly needsReseal: boolean;
};

/**
 * `malformed`: not a sealed value. `unknown-key`: the key it names is not configured, so look at the
 * configuration. `not-authentic`: wrong purpose, wrong key bytes, or changed text. `expired`: real, but over.
 */
export type RefusalReason = "malformed" | "unknown-key" | "not-authentic" | "expired";

export type RefusedValue = {
  readonly kind: "refused";
  readonly reason: RefusalReason;
};

export type OpenResult = OpenedValue | RefusedValue;

export type Sealer = {
  readonly seal: (plaintext: string, options: SealOptions) => Promise<string>;
  readonly open: (sealed: string, purpose: Purpose) => Promise<OpenResult>;
};

/** 32 random bytes in base64url, for a new key. */
export function generateSealingKey(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
}

function parseKeys(keys: Readonly<Record<string, string>>): ReadonlyMap<string, Uint8Array<ArrayBuffer>> {
  let parsed: Map<string, Uint8Array<ArrayBuffer>> = new Map();
  for (const [keyId, text] of Object.entries(keys)) {
    if (!KEY_ID.test(keyId)) {
      throw new Error("A sealing key id must be 1 to 64 letters, digits, - or _");
    }
    const bytes: Uint8Array<ArrayBuffer> | undefined = fromBase64(text.trim());
    if (bytes === undefined || bytes.length !== KEY_BYTES) {
      throw new Error(`Sealing key ${keyId} must be ${KEY_BYTES} bytes in base64`);
    }
    parsed.set(keyId, bytes);
  }
  return parsed;
}

function parsePurpose(purpose: Purpose): Purpose {
  if (purpose.length === 0 || purpose.some((part: string): boolean => part === "")) {
    throw new Error("A purpose needs at least one part, and no part may be empty");
  }
  return purpose;
}

function parseExpiry(expiresAt: Date | undefined): string {
  if (expiresAt === undefined) {
    return NO_EXPIRY;
  }
  const seconds: number = Math.floor(expiresAt.getTime() / 1000);
  if (!Number.isSafeInteger(seconds) || seconds < 1) {
    throw new Error("expiresAt is not a usable date");
  }
  return String(seconds);
}

/** JSON keeps the parts apart, so ["a", "bc"] and ["ab", "c"] never give the same bytes. */
function additionalData(keyId: string, expiry: string, purpose: Purpose): Uint8Array<ArrayBuffer> {
  return utf8Bytes(JSON.stringify([VERSION, keyId, expiry, ...parsePurpose(purpose)]));
}

/** Throws at once when a key is missing or is not 32 bytes, so a bad configuration fails at start. */
export function createSealer(options: SealerOptions): Sealer {
  const keyBytes: ReadonlyMap<string, Uint8Array<ArrayBuffer>> = parseKeys(options.keys);
  const currentKeyId: string = options.currentKeyId;
  if (!keyBytes.has(currentKeyId)) {
    throw new Error("currentKeyId must name one of the keys");
  }
  const now: () => Date = options.now ?? ((): Date => new Date());
  let derived: Map<string, Promise<CryptoKey>> = new Map();

  function keyFor(keyId: string): Promise<CryptoKey> | undefined {
    const known: Promise<CryptoKey> | undefined = derived.get(keyId);
    const bytes: Uint8Array<ArrayBuffer> | undefined = keyBytes.get(keyId);
    if (known !== undefined || bytes === undefined) {
      return known;
    }
    const key: Promise<CryptoKey> = deriveAesKey(bytes, "", KEY_INFO);
    derived.set(keyId, key);
    return key;
  }

  async function seal(plaintext: string, sealOptions: SealOptions): Promise<string> {
    // UTF-8 cannot hold half of a surrogate pair, and the encoder would replace it without a word.
    if (/\p{Surrogate}/u.test(plaintext)) {
      throw new Error("The plaintext holds half of a surrogate pair");
    }
    const expiry: string = parseExpiry(sealOptions.expiresAt);
    const data: Uint8Array<ArrayBuffer> = additionalData(currentKeyId, expiry, sealOptions.purpose);
    const key: CryptoKey | undefined = await keyFor(currentKeyId);
    if (key === undefined) {
      throw new Error("currentKeyId must name one of the keys");
    }
    const iv: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext: ArrayBuffer = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: data },
      key,
      utf8Bytes(plaintext),
    );
    return [VERSION, currentKeyId, expiry, toBase64Url(iv), toBase64Url(new Uint8Array(ciphertext))].join(".");
  }

  async function open(sealed: string, purpose: Purpose): Promise<OpenResult> {
    const [, keyId, expiry, ivText, ciphertextText]: readonly (string | undefined)[] = SEALED.exec(sealed) ?? [];
    const iv: Uint8Array<ArrayBuffer> | undefined = fromBase64(ivText ?? "");
    const ciphertext: Uint8Array<ArrayBuffer> | undefined = fromBase64(ciphertextText ?? "");
    if (
      keyId === undefined ||
      expiry === undefined ||
      iv === undefined ||
      ciphertext === undefined ||
      ciphertext.length < TAG_BYTES ||
      // The last letter of a base64 text can hold spare bits. Only one spelling of a value is accepted.
      toBase64Url(iv) !== ivText ||
      toBase64Url(ciphertext) !== ciphertextText
    ) {
      return { kind: "refused", reason: "malformed" };
    }
    const data: Uint8Array<ArrayBuffer> = additionalData(keyId, expiry, purpose);
    const key: CryptoKey | undefined = await keyFor(keyId);
    if (key === undefined) {
      return { kind: "refused", reason: "unknown-key" };
    }
    const plaintext: string | undefined = await decryptText({ key, iv, additionalData: data }, ciphertext);
    if (plaintext === undefined) {
      return { kind: "refused", reason: "not-authentic" };
    }
    // Only after the check above is the expiry known to be the one that was sealed.
    if (expiry !== NO_EXPIRY && now().getTime() >= Number(expiry) * 1000) {
      return { kind: "refused", reason: "expired" };
    }
    return { kind: "opened", plaintext, needsReseal: keyId !== currentKeyId };
  }

  return { seal, open };
}
