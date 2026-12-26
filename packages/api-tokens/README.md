# @uppercut-labs/api-tokens

Personal API tokens for a web service: make one, show it once, keep only its digest, check it on each request, list, expire and revoke. It comes with the table for Postgres and for SQLite or Cloudflare D1.

A token lasts 365 days unless you say otherwise, and it can be made to never expire. Tokens are used by programs that run for months, so a shorter life is never the default.

## Install

```sh
npm install @uppercut-labs/api-tokens
```

No dependencies. It uses Web Crypto alone and runs in Node 22 or later and in Cloudflare Workers.

Create the table with `sql/postgres.sql` or `sql/sqlite.sql`, also exported as `@uppercut-labs/api-tokens/postgres.sql` and `/sqlite.sql`.

## Use

```ts
import { createApiTokens, createSqlTokenStore, createTokenFormat } from "@uppercut-labs/api-tokens";

const tokens = createApiTokens({
  format: createTokenFormat({ prefix: "acme" }),
  store: createSqlTokenStore({
    dialect: "postgres",
    query: async (text, parameters) => (await pool.query(text, [...parameters])).rows,
  }),
  scopes: ["notes:read", "notes:write"],
});

const { token, record } = await tokens.create({ ownerId: user.id, name: "Laptop", scopes: ["notes:read"] });
// token: acme_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8   Show it now. It cannot be read back.

const result = await tokens.authenticate(request.headers.get("authorization"));
if (result.kind === "refused") {
  return new Response(result.reason === "expired" ? "This token has expired" : "Invalid token", { status: 401 });
}
result.record.ownerId; // and .scopes, .id, .createdAt
```

On D1 the query is `async (text, parameters) => (await env.DB.prepare(text).bind(...parameters).all()).results`, with `dialect: "sqlite"`.

| Call | Answers |
| --- | --- |
| `create({ ownerId, name, scopes, kind?, lifetimeDays? })` | `{ token, record }`. `lifetimeDays: null` never expires. Throws `ApiTokenInputError` for bad input |
| `authenticate(header, { waitUntil? })` | `{ kind: "authenticated", record }` or `{ kind: "refused", reason }` |
| `check(token, { waitUntil? })` | The same, for a token that came some other way |
| `list(ownerId)` | That owner's records, newest first |
| `revoke(ownerId, id)` | `"revoked"`, `"already-revoked"` or `"not-found"` |

A record never holds the token or its digest, so it is safe to return from an API. It has a `hint`, such as `acme_AAEC`, to tell tokens apart on a page.

The reasons are `missing`, `malformed`, `unknown`, `revoked` and `expired`. Tell the caller about `expired`; answer the others alike. If the database fails, `authenticate` throws, so an outage is not mistaken for a bad token.

| Option of `createApiTokens` | Default |
| --- | --- |
| `now` | The system clock |
| `lastUsedEverySeconds` | 3600. How old `last_used_at` must be before it is written again. 0 writes every time |
| `onLastUsedError` | Nothing. A failed `last_used_at` write never fails the request |

## Token formats

| Option of `createTokenFormat` | Default | Use |
| --- | --- | --- |
| `prefix` | needed | Starts every token |
| `kinds` | none | A word after the prefix, such as `acme_agent_...` |
| `idStyle` | `"none"` | `"uuid"` or `"hex16"` puts the row's id in the token |
| `separator` | `"_"` | Or `"."` |
| `secretBytes` | 32 | Or 24 |
| `digestInput` | `"whole-token"` | Or `"secret"`, for the secret part alone |
| `pepper` | none | A server secret of 32 characters or more. The digest is then an HMAC |

A new service needs only `prefix`. The rest is there so a service with its own code and its own table can move over without ending the tokens people hold: describe the tokens it already issues, and `mint`, `parse` and `digest` work with them. `tokenState(row, now)` says whether such a row is active, expired or revoked, and throws when a stored time does not parse, because a comparison with a bad date would let the token live for good.

You can also write your own `ApiTokenStore`, which has six methods, over the table you have.

## Rules it keeps

- 32 random bytes in each token, so a plain SHA-256 is enough to store. There is nothing to guess, and a slow password hash would only cost time.
- A header that is not a well-formed token is refused before the database is asked.
- A token is found by its digest, which is unique in the table.
- A token expires at its expiry, not a moment after.
- Only the owner can revoke a token, and the first time of revocation is kept.
- Scopes are checked against your list when a token is made. A scope you later drop from the list is no longer granted.

## Limits

- It has no rate limit and no cache. Each check reads the database once.
- "Sign out everywhere" is yours to add: compare `record.createdAt` with the time the owner last did that.
- Two requests at the same instant as a revocation may see it differently.

## Tests

```sh
npm install && npm test
TEST_DATABASE_URL=postgres://user@host/db npm test   # also against that server, in a schema it makes and drops
```

They run on Postgres through PGlite, on D1 through Miniflare, and once whole inside `workerd`.

## License

MIT
