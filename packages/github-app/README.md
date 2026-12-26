# @uppercut-labs/github-app

Calls GitHub as a GitHub App, over `fetch` and Web Crypto. It takes the key file GitHub hands out as it is, keeps a token per installation and scope, follows pages and renamed repositories, says when a rate limit ends, and checks webhook signatures.

`@octokit/auth-app` does the token part too, but where it signs with Web Crypto, as in Cloudflare Workers, it refuses GitHub's own key file (PKCS#1) until someone converts it by hand. In Node alone, Octokit is a good choice.

## Install

```sh
npm install @uppercut-labs/github-app
```

No dependencies. It runs in Cloudflare Workers and in Node 22 or later.

## Use

```ts
import { createGitHubApp, GitHubError, verifyGitHubSignature } from "@uppercut-labs/github-app";

const github = createGitHubApp({ appId: env.GITHUB_APP_CLIENT_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY, userAgent: "my-worker" });
const octo = github.installation(7, { repositories: ["repo-1"], permissions: { contents: "read" } });

for await (const repository of octo.list("/installation/repositories", { field: "repositories" })) console.log(repository);

const file = await octo.request("/repos/octo/Repo-1/contents/notes.json?ref=main", { isRaw: true });
console.log(file.data);

try {
  await octo.request("/fail/primary");
} catch (error) {
  if (!(error instanceof GitHubError)) throw error;
  console.log(error.message, error.retryAt);
}
```

Against the test server in this package, which has five repositories, that prints:

```
{ id: 1, name: 'Repo-1', full_name: 'octo/Repo-1' }
{ id: 2, name: 'Repo-2', full_name: 'octo/Repo-2' }
{ id: 3, name: 'Repo-3', full_name: 'octo/Repo-3' }
{ id: 4, name: 'Repo-4', full_name: 'octo/Repo-4' }
{ id: 5, name: 'Repo-5', full_name: 'octo/Repo-5' }
{"kept": "as text"}

GitHub GET /fail/primary failed: rate-limit, HTTP 403 2026-12-26T21:17:26.000Z
```

In a webhook handler, pass the body exactly as it arrived:

```ts
const body = await request.text();
if (!(await verifyGitHubSignature(body, request.headers.get("x-hub-signature-256"), env.WEBHOOK_SECRET))) return new Response("bad signature", { status: 401 });
```

## Options of createGitHubApp

| Option | Default | Meaning |
| --- | --- | --- |
| `appId` | needed | The App's client id, which GitHub recommends, or its numeric id |
| `privateKey` | needed | The PEM file from GitHub, or the same key as PKCS#8. Line breaks may be written as `\n` or be missing |
| `userAgent` | needed | GitHub refuses calls without one |
| `apiVersion` | `2026-03-10` | Sent as `X-GitHub-Api-Version` |
| `timeoutMs` | 15 000 | For one request, reading its answer included |
| `baseUrl`, `fetch`, `now` | GitHub, the global one, the clock | For tests |

## Calls

`asApp` makes calls as the App itself. `installation(id, scope?)` makes them as one installation; `scope` takes `repositories` (names without the owner) or `repositoryIds`, and `permissions`.

| Call | Notes |
| --- | --- |
| `request(path, { method?, body?, isRaw? }?)` | `{ status, data, headers }`. `data` is decoded JSON, or the text of a file with `isRaw` |
| `list(path, { field?, mustBeComplete? }?)` | An async iterator over every row, 100 a page. `field` names the rows when a page is an object. `mustBeComplete` fails if `total_count` moves while it reads |
| `graphql(query, variables?)` | `{ data, errors }`, for an installation. GitHub sends both at once, so errors are yours to read |
| `token()` | `{ token, expiresAt }`, for an installation, to hand to git |
| `verifyGitHubSignature(body, header, secrets)` | `true` or `false`. Give a list of secrets while one is being replaced |

`data` is `unknown`: check the fields you use.

## Errors

A call that does not give its result throws a `GitHubError` with `kind`, `status`, `requestId` and:

| Field | Meaning |
| --- | --- |
| `retryAt` | Set on every `rate-limit` error: from `Retry-After`, else the reset time, else a minute from now, which is GitHub's rule for a secondary limit |
| `isOutcomeUnknown` | A write that may have happened anyway: a timeout, a lost connection or a 5xx |
| `readProviderMessage()` | The sentence GitHub wrote. It can name private repositories, so it is left out of `message`, printouts and JSON |

The kinds are `authentication`, `permission`, `not-found`, `invalid-request`, `conflict`, `rate-limit`, `redirect`, `server`, `timeout`, `network`, `unreadable-response`, `grant-mismatch` and `list-changed`. A misuse of the package, such as a path with `..` in it or a key it cannot read, throws a `TypeError` and sends nothing.

## Rules it keeps

- A token is replaced five minutes before it ends. Calls that arrive together share one request for it.
- A token that grants another repository, another permission or a higher level than was asked for is not used.
- An empty list of repositories is refused, because GitHub reads it as all of them.
- A token GitHub stops accepting is dropped, and the next call gets a new one.
- Redirects are followed only inside the API, at most three times. A write is repeated only on 307 and 308.
- Tokens live in memory only. The key never appears in an error.

## Limits

- It does not retry or wait. `retryAt` says when to come back.
- No sign-in of users and no Enterprise server.

## Tests

```sh
npm install && npm test
```

The keys are made on the spot. The calls go over real HTTP to a server in `test/` that checks the App's token with Node's own crypto, as GitHub documents it, and enforces scope, expiry, paging and limits. The webhook check runs on GitHub's published example. Nothing calls GitHub.

## License

MIT
