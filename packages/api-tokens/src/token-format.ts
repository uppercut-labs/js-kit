// What a token looks like, and the digest a database keeps instead of it.

/** Which part of the token the stored digest covers. */
export type DigestInput = "secret" | "whole-token";
/** The public id inside a token, when it has one. */
export type TokenIdStyle = "hex16" | "none" | "uuid";

export type TokenFormatOptions = {
  /** Starts every token, so that people and secret scanners know what it is: small letters and digits. */
  readonly prefix: string;
  /** The words a token may carry after its prefix, such as `["api", "agent"]`. */
  readonly kinds?: readonly string[];
  /** Puts a public id in the token. `none` is the default. */
  readonly idStyle?: TokenIdStyle;
  /** Between the parts. `_` is the default, and lets a double click select the whole token. */
  readonly separator?: "." | "_";
  /** Random bytes in the secret part. 32 is the default. */
  readonly secretBytes?: 24 | 32;
  /** `whole-token` is the default. */
  readonly digestInput?: DigestInput;
  /**
   * A server secret of at least 32 characters. With it the digest is an HMAC, so a stolen table alone
   * cannot be used to check guesses. Changing it ends every token.
   */
  readonly pepper?: string;
};

export type MintedToken = {
  /** The token itself. Show it once and keep it nowhere. */
  readonly token: string;
  /** The public id inside the token, or a new UUID when the format has none. */
  readonly id: string;
  /** Everything before the secret and four characters of it, so that a person can tell tokens apart. */
  readonly hint: string;
};

export type ParsedToken = {
  readonly kind: string | null;
  readonly id: string | null;
  readonly secret: string;
};

export type TokenFormat = {
  readonly mint: (kind?: string) => MintedToken;
  /** The parts, or `undefined` when the text is not exactly one well-formed token. */
  readonly parse: (text: string) => ParsedToken | undefined;
  /** Whether the text starts like one of these tokens. Tells it from a JWT or another product's token. */
  readonly hasPrefix: (text: string) => boolean;
  /** 64 small-letter hex digits to store and to look up. Throws for a text that is not a token. */
  readonly digest: (token: string) => Promise<string>;
};

const HINT_SECRET_LETTERS: number = 4;
const SHORTEST_PEPPER: number = 32;
const WORD: RegExp = /^[a-z][a-z0-9]{1,30}$/;
const ID_PATTERNS: Readonly<Record<TokenIdStyle, string>> = {
  none: "",
  hex16: "[0-9a-f]{16}",
  uuid: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
};

function randomBytes(count: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(count));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte: number): string => byte.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(bytes: Uint8Array): string {
  const binary: string = Array.from(bytes, (byte: number): string => String.fromCharCode(byte)).join("");
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function mintId(style: TokenIdStyle): string {
  return style === "hex16" ? toHex(randomBytes(8)) : crypto.randomUUID();
}

function checkOptions(options: TokenFormatOptions): void {
  if (!WORD.test(options.prefix)) {
    throw new Error("A token prefix must be 2 to 31 small letters and digits, starting with a letter");
  }
  if (options.kinds?.length === 0 || options.kinds?.some((kind: string): boolean => !WORD.test(kind)) === true) {
    throw new Error("Token kinds must be 2 to 31 small letters and digits, starting with a letter");
  }
  if (options.pepper !== undefined && options.pepper.length < SHORTEST_PEPPER) {
    throw new Error(`The token pepper must be at least ${SHORTEST_PEPPER} characters`);
  }
}

export function createTokenFormat(options: TokenFormatOptions): TokenFormat {
  checkOptions(options);
  const { prefix, kinds, pepper }: TokenFormatOptions = options;
  const separator: "." | "_" = options.separator ?? "_";
  const idStyle: TokenIdStyle = options.idStyle ?? "none";
  const secretBytes: number = options.secretBytes ?? 32;
  const digestInput: DigestInput = options.digestInput ?? "whole-token";
  const secretLetters: number = Math.ceil((secretBytes * 8) / 6);
  const pattern: RegExp = new RegExp(
    `^${[
      prefix,
      ...(kinds === undefined ? [] : [`(?<kind>${kinds.join("|")})`]),
      ...(idStyle === "none" ? [] : [`(?<id>${ID_PATTERNS[idStyle]})`]),
      `(?<secret>[A-Za-z0-9_-]{${secretLetters}})`,
    ].join(separator === "." ? "\\." : "_")}$`,
  );

  function mint(kind?: string): MintedToken {
    if (kinds === undefined ? kind !== undefined : kind === undefined || !kinds.includes(kind)) {
      throw new Error(kinds === undefined ? "This token format has no kinds" : `kind must be one of: ${kinds.join(", ")}`);
    }
    const id: string = mintId(idStyle);
    const head: string = [prefix, ...(kind === undefined ? [] : [kind]), ...(idStyle === "none" ? [] : [id]), ""].join(
      separator,
    );
    const secret: string = toBase64Url(randomBytes(secretBytes));
    return { token: head + secret, id, hint: head + secret.slice(0, HINT_SECRET_LETTERS) };
  }

  function parse(text: string): ParsedToken | undefined {
    const parts: Readonly<Record<string, string | undefined>> | undefined = pattern.exec(text)?.groups;
    const secret: string | undefined = parts?.["secret"];
    if (secret === undefined) {
      return undefined;
    }
    return { kind: parts?.["kind"] ?? null, id: parts?.["id"] ?? null, secret };
  }

  function hasPrefix(text: string): boolean {
    return text.startsWith(prefix + separator);
  }

  async function digest(token: string): Promise<string> {
    const parsed: ParsedToken | undefined = parse(token);
    if (parsed === undefined) {
      throw new Error("Only a well-formed token has a digest");
    }
    const input: Uint8Array<ArrayBuffer> = new TextEncoder().encode(digestInput === "secret" ? parsed.secret : token);
    if (pepper === undefined) {
      return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", input)));
    }
    const key: CryptoKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(pepper),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, input)));
  }

  return { mint, parse, hasPrefix, digest };
}
