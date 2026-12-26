// A real client library against the issuer over HTTP, following the redirects a browser would.

import * as client from "openid-client";
import { afterEach, describe, expect, it } from "vitest";
import { serveTestIssuer, type ServedIssuer } from "../src/server.js";

const CALLBACK: string = "http://localhost:4000/callback";
let served: ServedIssuer | undefined;

afterEach(async (): Promise<void> => {
  await served?.close();
  served = undefined;
});

type Checks = {
  readonly pkceCodeVerifier: string;
  readonly expectedState: string;
  readonly expectedNonce: string;
};
type Visit = {
  readonly configuration: client.Configuration;
  readonly authorize: URL;
  readonly callback: URL;
  readonly checks: Checks;
};

/** Discovery, the authorize page and the redirect back, ready for the code exchange. */
async function visit(provider: ServedIssuer): Promise<Visit> {
  const { issuer }: ServedIssuer = provider;
  const configuration: client.Configuration = await client.discovery(
    new URL(issuer.issuer),
    issuer.client.id,
    issuer.client.secret,
    undefined,
    // openid-client refuses plain http unless it is told that this is a test.
    { execute: [client.allowInsecureRequests] },
  );
  const checks: Checks = {
    pkceCodeVerifier: client.randomPKCECodeVerifier(),
    expectedState: client.randomState(),
    expectedNonce: client.randomNonce(),
  };
  const authorize: URL = client.buildAuthorizationUrl(configuration, {
    redirect_uri: CALLBACK,
    scope: "openid email",
    state: checks.expectedState,
    nonce: checks.expectedNonce,
    code_challenge: await client.calculatePKCECodeChallenge(checks.pkceCodeVerifier),
    code_challenge_method: "S256",
  });
  const page: Response = await fetch(authorize, { redirect: "manual" });
  expect(page.status).toBe(302);
  return { configuration, authorize, callback: new URL(page.headers.get("location") ?? ""), checks };
}

describe("over HTTP, with openid-client", (): void => {
  it("signs in, reads userinfo and signs out", async (): Promise<void> => {
    served = await serveTestIssuer({ path: "/api/auth", user: { sub: "user-7", email: "seven@example.test" } });
    expect(served.issuer.issuer).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/auth$/);
    const { configuration, callback, checks }: Visit = await visit(served);
    const tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>> = await client.authorizationCodeGrant(configuration, callback, checks);
    expect(tokens.claims()).toMatchObject({ sub: "user-7", email: "seven@example.test" });
    expect(await client.fetchUserInfo(configuration, tokens.access_token, "user-7")).toMatchObject({ sub: "user-7" });

    const signOut: URL = client.buildEndSessionUrl(configuration, { post_logout_redirect_uri: CALLBACK });
    expect((await fetch(signOut, { redirect: "manual" })).headers.get("location")).toBe(CALLBACK);
    await expect(client.fetchUserInfo(configuration, tokens.access_token, "user-7")).rejects.toThrow();
  });

  it("gives a client that checks properly something to refuse", async (): Promise<void> => {
    served = await serveTestIssuer();
    const { configuration, authorize, checks }: Visit = await visit(served);
    const callback: URL = await served.issuer.signIn(authorize, { idToken: { claims: { aud: "another-app" } } });
    await expect(client.authorizationCodeGrant(configuration, callback, checks)).rejects.toThrow(
      "unexpected JWT claim value",
    );
  });

  it("answers a bad authorize request with a page or an error, never a code", async (): Promise<void> => {
    served = await serveTestIssuer();
    const base: string = `${served.issuer.issuer}/authorize?client_id=${served.issuer.client.id}&state=s`;
    expect((await fetch(`${base}&redirect_uri=nonsense`, { redirect: "manual" })).status).toBe(400);
    const sent: Response = await fetch(`${base}&redirect_uri=${encodeURIComponent(CALLBACK)}`, { redirect: "manual" });
    const location: URL = new URL(sent.headers.get("location") ?? "");
    expect(location.searchParams.get("error")).toBe("unsupported_response_type");
    expect(location.searchParams.has("code")).toBe(false);
  });

  it("breaks the connection when a replaced answer throws, and frees its port when it closes", async (): Promise<void> => {
    served = await serveTestIssuer();
    const jwks: string = `${served.issuer.issuer}/jwks`;
    served.issuer.replace("jwks", (): never => {
      throw new TypeError("fetch failed");
    });
    await expect(fetch(jwks)).rejects.toThrow("fetch failed");
    served.issuer.restore("jwks");
    expect((await fetch(jwks)).status).toBe(200);

    const port: number = Number(new URL(jwks).port);
    await expect(serveTestIssuer({ port })).rejects.toThrow("EADDRINUSE");
    await served.close();
    served = await serveTestIssuer({ port });
    expect((await fetch(jwks)).status).toBe(200);
  });
});
