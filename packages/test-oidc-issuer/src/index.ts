// An OpenID Connect provider for tests. It checks what a real one checks, and a test can make it
// hand out tokens that a correct application must refuse.

import {
  createSigningKey,
  randomText,
  sha256Base64Url,
  signJwt,
  unsignedJwt,
  type JsonObject,
  type SigningAlgorithm,
  type SigningKey,
} from "./signing-keys.js";

export type { JsonObject, SigningAlgorithm } from "./signing-keys.js";

export type TestClient = {
  readonly id: string;
  /** Leave it out for a public client, such as a mobile app. */
  readonly secret?: string;
  /** When given, authorize takes only these. Otherwise it takes any address. */
  readonly redirectUris?: readonly string[];
};

/** Who signs in. Every member is a claim of the ID token and of userinfo. */
export type TestUser = JsonObject & { readonly sub: string };

export type TestIssuerOptions = {
  /** The issuer URL, with a path if the real one has one, and no slash at the end. */
  readonly issuer?: string;
  readonly client?: TestClient;
  readonly user?: TestUser;
  readonly algorithm?: SigningAlgorithm;
  /** The clock for `iat`, `exp`, `auth_time` and expiry. */
  readonly now?: () => Date;
};

/**
 * `current`: the key the JWKS lists. `previous`: the one before the last `rotateKey()`. `stranger`: a key
 * the issuer never had, under the current key's id. `nobody`: `"alg": "none"` and no signature.
 */
export type Signer = "current" | "nobody" | "previous" | "stranger";

export type TokenOptions = {
  /**
   * Put over the token's own claims, last of all. `undefined` takes a claim out. So `{ aud: "other" }`
   * is a token for someone else and `{ nonce: undefined }` one without a nonce.
   */
  readonly claims?: JsonObject;
  /** 3600 by default. A negative number makes a token that has already expired. */
  readonly expiresInSeconds?: number;
  readonly signedBy?: Signer;
};

export type SignInOptions = {
  /** Claims for this sign-in, over the issuer's user. */
  readonly user?: JsonObject;
  readonly idToken?: TokenOptions;
  readonly accessToken?: TokenOptions;
};

export type Endpoint = "authorize" | "discovery" | "end-session" | "jwks" | "token" | "userinfo";

export type IssuerRequest = {
  readonly endpoint: Endpoint | "unknown";
  readonly method: string;
  readonly path: string;
  /** Whether the caller passed an AbortSignal, which is how a timeout looks from here. */
  readonly hadSignal: boolean;
};

/** Answers in place of an endpoint. `usual` gives the answer it would have had. Throw to fail like a dead network. */
export type EndpointAnswer = (request: Request, usual: () => Promise<Response>) => Promise<Response> | Response;

export type RotateOptions = {
  /** Also lists the previous key in the JWKS, as a provider does while old tokens are still about. */
  readonly keepPrevious?: boolean;
};

export type TestIssuer = {
  readonly issuer: string;
  readonly client: TestClient;
  /** Give this to the application as its `fetch`. It throws for any address but the issuer's. */
  readonly fetch: typeof fetch;
  /** The same, with every request that is not for one of the issuer's endpoints passed on. */
  readonly fetchOr: (elsewhere: typeof fetch) => typeof fetch;
  /**
   * Does what a person does at the provider. Takes the URL the application redirected to and answers
   * the callback URL to open next. Throws when the provider would have refused the request.
   */
  readonly signIn: (authorizeUrl: URL | string, options?: SignInOptions) => Promise<URL>;
  /** The callback URL after the person said no. */
  readonly deny: (authorizeUrl: URL | string, error?: string) => Promise<URL>;
  /** An ID token outside any sign-in, for testing a verifier alone. */
  readonly idToken: (options?: TokenOptions) => Promise<string>;
  /** An access token outside any sign-in. userinfo takes it if it is good. */
  readonly accessToken: (options?: TokenOptions) => Promise<string>;
  readonly rotateKey: (options?: RotateOptions) => Promise<void>;
  /** Ends every access token issued so far, as signing out at the provider does. */
  readonly revokeAccess: () => void;
  /** Answers an endpoint another way until `restore`. */
  readonly replace: (endpoint: Endpoint, answer: EndpointAnswer) => void;
  readonly restore: (endpoint: Endpoint) => void;
  /** Every request so far, oldest first. */
  readonly requests: readonly IssuerRequest[];
};

type AuthorizeRequest = {
  readonly redirectUri: string;
  readonly state: string | null;
  readonly nonce: string | null;
  readonly codeChallenge: string;
  readonly scope: string;
  readonly resources: readonly string[];
};
type Grant = AuthorizeRequest & { readonly expiresAtMs: number; readonly signIn: SignInOptions };
type AccessGrant = { readonly user: JsonObject; readonly expiresAtMs: number };

/** A refusal that goes back to the application on its redirect address. */
type AuthorizeRefusal = { readonly kind: "refused"; readonly error: string; readonly description: string };
type AuthorizeAccepted = { readonly kind: "accepted"; readonly request: AuthorizeRequest };
type AuthorizeOutcome = AuthorizeAccepted | AuthorizeRefusal;

const DEFAULT_CLIENT: TestClient = { id: "test-client", secret: "test-client-secret" };
const DEFAULT_USER: TestUser = {
  sub: "user-1",
  name: "Test User",
  email: "user-1@example.test",
  email_verified: true,
};
const CODE_LIFETIME_MS: number = 60_000;
const TOKEN_LIFETIME_SECONDS: number = 3_600;
const ENDPOINT_PATHS: Readonly<Record<Endpoint, string>> = {
  discovery: "/.well-known/openid-configuration",
  authorize: "/authorize",
  token: "/token",
  userinfo: "/userinfo",
  jwks: "/jwks",
  "end-session": "/end-session",
};
const ENDPOINTS: readonly Endpoint[] = ["discovery", "authorize", "token", "userinfo", "jwks", "end-session"];

function oauthError(status: number, error: string, description: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error, error_description: description }, { status, headers });
}

function redirect(url: URL): Response {
  return new Response(null, { status: 302, headers: { location: url.href } });
}

/** Both halves of client_secret_basic are form-encoded before they are joined (RFC 6749, section 2.3.1). */
function readBasicCredentials(authorization: string | null): readonly [string, string] | undefined {
  const encoded: string | undefined = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization ?? "")?.[1];
  try {
    const [id, secret]: readonly string[] = atob(encoded ?? "")
      .split(":", 2)
      .map((half: string): string => decodeURIComponent(half.replaceAll("+", " ")));
    return id === undefined || secret === undefined ? undefined : [id, secret];
  } catch {
    // Not base64, or a stray percent sign: no credentials that anyone could have meant.
    return undefined;
  }
}

function parseIssuer(issuer: string): string {
  const url: URL = new URL(issuer);
  if (issuer.endsWith("/") || url.search !== "" || url.hash !== "") {
    throw new Error("issuer must be a URL with no slash, query or fragment at the end");
  }
  return issuer;
}

export async function createTestIssuer(options: TestIssuerOptions = {}): Promise<TestIssuer> {
  const issuer: string = parseIssuer(options.issuer ?? "https://issuer.example.test");
  const client: TestClient = options.client ?? DEFAULT_CLIENT;
  const user: TestUser = options.user ?? DEFAULT_USER;
  const algorithm: SigningAlgorithm = options.algorithm ?? "ES256";
  const now: () => Date = options.now ?? ((): Date => new Date());

  let keyCount: number = 1;
  let currentKey: SigningKey = await createSigningKey(algorithm, "test-key-1");
  let previousKey: SigningKey | undefined;
  let listedKeys: readonly SigningKey[] = [currentKey];
  let grants: Map<string, Grant> = new Map();
  let accessGrants: Map<string, AccessGrant> = new Map();
  let answers: Map<Endpoint, EndpointAnswer> = new Map();
  let requests: IssuerRequest[] = [];

  function nowSeconds(): number {
    return Math.floor(now().getTime() / 1000);
  }

  function endpointUrl(endpoint: Endpoint): string {
    return issuer + ENDPOINT_PATHS[endpoint];
  }

  async function signedToken(typ: string, ownClaims: JsonObject, token: TokenOptions): Promise<string> {
    const issuedAt: number = nowSeconds();
    const claims: JsonObject = {
      iss: issuer,
      iat: issuedAt,
      exp: issuedAt + (token.expiresInSeconds ?? TOKEN_LIFETIME_SECONDS),
      ...ownClaims,
      ...token.claims,
    };
    switch (token.signedBy ?? "current") {
      case "current":
        return signJwt(currentKey, { typ }, claims);
      case "previous":
        if (previousKey === undefined) {
          throw new Error('signedBy "previous" needs a rotateKey() first');
        }
        return signJwt(previousKey, { typ }, claims);
      case "stranger":
        return signJwt(await createSigningKey(algorithm, currentKey.keyId), { typ }, claims);
      case "nobody":
        return unsignedJwt({ typ, kid: currentKey.keyId }, claims);
    }
  }

  async function idToken(token: TokenOptions = {}): Promise<string> {
    return signedToken("JWT", { ...user, aud: client.id, auth_time: nowSeconds() }, token);
  }

  async function issueAccessToken(
    owner: JsonObject,
    scope: string,
    resources: readonly string[],
    token: TokenOptions,
  ): Promise<string> {
    const audience: readonly string[] | string = resources.length > 1 ? resources : (resources[0] ?? issuer);
    const text: string = await signedToken(
      "at+jwt",
      { sub: owner["sub"], aud: audience, client_id: client.id, scope, jti: randomText() },
      token,
    );
    if ((token.signedBy ?? "current") === "current") {
      const lifetimeSeconds: number = token.expiresInSeconds ?? TOKEN_LIFETIME_SECONDS;
      accessGrants.set(text, {
        user: { ...owner, ...(token.claims?.["sub"] === undefined ? {} : { sub: token.claims["sub"] }) },
        expiresAtMs: now().getTime() + lifetimeSeconds * 1000,
      });
    }
    return text;
  }

  /** The checks a provider makes before anyone sees a sign-in page. */
  function checkAuthorize(parameters: URLSearchParams, redirectUri: string): AuthorizeOutcome {
    const codeChallenge: string = parameters.get("code_challenge") ?? "";
    const scope: string = parameters.get("scope") ?? "";
    const problems: readonly (readonly [boolean, string, string])[] = [
      [parameters.get("response_type") !== "code", "unsupported_response_type", "response_type must be code"],
      [!scope.split(" ").includes("openid"), "invalid_scope", "scope must include openid"],
      [parameters.get("code_challenge_method") !== "S256", "invalid_request", "code_challenge_method must be S256"],
      [!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge), "invalid_request", "code_challenge must be a base64url SHA-256"],
    ];
    const problem: readonly [boolean, string, string] | undefined = problems.find(
      ([isWrong]: readonly [boolean, string, string]): boolean => isWrong,
    );
    if (problem !== undefined) {
      return { kind: "refused", error: problem[1], description: problem[2] };
    }
    return {
      kind: "accepted",
      request: {
        redirectUri,
        state: parameters.get("state"),
        nonce: parameters.get("nonce"),
        codeChallenge,
        scope,
        resources: parameters.getAll("resource"),
      },
    };
  }

  /** An unknown client or redirect address gets an error page. Sending people there would help an attacker. */
  function readRedirectUri(parameters: URLSearchParams): string {
    const redirectUri: string = parameters.get("redirect_uri") ?? "";
    if (parameters.get("client_id") !== client.id) {
      throw new Error(`client_id must be ${client.id}`);
    }
    if (!URL.canParse(redirectUri) || client.redirectUris?.includes(redirectUri) === false) {
      throw new Error("redirect_uri is not one the client registered");
    }
    return redirectUri;
  }

  function callbackUrl(redirectUri: string, state: string | null, parameters: Readonly<Record<string, string>>): URL {
    let url: URL = new URL(redirectUri);
    for (const [name, value] of Object.entries(parameters)) {
      url.searchParams.set(name, value);
    }
    if (state !== null) {
      url.searchParams.set("state", state);
    }
    url.searchParams.set("iss", issuer);
    return url;
  }

  function parseAuthorizeUrl(authorizeUrl: URL | string): URLSearchParams {
    const url: URL = new URL(authorizeUrl);
    if (url.origin + url.pathname !== endpointUrl("authorize")) {
      throw new Error(`Not this issuer's authorize address: ${url.origin}${url.pathname}`);
    }
    return url.searchParams;
  }

  function issueCode(request: AuthorizeRequest, signInOptions: SignInOptions): URL {
    const code: string = randomText();
    grants.set(code, { ...request, signIn: signInOptions, expiresAtMs: now().getTime() + CODE_LIFETIME_MS });
    return callbackUrl(request.redirectUri, request.state, { code });
  }

  async function signIn(authorizeUrl: URL | string, signInOptions: SignInOptions = {}): Promise<URL> {
    const parameters: URLSearchParams = parseAuthorizeUrl(authorizeUrl);
    const outcome: AuthorizeOutcome = checkAuthorize(parameters, readRedirectUri(parameters));
    if (outcome.kind === "refused") {
      throw new Error(`The issuer refused the authorize request: ${outcome.error}, ${outcome.description}`);
    }
    return issueCode(outcome.request, signInOptions);
  }

  async function deny(authorizeUrl: URL | string, error: string = "access_denied"): Promise<URL> {
    const parameters: URLSearchParams = parseAuthorizeUrl(authorizeUrl);
    return callbackUrl(readRedirectUri(parameters), parameters.get("state"), { error });
  }

  function answerDiscovery(): Response {
    return Response.json({
      issuer,
      authorization_endpoint: endpointUrl("authorize"),
      token_endpoint: endpointUrl("token"),
      userinfo_endpoint: endpointUrl("userinfo"),
      jwks_uri: endpointUrl("jwks"),
      end_session_endpoint: endpointUrl("end-session"),
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: [algorithm],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported:
        client.secret === undefined ? ["none"] : ["client_secret_basic", "client_secret_post"],
      authorization_response_iss_parameter_supported: true,
    });
  }

  /** A browser that opens the authorize address signs in as the issuer's user without a page in between. */
  function answerAuthorize(request: Request): Response {
    const parameters: URLSearchParams = new URL(request.url).searchParams;
    let redirectUri: string;
    try {
      redirectUri = readRedirectUri(parameters);
    } catch (error: unknown) {
      return new Response(error instanceof Error ? error.message : "Bad request", { status: 400 });
    }
    const outcome: AuthorizeOutcome = checkAuthorize(parameters, redirectUri);
    return redirect(
      outcome.kind === "accepted"
        ? issueCode(outcome.request, {})
        : callbackUrl(redirectUri, parameters.get("state"), {
            error: outcome.error,
            error_description: outcome.description,
          }),
    );
  }

  function isClient(request: Request, form: URLSearchParams): boolean {
    if (client.secret === undefined) {
      return form.get("client_id") === client.id;
    }
    const [id, secret]: readonly (string | null)[] = readBasicCredentials(request.headers.get("authorization")) ?? [
      form.get("client_id"),
      form.get("client_secret"),
    ];
    return id === client.id && secret === client.secret;
  }

  async function answerToken(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return oauthError(405, "invalid_request", "The token endpoint takes POST", { allow: "POST" });
    }
    const form: URLSearchParams = new URLSearchParams(await request.text());
    if (!isClient(request, form)) {
      return oauthError(401, "invalid_client", "Unknown client, or a wrong secret", { "www-authenticate": "Basic" });
    }
    if (form.get("grant_type") !== "authorization_code") {
      return oauthError(400, "unsupported_grant_type", "grant_type must be authorization_code");
    }
    const code: string = form.get("code") ?? "";
    const grant: Grant | undefined = grants.get(code);
    // Spent by the attempt, right or wrong, so a second one with the same code never works.
    grants.delete(code);
    if (grant === undefined || grant.expiresAtMs <= now().getTime()) {
      return oauthError(400, "invalid_grant", "The code is unknown, spent or expired");
    }
    if (form.get("redirect_uri") !== grant.redirectUri) {
      return oauthError(400, "invalid_grant", "redirect_uri is not the one the code was issued for");
    }
    const verifier: string = form.get("code_verifier") ?? "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || (await sha256Base64Url(verifier)) !== grant.codeChallenge) {
      return oauthError(400, "invalid_grant", "code_verifier does not match the code_challenge");
    }
    return answerWithTokens(grant, form);
  }

  async function answerWithTokens(grant: Grant, form: URLSearchParams): Promise<Response> {
    const owner: JsonObject = { ...user, ...grant.signIn.user };
    const requested: readonly string[] = form.getAll("resource");
    const nonceClaim: JsonObject = grant.nonce === null ? {} : { nonce: grant.nonce };
    const idTokenOptions: TokenOptions = grant.signIn.idToken ?? {};
    const accessTokenOptions: TokenOptions = grant.signIn.accessToken ?? {};
    return Response.json(
      {
        access_token: await issueAccessToken(
          owner,
          grant.scope,
          requested.length > 0 ? requested : grant.resources,
          accessTokenOptions,
        ),
        token_type: "Bearer",
        expires_in: accessTokenOptions.expiresInSeconds ?? TOKEN_LIFETIME_SECONDS,
        scope: grant.scope,
        id_token: await idToken({ ...idTokenOptions, claims: { ...owner, ...nonceClaim, ...idTokenOptions.claims } }),
      },
      { headers: { "cache-control": "no-store" } },
    );
  }

  function answerUserinfo(request: Request): Response {
    const token: string = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    const grant: AccessGrant | undefined = accessGrants.get(token);
    if (grant === undefined || grant.expiresAtMs <= now().getTime()) {
      return oauthError(401, "invalid_token", "The access token is unknown, ended or expired", {
        "www-authenticate": 'Bearer error="invalid_token"',
      });
    }
    return Response.json(grant.user);
  }

  function answerEndSession(request: Request): Response {
    accessGrants.clear();
    const target: string | null = new URL(request.url).searchParams.get("post_logout_redirect_uri");
    return target !== null && URL.canParse(target) ? redirect(new URL(target)) : new Response("Signed out");
  }

  async function answerAsUsual(endpoint: Endpoint, request: Request): Promise<Response> {
    switch (endpoint) {
      case "discovery":
        return answerDiscovery();
      case "authorize":
        return answerAuthorize(request);
      case "token":
        return answerToken(request);
      case "userinfo":
        return answerUserinfo(request);
      case "jwks":
        return Response.json({ keys: listedKeys.map((key: SigningKey): JsonObject => key.publicJwk) });
      case "end-session":
        return answerEndSession(request);
    }
  }

  function findEndpoint(url: URL): Endpoint | undefined {
    return ENDPOINTS.find((endpoint: Endpoint): boolean => url.origin + url.pathname === endpointUrl(endpoint));
  }

  function createFetch(elsewhere: typeof fetch | undefined): typeof fetch {
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url: URL = new URL(input instanceof Request ? input.url : input);
      const endpoint: Endpoint | undefined = findEndpoint(url);
      if (endpoint === undefined && elsewhere !== undefined) {
        return elsewhere(input, init);
      }
      if (url.origin !== new URL(issuer).origin) {
        throw new Error(`The test issuer was asked for ${url.origin}${url.pathname}`);
      }
      const request: Request = new Request(input, init);
      requests.push({
        endpoint: endpoint ?? "unknown",
        method: request.method,
        path: url.pathname,
        hadSignal: init?.signal instanceof AbortSignal,
      });
      if (endpoint === undefined) {
        return new Response("Not found", { status: 404 });
      }
      const usual: () => Promise<Response> = async (): Promise<Response> => answerAsUsual(endpoint, request);
      return answers.get(endpoint)?.(request, usual) ?? usual();
    };
  }

  return {
    issuer,
    client,
    fetch: createFetch(undefined),
    fetchOr: createFetch,
    signIn,
    deny,
    idToken,
    accessToken: async (token: TokenOptions = {}): Promise<string> =>
      issueAccessToken(user, "openid profile email", [], token),
    rotateKey: async (rotate: RotateOptions = {}): Promise<void> => {
      keyCount += 1;
      previousKey = currentKey;
      currentKey = await createSigningKey(algorithm, `test-key-${keyCount}`);
      listedKeys = rotate.keepPrevious === true ? [currentKey, previousKey] : [currentKey];
    },
    revokeAccess: (): void => accessGrants.clear(),
    replace: (endpoint: Endpoint, answer: EndpointAnswer): void => {
      answers.set(endpoint, answer);
    },
    restore: (endpoint: Endpoint): void => {
      answers.delete(endpoint);
    },
    requests,
  };
}
