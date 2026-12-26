# @uppercut-labs/sealed-value

Encrypts a small secret for storage, such as a refresh token or someone's API key, as one string. The string names the key that sealed it, can expire, and opens only for the purpose it was sealed for. It runs in Node and in Cloudflare Workers, on Web Crypto alone.

Binding matters because plain encryption does not stop a value from being moved: copy the encrypted token from one row to another and it still opens. Here the purpose is part of the check, so it does not.

## Install

```sh
npm install @uppercut-labs/sealed-value
```

No dependencies. Node 22 or later.

## Use

```ts
import { createSealer, generateSealingKey } from "@uppercut-labs/sealed-value";

generateSealingKey(); // run once, and keep the result as a secret of the deployment

const sealer = createSealer({ keys: { "2026-12": env.SEALING_KEY }, currentKeyId: "2026-12" });

const stored = await sealer.seal(refreshToken, { purpose: ["calendar_grant.refresh_token", userId] });
// sv1.2026-12.-.vYNxwWrhg2I2di1c.OU31mmUenPBMmiYTtQ7-dqce3b8mVtnRRVpk0q1tKQ

const result = await sealer.open(stored, ["calendar_grant.refresh_token", userId]);
if (result.kind === "refused") {
  // result.reason says why
} else if (result.needsReseal) {
  // seal result.plaintext again and store that
}
```

Make the purpose from what the value is for (the column, say) and whose it is (the row's owner or id). Every part must be known again when you open the value.

| Export | What it does |
| --- | --- |
| `createSealer({ keys, currentKeyId, now? })` | Checks the keys and throws at once if one is not 32 bytes. Returns `{ seal, open }` |
| `seal(plaintext, { purpose, expiresAt? })` | The sealed string. Safe in a cookie, a URL, JSON or a text column |
| `open(sealed, purpose)` | `{ kind: "opened", plaintext, needsReseal }` or `{ kind: "refused", reason }` |
| `generateSealingKey()` | 32 random bytes in base64url |
| `openOlderValue(...)` from `/older-layouts` | Opens values that hand-written code stored. See below |

| Reason | Means | Usual answer |
| --- | --- | --- |
| `unknown-key` | It names a key that is not in `keys` | Your configuration is wrong. Do not throw the value away |
| `not-authentic` | Another purpose, other key bytes, or the text was changed | Treat it as absent, and look into it |
| `expired` | It is real, and `expiresAt` has come | Start again |
| `malformed` | It is not a sealed value | Treat it as absent |

## Change the key

1. Add the new key beside the old one, and point `currentKeyId` at it. Old values still open, with `needsReseal` true.
2. Seal those again, when they are next read or in one pass over the table.
3. When nothing sealed with the old key is left, take it out of `keys`.

## Values stored before this package

Say how the parts are packed, how the key was made, and which additional data was passed, exactly.

```ts
import { openOlderValue } from "@uppercut-labs/sealed-value/older-layouts";

const old = await openOlderValue({
  layout: { kind: "iv-tag-ciphertext", text: row.secret },
  key: { kind: "raw", base64: env.OLD_KEY },
  additionalData: "",
});
```

| `layout.kind` | Packing |
| --- | --- |
| `iv-ciphertext-tag` | One base64 text, as Web Crypto code usually packs it |
| `iv-tag-ciphertext` | One base64 text, as Node `createCipheriv` code usually packs it |
| `separate` | `iv`, `ciphertext` and, if it has its own column, `tag` |

| `key.kind` | How the key was made |
| --- | --- |
| `raw` | The 32 bytes themselves |
| `hkdf-sha256` | HKDF with SHA-256 from a `secret`, a `salt` and an `info` |
| `sha256` | The SHA-256 of a passphrase |

Base64 and base64url both work, padded or not. It cannot open JWE tokens (use `jose`), IVs that are not 12 bytes, tags that are not 16 bytes, or any cipher but AES-256-GCM.

## The format

```
sv1.<key id>.<expiry>.<iv>.<ciphertext and tag>
```

- The key id is 1 to 64 letters, digits, `-` or `_`. The expiry is Unix seconds, or `-` for none. The IV is 12 random bytes. IV and ciphertext are base64url without padding, and only the one proper spelling is accepted.
- The AES-256-GCM key is HKDF with SHA-256 of your 32 bytes, with no salt and the info `sealed-value v1`. So the same secret can feed something else through HKDF too.
- The additional data is the JSON text `["sv1", key id, expiry, ...purpose]` with no spaces, in UTF-8. Changing the key id or the expiry in the string makes it refuse.

`cases/sealed-value.json` holds values that must open and values that must not. `cases/make_cases.py` writes it with Python's `cryptography`, so the package is not checked against itself. The npm package exports the file as `/cases.json`.

## Limits

- It is for small texts. The whole value is in memory, and a megabyte becomes about 1.3 megabytes of text.
- The key id, the expiry and the length of the secret can be read by anyone who has the string. The purpose is not in it.
- Someone who can write to your store can still put back an older value of the same purpose. If that matters, put a revision number in the purpose.
- One key should seal fewer than four billion values, which is the usual limit for random IVs.

## Tests

```sh
npm install && npm test
uv run --no-project --with cryptography cases/make_cases.py --check
```

The tests run in Node, and again inside `workerd`, the runtime Cloudflare uses, through Miniflare.

## License

MIT
