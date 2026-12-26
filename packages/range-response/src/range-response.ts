import { parseRange, type ByteSpan } from "./parse-range.js";

/** Something whose bytes can be read from any point. */
export interface ByteSource {
  /** The size of the whole thing, in bytes. */
  readonly size: number;
  /** As the header has it, quotes included. Leave it out when the bytes can change without it changing. */
  readonly etag?: string | undefined;
  readonly lastModified?: Date | undefined;
  /** Headers that describe the bytes, such as Content-Type. */
  readonly headers?: Headers | undefined;
  /**
   * The bytes of one span. Called once at most, and never for a HEAD, a 304 or a 416. Throws a SourceChangedError
   * when the bytes are no longer the ones that `size` and `etag` describe.
   */
  read(span: ByteSpan, signal: AbortSignal | undefined): BodyInit | Promise<BodyInit>;
}

/** What is read of a request. A `Request` has it all. */
export type RangeRequest = {
  readonly method: string;
  readonly headers: Headers;
  readonly signal?: AbortSignal | undefined;
};

export type RangeResponseOptions = {
  /** Sent with every answer, for example Content-Type, Cache-Control and security headers. They win over the source's. */
  readonly headers?: HeadersInit;
};

/** The bytes were replaced after their size was read. `rangeResponse` answers it with a 503 that says to try again. */
export class SourceChangedError extends Error {
  override readonly name: string = "SourceChangedError";

  constructor(options?: ErrorOptions) {
    super("The bytes changed while they were being read", options);
  }
}

function wholeSeconds(time: Date): number {
  return Math.floor(time.getTime() / 1000);
}

/** Whether the client's copy is still good, by RFC 9110 section 13.1.2 and 13.1.3. */
function isNotModified(request: RangeRequest, source: ByteSource): boolean {
  const noneMatch: string | null = request.headers.get("if-none-match");
  if (noneMatch !== null) {
    const known: readonly string[] = noneMatch.match(/"[^"]*"/g) ?? [];
    const current: string | undefined = source.etag?.replace(/^W\//, "");
    return noneMatch.trim() === "*" || (current !== undefined && known.includes(current));
  }
  const since: number = Date.parse(request.headers.get("if-modified-since") ?? "");
  return source.lastModified !== undefined && wholeSeconds(source.lastModified) <= since / 1000;
}

/**
 * Whether the range is for the version the client already holds part of. If-Range needs an exact match: joining old
 * bytes to new ones gives a file that never existed. A weak ETag promises too little for that, so it never matches.
 */
function isSameVersion(ifRange: string | null, source: ByteSource): boolean {
  if (ifRange === null) {
    return true;
  }
  if (ifRange.includes('"')) {
    return ifRange === source.etag && !ifRange.startsWith("W/");
  }
  // A date counts in seconds, so within the second of a write it cannot tell that write from the next one.
  return (
    source.lastModified !== undefined &&
    wholeSeconds(source.lastModified) === Date.parse(ifRange) / 1000 &&
    Date.now() - source.lastModified.getTime() >= 1000
  );
}

function answerHeaders(source: ByteSource, options: RangeResponseOptions): Headers {
  let headers: Headers = new Headers({ "content-type": "application/octet-stream" });
  for (const given of [source.headers, new Headers(options.headers)]) {
    given?.forEach((value: string, name: string): void => headers.set(name, value));
  }
  // A fetched response brings its own, which is right for a whole 200 and nothing else.
  headers.delete("content-length");
  headers.set("accept-ranges", "bytes");
  if (source.etag !== undefined) {
    headers.set("etag", source.etag);
  }
  if (source.lastModified !== undefined) {
    headers.set("last-modified", source.lastModified.toUTCString());
  }
  return headers;
}

/** An answer without the bytes, which a cache must not keep in their place. */
function refusal(status: number, given: Headers, extra: Readonly<Record<string, string>>): Response {
  let headers: Headers = new Headers(given);
  for (const name of ["content-type", "content-disposition", "etag", "last-modified"]) {
    headers.delete(name);
  }
  headers.set("cache-control", "no-store");
  for (const [name, value] of Object.entries(extra)) {
    headers.set(name, value);
  }
  return new Response(null, { status, headers });
}

/**
 * Answers a GET or HEAD for `source`: 200 with everything, 206 with the span that was asked for, 304 when the client's
 * copy is still good, 416 when the span is past the end, 405 for another method. Only the span is read.
 */
export async function rangeResponse(
  request: RangeRequest,
  source: ByteSource,
  options: RangeResponseOptions = {},
): Promise<Response> {
  let headers: Headers = answerHeaders(source, options);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return refusal(405, headers, { allow: "GET, HEAD" });
  }
  if (isNotModified(request, source)) {
    headers.delete("content-type");
    return new Response(null, { status: 304, headers });
  }
  headers.set("content-length", String(source.size));
  if (request.method === "HEAD") {
    // Range is defined for GET alone, so HEAD describes the whole thing.
    return new Response(null, { headers });
  }

  const isRangeWanted: boolean = isSameVersion(request.headers.get("if-range"), source);
  const range: ByteSpan | "unsatisfiable" | undefined = isRangeWanted
    ? parseRange(request.headers.get("range"), source.size)
    : undefined;
  if (range === "unsatisfiable") {
    return refusal(416, headers, { "content-range": `bytes */${source.size}`, "content-length": "0" });
  }
  if (range !== undefined) {
    headers.set("content-range", `bytes ${range.start}-${range.end}/${source.size}`);
    headers.set("content-length", String(range.end - range.start + 1));
  }
  if (source.size === 0) {
    return new Response(null, { headers });
  }
  try {
    const body: BodyInit = await source.read(range ?? { start: 0, end: source.size - 1 }, request.signal);
    return new Response(body, { status: range === undefined ? 200 : 206, headers });
  } catch (error: unknown) {
    if (error instanceof SourceChangedError) {
      return refusal(503, headers, { "retry-after": "1", "content-length": "0" });
    }
    throw error;
  }
}
