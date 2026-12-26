# @uppercut-labs/http-retry

`fetch` that tries again after 429, 500, 502, 503, 504 or a lost connection. It waits as long as the server's `Retry-After` says, or backs off, repeats only requests that are safe to repeat, and can keep every try and wait inside one time limit. It is the TypeScript side of the Python package `uppercut-http-retry`: both give the same answers to the cases in `cases/http-retry.json`.

## Install

```sh
npm install @uppercut-labs/http-retry
```

No dependencies. Works in Node 22 or later and Cloudflare Workers. It uses only web APIs, so a current browser should do too.

## Use

```ts
import { retryFetch } from "@uppercut-labs/http-retry";

const response = await retryFetch("https://api.example.test/v1/items", {}, {
  budgetMs: 60_000,
  onRetry: ({ attempt, delayMs, outcome }) =>
    console.log(`try ${attempt}: ${outcome.kind === "response" ? outcome.response.status : "no answer"}, waiting ${delayMs} ms`),
});
console.log(response.status, await response.json());
```

Against a server that answers 429 with `Retry-After: 2`, then 503, then 200:

```
try 1: 429, waiting 2000 ms
try 2: 503, waiting 2000 ms
200 { items: 3 }
```

When the tries or the time run out you get the last response as it came, so check `response.ok` as you would with `fetch`. When there was no response, the last error is thrown.

## What is retried

| Outcome | GET, HEAD, OPTIONS, TRACE, PUT, DELETE | POST, PATCH |
| --- | --- | --- |
| 429 | Yes | Yes: the server turned the request away, so nothing happened |
| 500, 502, 503, 504 | Yes | No: it may have been carried out |
| Lost connection, or a try that ran out of time | Yes | No, for the same reason |
| Any other status | No | No |

A POST or PATCH is treated like a GET when it has an `Idempotency-Key` header, or when you pass `isIdempotent: true`. An abort, a bad URL and a bad header are never retried. A body that is a stream is sent once, because it cannot be read again. A `Request` with a body is copied for each try.

## How long it waits

- A usable `Retry-After` comes first: a number of seconds or an HTTP date. A date in the past means no wait. Anything else in the header is ignored.
- Then `defaultRetryAfterMs`, when you set one.
- Otherwise it backs off: 1, 2, 4, 8 seconds, by `baseDelayMs` and `factor`.
- The result is raised to `minDelayMs` and cut to `maxDelayMs`. With `maxDelayMs: null` it trusts the server however long it asks. Pair that with `budgetMs`, and a wait that does not fit returns the 429 at once.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `attempts` | 4 | Tries in all, the first included. 1 never retries |
| `statuses` | 429, 500, 502, 503, 504 | Statuses worth another try |
| `baseDelayMs`, `factor` | 1000, 2 | The backoff |
| `maxDelayMs` | 30 000 | The longest single wait, or null for no limit |
| `minDelayMs` | 0 | The shortest wait |
| `defaultRetryAfterMs` | null | The wait when the server names none |
| `jitter` | 0 | Adds a random share of the wait: 0.2 is up to 20% more. Use it when many clients would come back together |
| `budgetMs` | none | The time for all tries and waits together. A try still waiting for its answer then stops with a `TimeoutError` |
| `attemptTimeoutMs` | none | The time for one try to answer |
| `isIdempotent` | by method | Whether sending the request twice does no harm |
| `retryIf(outcome)` | none | Asked first: true retries, false stops, undefined leaves it to the rules. May be async, for example to read `outcome.response.clone()` |
| `onRetry(notice)` | none | Told before each wait |
| `fetch`, `sleep`, `random` | the real ones | For a test or another transport |

`init.signal` ends a try or a wait at once, with its own reason. Both time limits end when the answer's headers arrive, so a long download is not cut off. The caller's signal still covers the body.

| Also exported | What it does |
| --- | --- |
| `retryAfterMs(value, now?)` | Milliseconds from a `Retry-After` header, or null |
| `retryDelayMs(retry, retryAfter, policy?, random?)` | The wait before a retry, for code with its own loop |
| `RETRIED_STATUSES` | The default list |

## Limits

- It does not slow you down before a refusal. To stay under a known limit, space the requests yourself.
- A wait longer than a timer can hold (24.8 days) is not started.
- Discord names its wait in the JSON body. `@uppercut-labs/webhook-notifier` reads that.

## Tests

```sh
npm install && npm test
```

The tests call a real HTTP server on this machine, with real waits, dropped connections and answers that never come.

## License

MIT
