# @uppercut-labs/stripe-rest

The small part of the Stripe v1 API that a Worker calls over `fetch`: form encoding of nested values, a pinned version, idempotency keys, a timeout, paging, typed errors and signed webhook events.

Use Stripe's own `stripe` package when its size is fine: it also runs on Workers, types every object and retries by itself. This one is for a Worker that makes a handful of calls and wants to read every line that touches the key.

## Install

```sh
npm install @uppercut-labs/stripe-rest
```

It runs in Cloudflare Workers and in Node 22 or later. Its one dependency is `@uppercut-labs/signed-webhooks`, which checks the signature.

## Use

```ts
import { createStripe, readStripeEvent, StripeError } from "@uppercut-labs/stripe-rest";

const stripe = createStripe({ secretKey: env.STRIPE_SECRET_KEY, apiVersion: "2026-12-16.endive", mode: "live" });

const customer = await stripe.post("customers", { name: "Jenny", metadata: { plan: "gold" } }, { idempotencyKey: `signup-${signupId}` });
console.log(customer);

for await (const row of stripe.list("customers", { limit: 50 })) console.log(row["id"]);

try {
  await stripe.post("payment_intents", { amount: 500, currency: "usd", confirm: true }, { idempotencyKey: `order-${orderId}` });
} catch (error) {
  if (!(error instanceof StripeError)) throw error;
  console.log(error.message, "| look before trying again:", error.isOutcomeUnknown);
}
```

Against the test server in this package that prints:

```
{ id: 'cus_1', object: 'customer', name: 'Jenny' }
cus_1
Stripe POST payment_intents failed: card, HTTP 402, card_declined, insufficient_funds | look before trying again: false
```

In a webhook handler, pass the body exactly as it arrived:

```ts
const result = await readStripeEvent(await request.text(), request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
if (result.kind === "rejected") return new Response(result.reason, { status: 400 });
if (result.event.type === "checkout.session.completed") await fulfil(result.event.raw);
```

## Options of createStripe

| Option | Default | Meaning |
| --- | --- | --- |
| `secretKey` | needed | A secret (`sk_`) or restricted (`rk_`) key |
| `apiVersion` | needed | Sent as `Stripe-Version` on every call. Without it the account's own default decides the shape of the answers |
| `mode` | not checked | `"live"` or `"test"`. Refuses to start when the key belongs to the other one |
| `account` | none | A connected account, sent as `Stripe-Account` |
| `timeoutMs` | 20 000 | For one request, reading its answer included |
| `baseUrl` | `https://api.stripe.com` | Another server, for tests. Must be https or on this machine |
| `fetch` | the global one | |

## Calls

| Call | Notes |
| --- | --- |
| `get(path, params?)` | |
| `post(path, params, { idempotencyKey })` | The key must be given. Use the same one for every attempt at one operation, or `null` to say that doing it twice does no harm |
| `delete(path, params?)` | Stripe ignores idempotency keys here, so none is sent |
| `list(path, params?)` | An async iterator over every object, 100 a page unless `limit` says otherwise |
| `encodeForm(params)` | The encoding alone |
| `readStripeEvent(body, header, secrets, { toleranceSeconds?, now? }?)` | `{ kind: "verified", event, secretIndex }` or `{ kind: "rejected", reason }`. The tolerance is 300 seconds. Give a list of secrets while one is being replaced |

A path is `customers/cus_1` or `/v1/customers/cus_1`. Answers are objects with `unknown` fields: check the ones you use.

`undefined` leaves a field out, `null` clears it, and an empty list or object sends nothing. Dates go as Unix seconds.

## Errors

Every call that does not give its result throws a `StripeError`.

| Field | Meaning |
| --- | --- |
| `kind` | `card`, `invalid-request`, `idempotency`, `authentication`, `permission`, `not-found`, `conflict`, `rate-limit`, `api`, `timeout`, `network` or `unreadable-response` |
| `status`, `code`, `declineCode`, `param`, `requestId` | What Stripe sent, when it answered |
| `isOutcomeUnknown` | A write that may have happened anyway: a timeout, a lost connection, a 409, a 424 or a 5xx. Look for the object before sending it under a new key |
| `shouldRetry` | Whether the same request with the same key can help. Follows `Stripe-Should-Retry` when Stripe sends it |
| `readProviderMessage()` | The sentence Stripe wrote. It can quote the request, so it is left out of `message`, printouts and JSON |

A misuse of the package, such as an id that would change the path or a key of the wrong mode, throws a `TypeError` and sends nothing.

## Rules it keeps

- An empty id, or one with `..`, `?` or `#` in it, is refused. An empty id would otherwise turn "get this customer" into "list customers".
- A redirect is an error and is never followed, so the key goes to one host.
- A list whose cursor does not move, or that promises more after an empty page, fails instead of looping.
- Only a `v1` signature inside the time limit proves an event. `v0` and Stripe's debugging entries are ignored.

## Limits

- The v1 API only. The v2 API takes JSON and pages differently, and its thin events are rejected as `not_an_event`.
- It does not retry. The caller knows whether a second try is worth the wait.
- No file uploads and no paging of search results.

## Tests

```sh
npm install && npm test
```

The calls go over real HTTP to a server in `test/` that keeps Stripe's rules for keys, versions, saved answers, cursors and errors. Stripe's own library is the second opinion: the same Checkout Session must encode to the same fields, and it signs the webhook deliveries. Nothing calls Stripe.

## License

MIT
