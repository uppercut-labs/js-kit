const HEADER: RegExp = /^sha256=([0-9a-f]{64})$/i;

function bytesFromHex(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair: string): number => Number.parseInt(pair, 16));
}

/**
 * Whether `X-Hub-Signature-256` proves that GitHub sent this body. `body` must be the request body exactly
 * as it arrived. Several secrets may be given while one is being replaced.
 */
export async function verifyGitHubSignature(
  body: string | Uint8Array,
  signatureHeader: string | null,
  secrets: string | readonly string[],
): Promise<boolean> {
  const secretList: readonly string[] = typeof secrets === "string" ? [secrets] : secrets;
  if (secretList.length === 0 || secretList.includes("")) throw new TypeError("A webhook secret is missing or empty");
  const hex: string | undefined = HEADER.exec(signatureHeader ?? "")?.[1];
  if (hex === undefined) return false;
  const signature: Uint8Array<ArrayBuffer> = bytesFromHex(hex);
  const encoder: TextEncoder = new TextEncoder();
  const bytes: Uint8Array<ArrayBuffer> = typeof body === "string" ? encoder.encode(body) : Uint8Array.from(body);
  let isMatch: boolean = false;
  for (const secret of secretList) {
    const key: CryptoKey = await crypto.subtle.importKey(
      "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
    );
    // Web Crypto compares in constant time.
    isMatch = (await crypto.subtle.verify("HMAC", key, signature, bytes)) || isMatch;
  }
  return isMatch;
}
