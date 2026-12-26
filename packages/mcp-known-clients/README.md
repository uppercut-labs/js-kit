# @uppercut-labs/mcp-known-clients

Where Claude, Claude Code, ChatGPT, Cursor and VS Code send people back after they sign in to an MCP server, and the ids they use, each with its source and the day it was read. With it come the checks an authorization server needs: whether an address is allowed, and whether a client that calls itself Claude is Claude.

## Install

```sh
npm install @uppercut-labs/mcp-known-clients
```

No dependencies. Node 22 or later and Cloudflare Workers.

## Use

When a client registers, accept the addresses of known clients and of programs on the person's own machine:

```ts
import { findByCallback, identifyClient, isLoopbackUri, isSameRedirect } from "@uppercut-labs/mcp-known-clients";

const isAllowed = redirectUris.length > 0 && redirectUris.every((uri) => findByCallback(uri) !== undefined || isLoopbackUri(uri));
```

When a sign-in starts, compare its address with the registered ones. A program on the person's machine may use another port each time:

```ts
const isRegistered = registered.some((uri) => isSameRedirect(uri, requestedUri));
```

On the consent page, say who is asking:

```ts
console.log(identifyClient({ clientName: "Claude", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] }).kind);
console.log(identifyClient({ clientName: "Claude", redirectUris: ["https://acme.example/cb"] }).kind);
console.log(identifyClient({ clientName: "Claude Code", redirectUris: ["http://localhost:3118/callback"] }).kind);
```

```
verified
lookalike
local
```

| `kind` | What it means | What to show |
| --- | --- | --- |
| `verified` | Every address is on the known client's own site | `client.name`, and the host it returns to |
| `local` | It can return to a program on the person's machine. `claims` is the known client it says it is, if any | The name as a claim, and a warning: any program on that machine could say the same |
| `lookalike` | It uses the name, id or address of `resembles`, and returns to somewhere that client does not use | That it is not that client, or refuse it |
| `unknown` | None of these | The name as a claim, and the host |

Show the host the person returns to every time.

## Exports

| Export | What it does |
| --- | --- |
| `KNOWN_CLIENTS` | The list. The file itself is `@uppercut-labs/mcp-known-clients/clients.json` |
| `findByCallback(uri)` | The client that uses this address. The match is exact: no other host, path, port or query |
| `findByClientId(clientId)` | The client whose metadata document this `client_id` is |
| `hasCallback(client, uri)` | Whether that client uses this address, its loopback addresses included |
| `isLoopbackUri(uri)` | Whether it is plain http on this machine |
| `isSameRedirect(registered, requested)` | Equal, or loopback addresses that differ only in the port |
| `identifyClient({ clientId?, clientName?, redirectUris })` | The table above |
| `checkKnownClients({ maxAgeDays, on? })` | A line for each address whose source was read too long ago. Put it in a test |

## What is in the list

Read on December 26, 2026:

| Client | Where it was read |
| --- | --- |
| Claude | Its connector docs, and its own two metadata documents |
| Claude Code | Its own metadata document |
| ChatGPT | OpenAI's plugin docs. Its metadata document itself was not read |
| Cursor | Its own metadata document, which also lists the addresses of Grok's connectors |
| VS Code | Its MCP guide, and for the Insiders address its source code |

Three addresses are in the list because servers accept them, though no vendor page we found names them: `https://claude.com/api/mcp/auth_callback`, `claude://claude.ai/mcp-auth-callback/{id}` and `cursor://anysphere.cursor-mcp/oauth/callback`. They have no source, and the functions ignore them unless you pass `{ includesUnconfirmed: true }`.

Codex and other command-line tools are not in it. They return to a loopback address, which says nothing about who they are.

## Rules it keeps

- The name a client gives never proves anything. It can only count against it.
- A metadata document's id does not prove a program on the person's machine either, since any program can send it. That is why Claude Code is `local` and not `verified`.
- An app's own link, such as `cursor://`, is treated as local, because another app can take it over.

## Change an entry

Edit `src/clients.json`. Read the vendor's own page or document, set `checkedOn` to that day, and give the page as `source`. An address without one gets `"source": null` and a note that says where it was seen. The schema refuses anything in between.

## Limits

- It lists facts and compares strings. It does not fetch a metadata document, run the sign-in or check a token.
- A name written with look-alike letters from another alphabet is not caught as a lookalike. It is still never `verified`.
- A tool that has a known name in its own, such as "claude-notes", is called a lookalike.

## Tests

```sh
npm install && npm test
```

## License

MIT
