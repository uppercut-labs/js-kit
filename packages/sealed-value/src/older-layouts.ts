// Opens AES-256-GCM values that hand-written code stored before this package, so they can be sealed
// again. The copies differ in three things only: how the parts are packed, how the key is made, and
// what the value was bound to. New values never use any of this.

import {
  decryptText,
  deriveAesKey,
  fromBase64,
  importAesKey,
  IV_BYTES,
  KEY_BYTES,
  TAG_BYTES,
  utf8Bytes,
} from "./bytes.js";
import type { OpenResult } from "./index.js";

/** One base64 text: 12 byte IV, ciphertext, 16 byte tag. */
export type IvCiphertextTagText = { readonly kind: "iv-ciphertext-tag"; readonly text: string };
/** One base64 text: 12 byte IV, 16 byte tag, ciphertext. Node's `createCipheriv` examples pack it so. */
export type IvTagCiphertextText = { readonly kind: "iv-tag-ciphertext"; readonly text: string };
/** Separate base64 texts. Leave `tag` out when it is the end of the ciphertext, as Web Crypto writes it. */
export type SeparateParts = {
  readonly kind: "separate";
  readonly iv: string;
  readonly ciphertext: string;
  readonly tag?: string;
};
export type OlderLayout = IvCiphertextTagText | IvTagCiphertextText | SeparateParts;

/** The 32 bytes were used as the key as they are. */
export type RawKey = { readonly kind: "raw"; readonly base64: string };
/** The key came from HKDF with SHA-256. Give the secret as `base64` when its bytes were decoded first, else as `text`. */
export type HkdfKey = {
  readonly kind: "hkdf-sha256";
  readonly secret: Base64Secret | TextSecret;
  readonly salt: string;
  readonly info: string;
};
/** The key was the plain SHA-256 of a text. */
export type HashedKey = { readonly kind: "sha256"; readonly text: string };
export type OlderKey = RawKey | HkdfKey | HashedKey;

export type Base64Secret = { readonly kind: "base64"; readonly value: string };
export type TextSecret = { readonly kind: "text"; readonly value: string };

export type OlderValue = {
  readonly layout: OlderLayout;
  readonly key: OlderKey;
  /** The additional data the old code passed, exactly. An empty string when it passed none. */
  readonly additionalData: string;
};

type Box = { readonly iv: Uint8Array<ArrayBuffer>; readonly ciphertext: Uint8Array<ArrayBuffer> };

function assertNever(value: never): never {
  throw new Error("Unexpected union variant");
}

function join(first: Uint8Array, second: Uint8Array): Uint8Array<ArrayBuffer> {
  let joined: Uint8Array<ArrayBuffer> = new Uint8Array(first.length + second.length);
  joined.set(first, 0);
  joined.set(second, first.length);
  return joined;
}

/** The IV, and the ciphertext with the tag at its end, which is how Web Crypto wants it. */
function unpack(layout: OlderLayout): Box | undefined {
  switch (layout.kind) {
    case "iv-ciphertext-tag": {
      const packed: Uint8Array<ArrayBuffer> | undefined = fromBase64(layout.text);
      return packed && { iv: packed.slice(0, IV_BYTES), ciphertext: packed.slice(IV_BYTES) };
    }
    case "iv-tag-ciphertext": {
      const packed: Uint8Array<ArrayBuffer> | undefined = fromBase64(layout.text);
      const bodyStart: number = IV_BYTES + TAG_BYTES;
      return (
        packed && {
          iv: packed.slice(0, IV_BYTES),
          ciphertext: join(packed.slice(bodyStart), packed.slice(IV_BYTES, bodyStart)),
        }
      );
    }
    case "separate": {
      const iv: Uint8Array<ArrayBuffer> | undefined = fromBase64(layout.iv);
      const ciphertext: Uint8Array<ArrayBuffer> | undefined = fromBase64(layout.ciphertext);
      const tag: Uint8Array<ArrayBuffer> | undefined = fromBase64(layout.tag ?? "");
      return iv && ciphertext && tag && { iv, ciphertext: join(ciphertext, tag) };
    }
    default:
      return assertNever(layout);
  }
}

function parseSecret(base64: string): Uint8Array<ArrayBuffer> {
  const bytes: Uint8Array<ArrayBuffer> | undefined = fromBase64(base64.trim());
  if (bytes === undefined || bytes.length < KEY_BYTES) {
    throw new Error(`The older key must be at least ${KEY_BYTES} bytes in base64`);
  }
  return bytes;
}

async function olderKey(key: OlderKey): Promise<CryptoKey> {
  switch (key.kind) {
    case "raw":
      return importAesKey(parseSecret(key.base64));
    case "hkdf-sha256":
      return deriveAesKey(
        key.secret.kind === "base64" ? parseSecret(key.secret.value) : utf8Bytes(key.secret.value),
        key.salt,
        key.info,
      );
    case "sha256":
      return importAesKey(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8Bytes(key.text))));
    default:
      return assertNever(key);
  }
}

/**
 * Opens a value an older layout stored. `needsReseal` is always true: seal the plaintext with
 * `createSealer` and store that instead. Throws only when the key itself cannot be used.
 */
export async function openOlderValue(older: OlderValue): Promise<OpenResult> {
  const box: Box | undefined = unpack(older.layout);
  const key: CryptoKey = await olderKey(older.key);
  if (box === undefined || box.iv.length !== IV_BYTES || box.ciphertext.length < TAG_BYTES) {
    return { kind: "refused", reason: "malformed" };
  }
  const plaintext: string | undefined = await decryptText(
    { key, iv: box.iv, additionalData: utf8Bytes(older.additionalData) },
    box.ciphertext,
  );
  if (plaintext === undefined) {
    return { kind: "refused", reason: "not-authentic" };
  }
  return { kind: "opened", plaintext, needsReseal: true };
}
