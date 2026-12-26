# @uppercut-labs/test-oidc-issuer

An OpenID Connect provider for tests. It does what a real one does: discovery, a JWKS, the code flow with PKCE and the client secret checked, userinfo and sign-out. And it hands out what a real one never would, so that a test can prove the application refuses it: a token for someone else, an expired one, one signed by a stranger, or one from before the key changed.

It lives behind a `fetch` function, so it can carry any issuer address and needs no network and no port. For a browser or another process it can also listen on `127.0.0.1`.

## Install

```sh
npm install --save-dev @uppercut-labs/test-oidc-issuer
```

No dependencies. The issuer uses Web Crypto alone, so it runs in Node 22 or later and inside Workers tests. Only `/server` needs Node.

## Use

```ts
import { createTestIssuer } from "@uppercut-labs/test-oidc-issuer";

const issuer = await createTestIssuer({
  issuer: "https://account.example.test/api/auth",
  client: { id: "my-app", secret: "my-app-secret" },
  user: { sub: "owner", email: "owner@example.test" },
});

// Give the application issuer.fetch, let it start a sign-in, and take the redirect it answers with.
const started = await app.login({ fetch: issuer.fetch });
const location = started.headers.get("location");
const callback = await issuer.signIn(location);
const finished = await app.callback(callback, { fetch: issuer.fetch });

// The same again with a token meant for another application. The app must not sign anyone in.
await issuer.signIn(location, { idToken: { claims: { aud: "another-app" } } });
```

`signIn` stands in for the person at the provider. It throws when the provider would have refused the request, and says why: no PKCE, the wrong client, an address that was not registered, no `openid` scope.

## Tokens that must be refused

These options go in `signIn(url, { idToken, accessToken })`, or in `idToken(...)` and `accessToken(...)`, which make a token without a sign-in.

| To test | Pass |
| --- | --- |
| A wrong audience | `{ claims: { aud: "another-app" } }` |
| A wrong issuer | `{ claims: { iss: "https://evil.example.test" } }` |
| A wrong or missing nonce | `{ claims: { nonce: "other" } }` or `{ claims: { nonce: undefined } }` |
| An old sign-in | `{ claims: { auth_time: 0 } }` |
| An expired token | `{ expiresInSeconds: -60 }` |
| A stranger's signature under the right key id | `{ signedBy: "stranger" }` |
| No signature at all, `"alg": "none"` | `{ signedBy: "nobody" }` |
| The key before the last `rotateKey()` | `{ signedBy: "previous" }` |

`claims` is laid over everything else, and `undefined` takes a claim out.

## The rest of it

| Member | What it does |
| --- | --- |
| `fetch` | Answers the issuer's endpoints. Throws for another host, so a test never reaches the network by accident |
| `fetchOr(elsewhere)` | The same, and passes on whatever is not one of its endpoints |
| `signIn(url, options?)`, `deny(url, error?)` | The callback URL after a yes, or after a no |
| `rotateKey({ keepPrevious? })` | A new signing key. The JWKS drops the old one unless told to keep it |
| `revokeAccess()` | Ends every access token, so userinfo answers 401. The sign-out endpoint does it too |
| `replace(endpoint, answer)`, `restore(endpoint)` | Answers `discovery`, `jwks`, `token` or another endpoint your way: a 502, bad JSON, a changed document. Throw to act like a dead network |
| `requests` | Every request so far, with its endpoint and whether a timeout signal was passed |

| Option | Default |
| --- | --- |
| `issuer` | `https://issuer.example.test` |
| `client` | `{ id: "test-client", secret: "test-client-secret" }`. Leave out `secret` for a public client. `redirectUris` limits the addresses |
| `user` | `user-1`, with a name and an email |
| `algorithm` | `ES256`. Also `EdDSA` and `RS256` |
| `now` | The system clock |

## On a port

```ts
import { serveTestIssuer } from "@uppercut-labs/test-oidc-issuer/server";

const { issuer, close } = await serveTestIssuer({ path: "/api/auth" });
issuer.issuer; // http://127.0.0.1:49871/api/auth
```

A browser that opens the authorize address is signed in at once as the issuer's user and sent back. There is no page to click through.

## Rules it keeps

- The client secret is taken from a Basic header, with both halves form-encoded, or from the form.
- A code lasts a minute and is spent by the first attempt to use it, right or wrong.
- The token endpoint wants the same redirect address, and a verifier whose SHA-256 is the challenge. The plain PKCE method is refused.
- The access token is a JWT for the `resource` that was asked for, or for the issuer when none was.
- Every claim of the user is in both the ID token and userinfo, whatever the scope.

## Limits

- One client and one user at a time. Make a second issuer for more.
- No refresh tokens, no device flow, no introspection and no consent page.
- It is for tests. Its keys are made in memory for each issuer, and it lets anyone in.

If you want a full mock server for programs in other languages, `oauth2-mock-server` on npm is a good one. It runs only as an HTTP server and does not check the client secret.

## Tests

```sh
npm install && npm test
```

The tests check the issuer with `jose` and `openid-client`, over `fetch` and over HTTP, and sign in once inside `workerd`.

## License

MIT
