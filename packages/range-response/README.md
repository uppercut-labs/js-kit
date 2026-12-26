# @uppercut-labs/range-response

Answers HTTP range requests, so audio and video can seek and downloads can resume. Give it something whose bytes can be read from any point (an R2 object, a file, something fetched whole, bytes in memory) and it returns the right `Response`: 200, 206, 304 or 416. The bytes are streamed and only the span that was asked for is sent.

## Install

```sh
npm install @uppercut-labs/range-response
```

No dependencies. The main entry runs in Cloudflare Workers and Node 22 or later. `/node` adds files and `node:http`.

## Use

An R2 object in a Worker:

```ts
import { r2Source, rangeResponse } from "@uppercut-labs/range-response";

const source = await r2Source(env.MEDIA, "previews/one.mp3");
if (source === undefined) return new Response("Not found", { status: 404 });
return rangeResponse(request, source, { headers: { "Cache-Control": "public, max-age=3600" } });
```

A static asset in a Worker, whose binding does not answer ranges:

```ts
import { fetchedSource, rangeResponse } from "@uppercut-labs/range-response";

const source = await fetchedSource(env.ASSETS, request.url);
return source === undefined ? env.ASSETS.fetch(request) : rangeResponse(request, source);
```

A file from a Node server:

```ts
import { createServer } from "node:http";
import { fileSource, sendRange } from "@uppercut-labs/range-response/node";

createServer(async (request, response) => {
  const source = await fileSource("song.mp3");
  if (source === undefined) return response.writeHead(404).end();
  await sendRange(request, response, source, { headers: { "Content-Type": "audio/mpeg" } });
}).listen(18080);
```

`curl -i -r 1000000-1000099 http://127.0.0.1:18080/song.mp3` then gives:

```
HTTP/1.1 206 Partial Content
accept-ranges: bytes
content-length: 100
content-range: bytes 1000000-1000099/14401454
content-type: audio/mpeg
etag: "8ko8e-dnuycqh3kcxm-vgaj"
last-modified: Sat, 26 Dec 2026 20:38:28 GMT
```

An Electron protocol handler works with a `Request` and a `Response` too, so it is `rangeResponse(request, await fileSource(path))`.

## Exports

| Export | What it does |
| --- | --- |
| `rangeResponse(request, source, { headers }?)` | The answer. `headers` go on every answer and win over the source's own |
| `r2Source(bucket, key)` | An R2 object, or undefined when there is none. Brings its stored Content-Type and other metadata |
| `fetchedSource(fetcher, url)` | Something with a `fetch` that only sends whole things. Undefined when the answer is not a 200 or is compressed |
| `bytesSource(bytes, { etag, lastModified, headers }?)` | Bytes in memory |
| `parseRange(header, size)` | `{ start, end }`, `"unsatisfiable"`, or undefined for "send everything" |
| `SourceChangedError` | Thrown by a source whose bytes were replaced. Answered with a 503 |
| `fileSource(path)` from `/node` | A file, or undefined when there is no regular file. Set the Content-Type yourself |
| `sendRange(request, response, source, { headers }?)` from `/node` | `rangeResponse` for `node:http` |

Your own source is an object with `size`, `read(span, signal)`, and `etag`, `lastModified` and `headers` if it has them. Both ends of a span are included.

## Rules it keeps

- `bytes=0-499`, `bytes=500-` and `bytes=-500` are answered with 206. A span that goes past the end is cut to it, and a suffix longer than the file is the whole file.
- A span that starts past the end is a 416 with `Content-Range: bytes */size`. It is sent with `Cache-Control: no-store`, whatever the caller's headers say.
- Several ranges, another unit and a malformed header get everything, with 200.
- `If-Range` must match exactly. A weak ETag never does, nor does a date within a second of the write. Otherwise the client gets the whole new file, not the old one's first half joined to the new one's second.
- `If-None-Match`, and without it `If-Modified-Since`, can be answered with 304.
- HEAD describes the whole thing and reads nothing. Methods other than GET and HEAD get 405.
- Bytes that are replaced between the size being read and the bytes being read give a 503 with `Retry-After: 1`, never a mix. R2 checks the ETag, a file its size, time and inode.
- A file or stream that turns out shorter than promised breaks the connection, so the client does not take it for whole.
- A client that leaves, a cancel and an abort close the file.

## Limits

- `fetchedSource` reads from the first byte every time, so a seek to the end of a large asset reads all of it, though it holds none of it. When the server gives no `Content-Length`, as `env.ASSETS` does not, the first request for each version in each isolate reads it once more to count it. Keep large media in R2.
- It does not check which file may be served. Turning a URL into a path or key safely is the caller's job.
- Several ranges in one answer, `If-Match` and `If-Unmodified-Since` are not supported.
- An R2 object that was stored compressed is not handled.

`@uppercut-labs/static-file-server` is the one to use for serving a whole folder from Node.

## Tests

```sh
npm install && npm test
```

The tests use curl and `fetch` against a real server with real files, and a Worker with an R2 bucket and static assets in Cloudflare's own runtime on this machine (Miniflare).

## License

MIT
