// Base64 and the two Web Crypto calls that index.ts and older-layouts.ts share.

const encoder: TextEncoder = new TextEncoder();

export const KEY_BYTES: number = 32;
export const IV_BYTES: number = 12;
export const TAG_BYTES: number = 16;

export function utf8Bytes(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text);
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary: string = "";
  // One byte at a time: spreading a large array into String.fromCharCode overflows the stack.
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Reads base64 or base64url, padded or not. `undefined` when it is neither. */
export function fromBase64(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(text)) {
    return undefined;
  }
  const digits: string = text.replace(/=+$/, "").replaceAll("-", "+").replaceAll("_", "/");
  if (digits.length % 4 === 1) {
    return undefined;
  }
  const binary: string = atob(digits);
  return Uint8Array.from(binary, (character: string): number => character.charCodeAt(0));
}

export async function importAesKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function deriveAesKey(
  secret: Uint8Array<ArrayBuffer>,
  salt: string,
  info: string,
): Promise<CryptoKey> {
  const material: CryptoKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: utf8Bytes(salt), info: utf8Bytes(info) },
    material,
    { name: "AES-GCM", length: KEY_BYTES * 8 },
    false,
    ["encrypt", "decrypt"],
  );
}

export type AesBox = {
  readonly key: CryptoKey;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly additionalData: Uint8Array<ArrayBuffer>;
};

/** Decrypts and checks. `undefined` when the key, the additional data or any byte is not the one it was sealed with. */
export async function decryptText(box: AesBox, ciphertext: Uint8Array<ArrayBuffer>): Promise<string | undefined> {
  try {
    const plain: ArrayBuffer = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: box.iv, additionalData: box.additionalData },
      box.key,
      ciphertext,
    );
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
  } catch {
    // Web Crypto gives one OperationError for every failed check and does not say which.
    return undefined;
  }
}
