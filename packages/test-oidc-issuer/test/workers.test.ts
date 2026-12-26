// The built issuer inside workerd, where tests of a Cloudflare Worker run.

import { fileURLToPath } from "node:url";
import { Miniflare, type Response as WorkerResponse } from "miniflare";
import { expect, it } from "vitest";

const WORKER: string = `
import { createTestIssuer } from "./index.js";
export default {
  async fetch() {
    const answers = {};
    for (const algorithm of ["ES256", "EdDSA", "RS256"]) {
      const issuer = await createTestIssuer({ algorithm });
      const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
      const authorize = new URL(issuer.issuer + "/authorize");
      authorize.search = new URLSearchParams({
        response_type: "code", client_id: issuer.client.id, redirect_uri: "https://app.example.test/callback",
        scope: "openid", state: "s", nonce: "n", code_challenge_method: "S256",
        code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      });
      const callback = await issuer.signIn(authorize);
      const response = await issuer.fetch(issuer.issuer + "/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code", code: callback.searchParams.get("code"),
          redirect_uri: "https://app.example.test/callback", code_verifier: verifier,
          client_id: issuer.client.id, client_secret: issuer.client.secret,
        }),
      });
      answers[algorithm] = [response.status, (await response.json()).id_token.split(".").length];
    }
    return Response.json(answers);
  },
};`;

it("signs in inside a Worker with every algorithm", async (): Promise<void> => {
  const dist: string = fileURLToPath(new URL("../dist", import.meta.url));
  const miniflare: Miniflare = new Miniflare({
    compatibilityDate: "2026-01-01",
    modulesRoot: dist,
    modules: [
      { type: "ESModule", path: `${dist}/worker.js`, contents: WORKER },
      { type: "ESModule", path: `${dist}/index.js` },
      { type: "ESModule", path: `${dist}/signing-keys.js` },
    ],
  });
  try {
    const response: WorkerResponse = await miniflare.dispatchFetch("http://worker.test/");
    expect(await response.json()).toEqual({ ES256: [200, 3], EdDSA: [200, 3], RS256: [200, 3] });
  } finally {
    await miniflare.dispose();
  }
});
