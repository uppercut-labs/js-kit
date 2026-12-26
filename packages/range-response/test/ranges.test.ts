import { describe, expect, it } from "vitest";
import { bytesSource, fetchedSource, parseRange, rangeResponse, type ByteSource, type ByteSpan, type Fetcher } from "../src/index.js";

type RangeCase = readonly [header: string | null, size: number, expected: ByteSpan | "unsatisfiable" | undefined];

const RANGES: readonly RangeCase[] = [
  ["bytes=0-3", 10, { start: 0, end: 3 }],
  ["bytes=4-", 10, { start: 4, end: 9 }],
  ["bytes=9-9", 10, { start: 9, end: 9 }],
  ["bytes=-3", 10, { start: 7, end: 9 }],
  ["bytes=-10", 10, { start: 0, end: 9 }],
  ["bytes=-500", 10, { start: 0, end: 9 }],
  ["bytes=5-500", 10, { start: 5, end: 9 }],
  ["bytes=5-99999999999999999999999999", 10, { start: 5, end: 9 }],
  [" Bytes=0-3 ", 10, { start: 0, end: 3 }],
  ["bytes=10-", 10, "unsatisfiable"],
  ["bytes=99999999999999999999999999-", 10, "unsatisfiable"],
  ["bytes=-0", 10, "unsatisfiable"],
  ["bytes=5-2", 10, "unsatisfiable"],
  ["bytes=0-", 0, "unsatisfiable"],
  ["bytes=-5", 0, "unsatisfiable"],
  [null, 10, undefined],
  ["", 10, undefined],
  ["bytes=-", 10, undefined],
  ["bytes=a-b", 10, undefined],
  ["bytes=0x1-5", 10, undefined],
  ["bytes=0-1,4-5", 10, undefined],
  ["items=0-3", 10, undefined],
];

const TEXT: string = "0123456789";
const MODIFIED: Date = new Date("2026-11-17T21:42:07.512Z");
const LENGTH: Readonly<Record<string, string>> = { "content-length": "20" };
const MODIFIED_TEXT: string = "Tue, 17 Nov 2026 21:42:07 GMT";

type ReadLog = { spans: ByteSpan[] };

function digits(log: ReadLog = { spans: [] }, etag: string = '"v1"'): ByteSource {
  const source: ByteSource = bytesSource(new TextEncoder().encode(TEXT), {
    etag,
    lastModified: MODIFIED,
    headers: new Headers({ "content-type": "text/plain" }),
  });
  return {
    ...source,
    read(span: ByteSpan, signal: AbortSignal | undefined): BodyInit | Promise<BodyInit> {
      log.spans.push(span);
      return source.read(span, signal);
    },
  };
}

function ask(headers: Readonly<Record<string, string>> = {}, method: string = "GET"): Request {
  return new Request("https://media.example.test/a", { method, headers });
}

async function summary(response: Response): Promise<readonly unknown[]> {
  return [response.status, response.headers.get("content-range"), response.headers.get("content-length"), await response.text()];
}

describe("parseRange", (): void => {
  it.each(RANGES)("reads %j of %i bytes", (header: string | null, size: number, expected: RangeCase[2]): void => {
    expect(parseRange(header, size)).toEqual(expected);
  });
});

describe("rangeResponse", (): void => {
  it("sends everything when no range is asked for", async (): Promise<void> => {
    const response: Response = await rangeResponse(ask(), digits());
    expect(Object.fromEntries(response.headers)).toEqual({
      "accept-ranges": "bytes",
      "content-length": "10",
      "content-type": "text/plain",
      etag: '"v1"',
      "last-modified": MODIFIED_TEXT,
    });
    expect(await summary(response)).toEqual([200, null, "10", TEXT]);
  });

  it("sends and reads only the span that is asked for", async (): Promise<void> => {
    const log: ReadLog = { spans: [] };
    const middle: Response = await rangeResponse(ask({ range: "bytes=2-4" }), digits(log));
    expect(await summary(middle)).toEqual([206, "bytes 2-4/10", "3", "234"]);
    const tail: Response = await rangeResponse(ask({ range: "bytes=-3" }), digits(log));
    expect(await summary(tail)).toEqual([206, "bytes 7-9/10", "3", "789"]);
    // Safari asks this way and wants a 206 back, not a 200.
    const all: Response = await rangeResponse(ask({ range: "bytes=0-" }), digits(log));
    expect(await summary(all)).toEqual([206, "bytes 0-9/10", "10", TEXT]);
    expect(log.spans).toEqual([{ start: 2, end: 4 }, { start: 7, end: 9 }, { start: 0, end: 9 }]);
  });

  it("answers 416 without reading, and lets no cache keep it", async (): Promise<void> => {
    const log: ReadLog = { spans: [] };
    const response: Response = await rangeResponse(ask({ range: "bytes=10-" }), digits(log), {
      headers: { "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
    });
    expect(await summary(response)).toEqual([416, "bytes */10", "0", ""]);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(log.spans).toEqual([]);
  });

  it("describes the whole thing for HEAD, without reading and whatever the range", async (): Promise<void> => {
    const log: ReadLog = { spans: [] };
    const response: Response = await rangeResponse(ask({ range: "bytes=2-4" }, "HEAD"), digits(log));
    expect(await summary(response)).toEqual([200, null, "10", ""]);
    expect(log.spans).toEqual([]);
  });

  it("refuses other methods", async (): Promise<void> => {
    const response: Response = await rangeResponse(ask({}, "POST"), digits());
    expect([response.status, response.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
  });

  it.each([
    ['"v1"', true],
    [MODIFIED_TEXT, true],
    ['"v0"', false],
    ['W/"v1"', false],
    ["Tue, 17 Nov 2026 21:42:06 GMT", false],
    ["Tue, 17 Nov 2026 21:42:08 GMT", false],
    ["nonsense", false],
  ])("honours a range with If-Range %s: %s", async (ifRange: string, isHonoured: boolean): Promise<void> => {
    const response: Response = await rangeResponse(ask({ range: "bytes=2-4", "if-range": ifRange }), digits());
    expect(await response.text()).toBe(isHonoured ? "234" : TEXT);
    expect(response.status).toBe(isHonoured ? 206 : 200);
  });

  it("never joins a range to a weak ETag", async (): Promise<void> => {
    const request: Request = ask({ range: "bytes=2-4", "if-range": 'W/"v1"' });
    expect((await rangeResponse(request, digits({ spans: [] }, 'W/"v1"'))).status).toBe(200);
  });

  it("does not trust a date from the second the bytes were written in", async (): Promise<void> => {
    const lastModified: Date = new Date();
    const request: Request = ask({ range: "bytes=2-4", "if-range": lastModified.toUTCString() });
    const response: Response = await rangeResponse(request, { ...digits(), lastModified });
    expect(response.status).toBe(200);
  });

  it("answers an out-of-date If-Range with everything, even for a span that no longer exists", async (): Promise<void> => {
    const response: Response = await rangeResponse(ask({ range: "bytes=500-", "if-range": '"v0"' }), digits());
    expect(await summary(response)).toEqual([200, null, "10", TEXT]);
  });

  it.each([
    [{ "if-none-match": '"v1"' }, 304],
    [{ "if-none-match": '"v0", W/"v1"' }, 304],
    [{ "if-none-match": "*" }, 304],
    [{ "if-none-match": '"v0"' }, 200],
    [{ "if-none-match": '"v0"', "if-modified-since": MODIFIED_TEXT }, 200],
    [{ "if-modified-since": MODIFIED_TEXT }, 304],
    [{ "if-modified-since": "Tue, 17 Nov 2026 21:42:06 GMT" }, 200],
    [{ "if-modified-since": "yesterday" }, 200],
    [{ "if-none-match": '"v1"', range: "bytes=2-4" }, 304],
  ])("answers %j with %i", async (headers: Readonly<Record<string, string>>, status: number): Promise<void> => {
    const response: Response = await rangeResponse(ask(headers), digits());
    expect(response.status).toBe(status);
    expect(response.headers.get("etag")).toBe('"v1"');
  });

  it("lets the caller's headers win over the source's, but not over the range", async (): Promise<void> => {
    const response: Response = await rangeResponse(ask({ range: "bytes=0-0" }), digits(), {
      headers: { "Content-Type": "audio/mpeg", "Content-Length": "999", "Content-Range": "bytes 1-2/3" },
    });
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(await summary(response)).toEqual([206, "bytes 0-0/10", "1", "0"]);
  });

  it("answers for something empty", async (): Promise<void> => {
    const empty: ByteSource = bytesSource(new Uint8Array(0));
    const whole: Response = await rangeResponse(ask(), empty);
    expect(await summary(whole)).toEqual([200, null, "0", ""]);
    expect(whole.headers.get("content-type")).toBe("application/octet-stream");
    expect((await rangeResponse(ask({ range: "bytes=0-" }), empty)).status).toBe(416);
  });

  it("passes on an error from the source", async (): Promise<void> => {
    const broken: ByteSource = {
      size: 10,
      read: (): BodyInit => {
        throw new Error("the disk is gone");
      },
    };
    await expect(rangeResponse(ask(), broken)).rejects.toThrow("the disk is gone");
  });
});

describe("fetchedSource", (): void => {
  type Upstream = Fetcher & { fetches: number; pulled: number; isCancelled: boolean; etag: string };

  let paths: number = 0;

  /** A server with `size` bytes in chunks of 4, each byte its own position, that counts what is taken from it. */
  function upstream(size: number, headers: Readonly<Record<string, string>>, status: number = 200): Upstream {
    let server: Upstream = {
      fetches: 0,
      pulled: 0,
      isCancelled: false,
      etag: '"v1"',
      async fetch(): Promise<Response> {
        server.fetches += 1;
        let position: number = 0;
        const body: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>(
          {
            pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
              if (position >= size) {
                controller.close();
                return;
              }
              controller.enqueue(Uint8Array.from([position, position + 1, position + 2, position + 3]));
              position += 4;
              server.pulled += 1;
            },
            cancel(): void {
              server.isCancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { status, headers: { etag: server.etag, ...headers } });
      },
    };
    return server;
  }

  /** An address no other test has used, since counted sizes are remembered. */
  function newUrl(): string {
    paths += 1;
    return `https://media.example.test/${paths}`;
  }

  async function bytesFor(range: string, server: Upstream, url: string = newUrl()): Promise<readonly number[]> {
    const source: ByteSource | undefined = await fetchedSource(server, url);
    if (source === undefined) {
      throw new Error("Expected a source");
    }
    return [...new Uint8Array(await (await rangeResponse(ask({ range }), source)).arrayBuffer())];
  }

  it("cuts a span out of the stream, across its chunks", async (): Promise<void> => {
    expect(await bytesFor("bytes=5-12", upstream(20, LENGTH))).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
    expect(await bytesFor("bytes=8-11", upstream(20, LENGTH))).toEqual([8, 9, 10, 11]);
    expect(await bytesFor("bytes=-1", upstream(20, LENGTH))).toEqual([19]);
    expect(await bytesFor("bytes=0-", upstream(20, LENGTH))).toHaveLength(20);
  });

  it("stops reading once it has the span", async (): Promise<void> => {
    const server: Upstream = upstream(4000, { "content-length": "4000" });
    expect(await bytesFor("bytes=4-7", server)).toEqual([4, 5, 6, 7]);
    expect([server.fetches, server.pulled, server.isCancelled]).toEqual([1, 2, true]);
  });

  it("counts the bytes once for each version when the server does not say", async (): Promise<void> => {
    let server: Upstream = upstream(20, {});
    const url: string = newUrl();
    expect(await bytesFor("bytes=-2", server, url)).toEqual([18, 19]);
    expect(server.fetches).toBe(2);
    expect(await bytesFor("bytes=0-1", server, url)).toEqual([0, 1]);
    expect(server.fetches).toBe(3);
    server.etag = '"v2"';
    expect(await bytesFor("bytes=0-1", server, url)).toEqual([0, 1]);
    expect(server.fetches).toBe(5);
  });

  it("answers 503 when the version changes between counting and reading", async (): Promise<void> => {
    let server: Upstream = upstream(20, {});
    const source: ByteSource | undefined = await fetchedSource(server, newUrl());
    server.etag = '"v2"';
    const response: Response | undefined = source && (await rangeResponse(ask({ range: "bytes=0-1" }), source));
    expect(response?.status).toBe(503);
  });

  it("fails when the stream is shorter than it said", async (): Promise<void> => {
    await expect(bytesFor("bytes=2-19", upstream(8, LENGTH))).rejects.toThrow("ended at byte 8");
  });

  it("does not cut a compressed answer or a 404", async (): Promise<void> => {
    expect(await fetchedSource(upstream(20, { ...LENGTH, "content-encoding": "gzip" }), newUrl())).toBeUndefined();
    const missing: Upstream = upstream(20, LENGTH, 404);
    expect(await fetchedSource(missing, newUrl())).toBeUndefined();
    expect(missing.isCancelled).toBe(true);
  });
});
