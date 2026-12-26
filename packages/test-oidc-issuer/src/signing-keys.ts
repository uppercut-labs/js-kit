// Signing keys made for one test, and JSON Web Tokens signed with them. Web Crypto alone.

export type SigningAlgorithm = "ES256" | "EdDSA" | "RS256";
export type JsonObject = Readonly<Record<string, unknown>>;

export type SigningKey = {
  readonly keyId: string;
  readonly algorithm: SigningAlgorithm;
  readonly privateKey: CryptoKey;
  /** The public half, as a JWKS lists it. */
  readonly publicJwk: JsonObject;
};

type AlgorithmParameters = {
  readonly generate: AlgorithmIdentifier | EcKeyGenParams | RsaHashedKeyGenParams;
  readonly sign: AlgorithmIdentifier | EcdsaParams;
};

const PARAMETERS: Readonly<Record<SigningAlgorithm, AlgorithmParameters>> = {
  ES256: { generate: { name: "ECDSA", namedCurve: "P-256" }, sign: { name: "ECDSA", hash: "SHA-256" } },
  EdDSA: { generate: { name: "Ed25519" }, sign: { name: "Ed25519" } },
  RS256: {
    generate: {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    sign: { name: "RSASSA-PKCS1-v1_5" },
  },
};
/** The members that are public for all three key types. Everything else in an exported key is private. */
const PUBLIC_MEMBERS: readonly (keyof JsonWebKey)[] = ["kty", "crv", "x", "y", "n", "e"];

function toBase64Url(bytes: Uint8Array): string {
  const binary: string = Array.from(bytes, (byte: number): string => String.fromCharCode(byte)).join("");
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function encodePart(part: JsonObject): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(part)));
}

export function randomText(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** BASE64URL(SHA-256(text)), which is also the PKCE S256 challenge of a verifier. */
export async function sha256Base64Url(text: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

export async function createSigningKey(algorithm: SigningAlgorithm, keyId: string): Promise<SigningKey> {
  const pair: CryptoKey | CryptoKeyPair = await crypto.subtle.generateKey(PARAMETERS[algorithm].generate, true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in pair)) {
    throw new Error("Web Crypto made one key where a pair was expected");
  }
  const jwk: JsonWebKey = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const members: readonly (readonly [string, unknown])[] = PUBLIC_MEMBERS.filter(
    (member: keyof JsonWebKey): boolean => jwk[member] !== undefined,
  ).map((member: keyof JsonWebKey): readonly [string, unknown] => [member, jwk[member]]);
  return {
    keyId,
    algorithm,
    privateKey: pair.privateKey,
    publicJwk: { ...Object.fromEntries(members), kid: keyId, alg: algorithm, use: "sig" },
  };
}

export async function signJwt(key: SigningKey, header: JsonObject, claims: JsonObject): Promise<string> {
  const signed: string = `${encodePart({ alg: key.algorithm, kid: key.keyId, ...header })}.${encodePart(claims)}`;
  const signature: ArrayBuffer = await crypto.subtle.sign(
    PARAMETERS[key.algorithm].sign,
    key.privateKey,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${toBase64Url(new Uint8Array(signature))}`;
}

/** A token with `"alg": "none"` and no signature, which every verifier has to refuse. */
export function unsignedJwt(header: JsonObject, claims: JsonObject): string {
  return `${encodePart({ ...header, alg: "none" })}.${encodePart(claims)}.`;
}
