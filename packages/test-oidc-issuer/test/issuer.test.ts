import { createLocalJWKSet, createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload } from "jose";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createTestIssuer,
  type EndpointAnswer,
  type IssuerRequest,
  type SigningAlgorithm,
  type TestIssuer,
  type TokenOptions,
} from "../src/index.js";

const CALLBACK: string = "https://app.example.test/callback";
// The verifier and challenge of RFC 7636, appendix B, so the PKCE check is not tested against itself.
const VERIFIER: string = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE: string = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const START: Date = new Date("2026-06-01T12:00:00.000Z");
const START_SECONDS: number = START.getTime() / 1000;

let now: Date = START;
let issuer: TestIssuer;

function authorizeUrl(changes: Readonly<Record<string, string | undefined>> = {}, target: TestIssuer = issuer): string {
  let url: URL = new URL(`${target.issuer}/authorize`);
  const parameters: Readonly<Record<string, string | undefined>> = {
    response_type: "code",
    client_id: target.client.id,
    redirect_uri: CALLBACK,
    scope: "openid email",
    state: "state-1",
    nonce: "nonce-1",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    ...changes,
  };
  for (const [name, value] of Object.entries(parameters)) {
    if (value !== undefined) {
      url.searchParams.set(name, value);
    }
  }
  return url.href;
}

type TokenAnswer = { readonly status: number; readonly body: Readonly<Record<string, unknown>> };

async function exchange(
  code: string,
  changes: Readonly<Record<string, string>> = {},
  authorization: string = `Basic ${btoa("test-client:test-client-secret")}`,
): Promise<TokenAnswer> {
  const response: Response = await issuer.fetch(`${issuer.issuer}/token`, {
    method: "POST",
    headers: authorization === "" ? {} : { authorization },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CALLBACK,
      code_verifier: VERIFIER,
      ...changes,
    }),
  });
  const body: unknown = await response.json();
  return { status: response.status, body: typeof body === "object" && body !== null ? { ...body } : {} };
}

function codeOf(callback: URL): string {
  return callback.searchParams.get("code") ?? "";
}

async function verify(token: unknown, audience: string = "test-client"): Promise<JWTPayload> {
  const jwks: unknown = await (await issuer.fetch(`${issuer.issuer}/jwks`)).json();
  const { payload }: { readonly payload: JWTPayload } = await jwtVerify(
    String(token),
    // The issuer's own answer, checked by jose as it reads it.
    createLocalJWKSet(Object.assign({ keys: [] }, jwks)),
    { issuer: issuer.issuer, audience, currentDate: now },
  );
  return payload;
}

beforeEach(async (): Promise<void> => {
  now = START;
  issuer = await createTestIssuer({ now: (): Date => now });
});

describe("a sign-in that goes well", (): void => {
  it("brings back a code and the state, and swaps the code for signed tokens", async (): Promise<void> => {
    const callback: URL = await issuer.signIn(authorizeUrl({ resource: "https://api.example.test" }));
    expect(callback.origin + callback.pathname).toBe(CALLBACK);
    expect(callback.searchParams.get("state")).toBe("state-1");
    expect(callback.searchParams.get("iss")).toBe(issuer.issuer);

    const { status, body }: TokenAnswer = await exchange(codeOf(callback));
    expect(status).toBe(200);
    expect(await verify(body["id_token"])).toEqual({
      iss: issuer.issuer,
      aud: "test-client",
      sub: "user-1",
      name: "Test User",
      email: "user-1@example.test",
      email_verified: true,
      nonce: "nonce-1",
      auth_time: START_SECONDS,
      iat: START_SECONDS,
      exp: START_SECONDS + 3600,
    });
    expect(await verify(body["access_token"], "https://api.example.test")).toMatchObject({
      sub: "user-1",
      client_id: "test-client",
      scope: "openid email",
    });
    const userinfo: Response = await issuer.fetch(`${issuer.issuer}/userinfo`, {
      headers: { authorization: `Bearer ${String(body["access_token"])}` },
    });
    expect(await userinfo.json()).toMatchObject({ sub: "user-1", email: "user-1@example.test" });
  });

  it.each<SigningAlgorithm>(["ES256", "EdDSA", "RS256"])("signs with %s, and lists only public keys", async (algorithm: SigningAlgorithm): Promise<void> => {
    issuer = await createTestIssuer({ algorithm, now: (): Date => now });
    expect(await verify(await issuer.idToken())).toMatchObject({ sub: "user-1" });
    const text: string = await (await issuer.fetch(`${issuer.issuer}/jwks`)).text();
    expect(text).toContain(`"alg":"${algorithm}"`);
    expect(text).not.toMatch(/"(d|p|q|dp|dq|qi)":/);
  });

  it("signs in someone else for one sign-in, everywhere at once", async (): Promise<void> => {
    const callback: URL = await issuer.signIn(authorizeUrl(), { user: { sub: "user-2", email: undefined } });
    const { body }: TokenAnswer = await exchange(codeOf(callback));
    const claims: JWTPayload = await verify(body["id_token"]);
    expect(claims.sub).toBe("user-2");
    expect(claims).not.toHaveProperty("email");
    const userinfo: Response = await issuer.fetch(`${issuer.issuer}/userinfo`, {
      headers: { authorization: `Bearer ${String(body["access_token"])}` },
    });
    expect(await userinfo.json()).toEqual({ sub: "user-2", name: "Test User", email_verified: true });
  });

  it("takes a client secret with odd letters, encoded the way the standard says", async (): Promise<void> => {
    const secret: string = "p:ss +%é";
    issuer = await createTestIssuer({ client: { id: "app/1", secret }, now: (): Date => now });
    const encoded: string = `${encodeURIComponent("app/1")}:${encodeURIComponent(secret).replaceAll("%20", "+")}`;
    const first: URL = await issuer.signIn(authorizeUrl());
    expect((await exchange(codeOf(first), {}, `Basic ${btoa(encoded)}`)).status).toBe(200);
    const second: URL = await issuer.signIn(authorizeUrl());
    expect((await exchange(codeOf(second), { client_id: "app/1", client_secret: secret }, "")).status).toBe(200);
  });

  it("asks a public client for no secret", async (): Promise<void> => {
    issuer = await createTestIssuer({ client: { id: "phone" }, now: (): Date => now });
    const callback: URL = await issuer.signIn(authorizeUrl());
    expect((await exchange(codeOf(callback), { client_id: "phone" }, "")).status).toBe(200);
    const other: URL = await issuer.signIn(authorizeUrl());
    expect((await exchange(codeOf(other), { client_id: "tablet" }, "")).status).toBe(401);
  });
});

describe("mistakes an application can make", (): void => {
  it.each([
    ["no PKCE challenge", { code_challenge: undefined }, "code_challenge must be"],
    ["the plain PKCE method", { code_challenge_method: "plain" }, "must be S256"],
    ["the verifier sent as the challenge, padded", { code_challenge: `${CHALLENGE}=` }, "code_challenge must be"],
    ["no openid scope", { scope: "email" }, "scope must include openid"],
    ["the implicit flow", { response_type: "token" }, "response_type must be code"],
    ["another client", { client_id: "someone-else" }, "client_id must be test-client"],
    ["no redirect address", { redirect_uri: undefined }, "redirect_uri is not one"],
  ])("signIn throws for %s", async (_name: string, changes: Readonly<Record<string, string | undefined>>, message: string): Promise<void> => {
    await expect(issuer.signIn(authorizeUrl(changes))).rejects.toThrow(message);
  });

  it("signIn throws for a redirect address the client did not register, and for another host's page", async (): Promise<void> => {
    const strict: TestIssuer = await createTestIssuer({ client: { id: "app", redirectUris: [CALLBACK] } });
    await expect(strict.signIn(authorizeUrl({}, strict))).resolves.toBeInstanceOf(URL);
    await expect(strict.signIn(authorizeUrl({ redirect_uri: `${CALLBACK}/evil` }, strict))).rejects.toThrow("registered");
    await expect(issuer.signIn("https://elsewhere.example.test/authorize")).rejects.toThrow("Not this issuer's");
  });

  it.each([
    ["another verifier", { code_verifier: "x".repeat(43) }, undefined, 400, "invalid_grant"],
    ["no verifier", { code_verifier: "" }, undefined, 400, "invalid_grant"],
    ["the challenge sent as the verifier", { code_verifier: CHALLENGE }, undefined, 400, "invalid_grant"],
    ["another redirect address", { redirect_uri: `${CALLBACK}2` }, undefined, 400, "invalid_grant"],
    ["a code that was never issued", { code: "made-up" }, undefined, 400, "invalid_grant"],
    ["another grant type", { grant_type: "password" }, undefined, 400, "unsupported_grant_type"],
    ["a wrong secret", {}, `Basic ${btoa("test-client:wrong")}`, 401, "invalid_client"],
    ["no client at all", {}, "", 401, "invalid_client"],
    ["credentials that are not base64", {}, "Basic %%%", 401, "invalid_client"],
  ])("the token endpoint refuses %s", async (_name: string, changes: Readonly<Record<string, string>>, authorization: string | undefined, status: number, error: string): Promise<void> => {
    const callback: URL = await issuer.signIn(authorizeUrl());
    const answer: TokenAnswer = await exchange(codeOf(callback), changes, authorization);
    expect([answer.status, answer.body["error"]]).toEqual([status, error]);
    expect(answer.body).not.toHaveProperty("id_token");
  });

  it("a code works once, and for a minute", async (): Promise<void> => {
    const once: URL = await issuer.signIn(authorizeUrl());
    expect((await exchange(codeOf(once))).status).toBe(200);
    expect((await exchange(codeOf(once))).body["error"]).toBe("invalid_grant");

    const spent: URL = await issuer.signIn(authorizeUrl());
    await exchange(codeOf(spent), { code_verifier: "x".repeat(43) });
    expect((await exchange(codeOf(spent))).body["error"]).toBe("invalid_grant");

    const late: URL = await issuer.signIn(authorizeUrl());
    now = new Date(START.getTime() + 60_000);
    expect((await exchange(codeOf(late))).body["error"]).toBe("invalid_grant");
  });

  it("the person can say no", async (): Promise<void> => {
    const callback: URL = await issuer.deny(authorizeUrl());
    expect(Object.fromEntries(callback.searchParams)).toEqual({
      error: "access_denied",
      state: "state-1",
      iss: issuer.issuer,
    });
  });
});

type BadToken = { readonly name: string; readonly token: TokenOptions; readonly message: string };

const BAD_TOKENS: readonly BadToken[] = [
  { name: "a wrong audience", token: { claims: { aud: "another-app" } }, message: '"aud"' },
  { name: "a wrong issuer", token: { claims: { iss: "https://evil.example.test" } }, message: '"iss"' },
  { name: "an expired token", token: { expiresInSeconds: -1 }, message: '"exp"' },
  { name: "a stranger's signature under the right key id", token: { signedBy: "stranger" }, message: "signature" },
  { name: "no signature", token: { signedBy: "nobody" }, message: "alg" },
];

describe("tokens an application must refuse", (): void => {
  it.each(BAD_TOKENS)("a good verifier refuses $name, alone and from a sign-in", async (bad: BadToken): Promise<void> => {
    await expect(verify(await issuer.idToken(bad.token))).rejects.toThrow(bad.message);
    await expect(verify(await issuer.accessToken(bad.token), issuer.issuer)).rejects.toThrow(bad.message);
    const callback: URL = await issuer.signIn(authorizeUrl(), { idToken: bad.token });
    const { status, body }: TokenAnswer = await exchange(codeOf(callback));
    expect(status).toBe(200);
    await expect(verify(body["id_token"])).rejects.toThrow(bad.message);
  });

  it("can change or leave out the nonce and the sign-in time", async (): Promise<void> => {
    const callback: URL = await issuer.signIn(authorizeUrl(), { idToken: { claims: { nonce: "other", auth_time: 5 } } });
    expect(await verify((await exchange(codeOf(callback))).body["id_token"])).toMatchObject({ nonce: "other", auth_time: 5 });
    const without: URL = await issuer.signIn(authorizeUrl(), { idToken: { claims: { nonce: undefined } } });
    expect(await verify((await exchange(codeOf(without))).body["id_token"])).not.toHaveProperty("nonce");
  });

  it("userinfo ends with the token, and at once when access is revoked", async (): Promise<void> => {
    async function status(token: string): Promise<number> {
      return (await issuer.fetch(`${issuer.issuer}/userinfo`, { headers: { authorization: `Bearer ${token}` } })).status;
    }
    const token: string = await issuer.accessToken({ expiresInSeconds: 60 });
    expect(await status(token)).toBe(200);
    expect(await status(await issuer.accessToken({ signedBy: "stranger" }))).toBe(401);
    expect(await status("made-up")).toBe(401);
    now = new Date(START.getTime() + 60_000);
    expect(await status(token)).toBe(401);

    const second: string = await issuer.accessToken();
    issuer.revokeAccess();
    expect(await status(second)).toBe(401);
    const third: string = await issuer.accessToken();
    const signedOut: Response = await issuer.fetch(
      `${issuer.issuer}/end-session?post_logout_redirect_uri=${encodeURIComponent("https://app.example.test/bye")}`,
    );
    expect(signedOut.headers.get("location")).toBe("https://app.example.test/bye");
    expect(await status(third)).toBe(401);
  });
});

describe("a new signing key", (): void => {
  it("is picked up by a verifier that reads the JWKS again, and ends old tokens", async (): Promise<void> => {
    issuer = await createTestIssuer();
    const keys: ReturnType<typeof createRemoteJWKSet> = createRemoteJWKSet(new URL(`${issuer.issuer}/jwks`), {
      cooldownDuration: 0,
      [customFetch]: issuer.fetch,
    });
    const before: string = await issuer.idToken();
    await jwtVerify(before, keys);
    await issuer.rotateKey();
    await jwtVerify(await issuer.idToken(), keys);
    await expect(jwtVerify(before, keys)).rejects.toThrow("no applicable key");
    await expect(jwtVerify(await issuer.idToken({ signedBy: "previous" }), keys)).rejects.toThrow("no applicable key");
    expect(issuer.requests.filter((request: IssuerRequest): boolean => request.endpoint === "jwks").length).toBeGreaterThan(1);
  });

  it("can stand beside the old one for a while", async (): Promise<void> => {
    const before: string = await issuer.idToken();
    await issuer.rotateKey({ keepPrevious: true });
    expect(await verify(before)).toMatchObject({ sub: "user-1" });
    expect(await verify(await issuer.idToken({ signedBy: "previous" }))).toMatchObject({ sub: "user-1" });
    await issuer.rotateKey({ keepPrevious: true });
    await expect(verify(before)).rejects.toThrow("no applicable key");
  });

  it("has to have happened before a previous key can sign", async (): Promise<void> => {
    await expect(issuer.idToken({ signedBy: "previous" })).rejects.toThrow("rotateKey()");
  });
});

describe("a provider that misbehaves", (): void => {
  it("answers an endpoint another way until it is restored", async (): Promise<void> => {
    const url: string = `${issuer.issuer}/.well-known/openid-configuration`;
    const elsewhere: EndpointAnswer = async (_request: Request, usual: () => Promise<Response>): Promise<Response> => {
      const document: unknown = await (await usual()).json();
      return Response.json(Object.assign({}, document, { token_endpoint: "https://evil.example.test/token" }));
    };
    issuer.replace("discovery", elsewhere);
    expect(await (await issuer.fetch(url)).json()).toMatchObject({
      issuer: issuer.issuer,
      token_endpoint: "https://evil.example.test/token",
    });
    issuer.replace("jwks", (): Response => new Response("down", { status: 502 }));
    expect((await issuer.fetch(`${issuer.issuer}/jwks`)).status).toBe(502);
    issuer.replace("jwks", (): never => {
      throw new TypeError("fetch failed");
    });
    await expect(issuer.fetch(`${issuer.issuer}/jwks`)).rejects.toThrow("fetch failed");
    issuer.restore("jwks");
    issuer.restore("discovery");
    expect((await issuer.fetch(`${issuer.issuer}/jwks`)).status).toBe(200);
    expect(await (await issuer.fetch(url)).json()).toMatchObject({ token_endpoint: `${issuer.issuer}/token` });
  });
});

describe("its address", (): void => {
  it("can be any URL with a path, and keeps every endpoint under it", async (): Promise<void> => {
    issuer = await createTestIssuer({ issuer: "https://account.example.test/api/auth", now: (): Date => now });
    const response: Response = await issuer.fetch("https://account.example.test/api/auth/.well-known/openid-configuration");
    expect(await response.json()).toMatchObject({
      issuer: "https://account.example.test/api/auth",
      jwks_uri: "https://account.example.test/api/auth/jwks",
    });
    await expect(createTestIssuer({ issuer: "https://account.example.test/" })).rejects.toThrow("no slash");
  });

  it("never lets a test reach the network by accident", async (): Promise<void> => {
    await expect(issuer.fetch("https://api.example.test/things")).rejects.toThrow("asked for https://api.example.test/things");
    expect((await issuer.fetch(`${issuer.issuer}/elsewhere`)).status).toBe(404);
  });

  it("passes on what is not its own when it is told where", async (): Promise<void> => {
    let passedOn: string[] = [];
    const together: typeof fetch = issuer.fetchOr(async (input: RequestInfo | URL): Promise<Response> => {
      passedOn.push(String(input));
      return new Response("other");
    });
    expect((await together(`${issuer.issuer}/jwks`)).status).toBe(200);
    expect(await (await together(`${issuer.issuer}/account/v1`)).text()).toBe("other");
    expect(await (await together("https://api.example.test/")).text()).toBe("other");
    expect(passedOn).toEqual([`${issuer.issuer}/account/v1`, "https://api.example.test/"]);
  });

  it("remembers what it was asked, and whether a timeout was set", async (): Promise<void> => {
    await issuer.fetch(`${issuer.issuer}/jwks`, { signal: AbortSignal.timeout(1_000) });
    await issuer.fetch(new Request(`${issuer.issuer}/token`, { method: "POST" }));
    expect(issuer.requests).toEqual([
      { endpoint: "jwks", method: "GET", path: "/jwks", hadSignal: true },
      { endpoint: "token", method: "POST", path: "/token", hadSignal: false },
    ]);
  });
});
