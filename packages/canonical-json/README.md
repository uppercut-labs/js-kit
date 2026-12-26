# @uppercut-labs/canonical-json

One JSON text for a value, so that everyone who hashes, signs or compares it gets the same bytes. The Python package `uppercut-canonical-json` follows the same rule.

The usual hand-written version sorts the keys and calls `JSON.stringify`. Two of those rarely agree: they sort `orderId` and `orderedAt` differently, put `"9"` before `"10"`, write `1.0` or `1`, or print the word `undefined`. The rule is written down here, with cases that both packages have to pass.

## Install

```sh
npm install @uppercut-labs/canonical-json
```

No dependencies. Node 22 or later, and Cloudflare Workers.

## Use

```ts
import { canonicalJson, canonicalJsonSha256 } from "@uppercut-labs/canonical-json";

canonicalJson({ orderedAt: "2026-01-02", orderId: 7, total: 4.5 });
// {"orderId":7,"orderedAt":"2026-01-02","total":4.5}
await canonicalJsonSha256({ orderedAt: "2026-01-02", orderId: 7, total: 4.5 });
// bd22f450bc3b8ab6277bffed077280cc025abf9902f6f505dbcf10d9d57dfdf1
```

| Text | SHA-256 | Error |
| --- | --- | --- |
| `canonicalJson(value, options?)` | `await canonicalJsonSha256(value, options?)` | `CanonicalJsonError`, with `path` |

The digest is 64 small-letter hex digits. For another form, or a hash that is not async, hash the text yourself: `createHash("sha256").update(canonicalJson(value)).digest("base64url")`.

There is one option, `undefinedMembers`. The default, `"refuse"`, throws for a member that is `undefined`. `"omit"` leaves it out, as `JSON.stringify` does. An `undefined` array entry is always refused.

## The rule

The text is [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785), the JSON Canonicalization Scheme, encoded as UTF-8:

1. No white space.
2. Object members sorted by name, comparing UTF-16 units. Not by locale, not by code point, and names such as `"10"` and `"9"` are text like any other.
3. Array order kept.
4. Numbers written the way JavaScript writes them: `1.0` is `1`, `-0` is `0`, `1E30` is `1e+30`.
5. In text, only `"`, `\` and the control characters below U+0020 are escaped, with `\b \t \n \f \r` where they exist and small-letter `\u00xx` otherwise. Everything else is written as it is, and text is not normalized.
6. `NaN`, infinity and half of a surrogate pair have no canonical text and are refused.

It is stricter than the RFC in two places:

- A whole number beyond 9007199254740991 in either direction, and below 1e21, is refused. JavaScript has already rounded it, so two different ids would get one digest. Send such a number as a string.
- Arrays and objects nested more than 100 deep are refused.

Values that are not JSON are refused rather than guessed at: dates, maps, class instances, `bigint`, functions, bytes, sets, member names that are not text, and values that contain themselves. Turn a date into the text you mean before you hash it.

## Limits

- A JSON parser has already dropped repeated member names, and `JSON.parse` has already rounded a whole number of 22 digits or more, before a value gets here.
- Build the text from a value, never from another program's text: read the JSON first, then canonicalize.
- Changing a project over changes a stored digest only where its old text differed. Before you do it, run old and new over the stored values and compare.

## The cases

`cases/canonical-json.json` has four lists: `accepted` (input text, canonical text, SHA-256), `refused` (input text), `numbers` (the 16 hex digits of a double and its text) and `refusedNumbers`. The inputs are JSON inside a string, so each reader uses its own parser. The npm package exports the file as `@uppercut-labs/canonical-json/cases.json`, for a reader in another language.

The tests also hold every accepted case against the `canonicalize` package.

## Tests

```sh
npm install && npm test
```

## License

MIT
