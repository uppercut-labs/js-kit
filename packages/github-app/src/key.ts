// The DER bytes in front of a PKCS#1 key that make it PKCS#8: version 0, then the rsaEncryption algorithm.
const VERSION_AND_ALGORITHM: readonly number[] = [
  0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];
const SEQUENCE: number = 0x30;
const OCTET_STRING: number = 0x04;

function derLength(length: number): readonly number[] {
  if (length < 0x80) return [length];
  let bytes: number[] = [];
  for (let rest: number = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from([tag, ...derLength(content.length), ...content]);
}

function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  try {
    return Uint8Array.from(atob(text), (character: string): number => character.charCodeAt(0));
  } catch {
    throw new TypeError("privateKey is cut short or damaged");
  }
}

/**
 * The PKCS#8 bytes of a GitHub App's private key. GitHub's key file is PKCS#1 ("BEGIN RSA PRIVATE KEY"),
 * which Web Crypto does not read, so it is wrapped here. Line breaks may be real, written as \n, or missing.
 */
export function pkcs8FromPem(pem: string): Uint8Array<ArrayBuffer> {
  const text: string = pem.replaceAll("\\r", "").replaceAll("\\n", "\n").trim();
  const match: RegExpExecArray | null = /^-----BEGIN (RSA )?PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END \1PRIVATE KEY-----$/.exec(text);
  const base64: string | undefined = match?.[2]?.replace(/\s+/g, "");
  if (base64 === undefined) {
    throw new TypeError("privateKey must be an unencrypted PEM key that begins RSA PRIVATE KEY or PRIVATE KEY");
  }
  const bytes: Uint8Array<ArrayBuffer> = decodeBase64(base64);
  if (match?.[1] === undefined) return bytes;
  return der(SEQUENCE, Uint8Array.from([...VERSION_AND_ALGORITHM, ...der(OCTET_STRING, bytes)]));
}

export async function importAppKey(pem: string): Promise<CryptoKey> {
  const bytes: Uint8Array<ArrayBuffer> = pkcs8FromPem(pem);
  try {
    return await crypto.subtle.importKey("pkcs8", bytes, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  } catch {
    // The runtime's own error can describe the key, so it is not passed on.
    throw new TypeError("privateKey is not a readable RSA key");
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary: string = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** The App's own token: dated a minute back for clock drift and good for nine minutes, under GitHub's limit of ten. */
export async function signAppJwt(appId: string, key: CryptoKey, now: Date): Promise<string> {
  const seconds: number = Math.floor(now.getTime() / 1000);
  const encoder: TextEncoder = new TextEncoder();
  const signed: string = [{ alg: "RS256", typ: "JWT" }, { iat: seconds - 60, exp: seconds + 540, iss: appId }]
    .map((part: object): string => base64Url(encoder.encode(JSON.stringify(part))))
    .join(".");
  const signature: ArrayBuffer = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signed));
  return `${signed}.${base64Url(new Uint8Array(signature))}`;
}
