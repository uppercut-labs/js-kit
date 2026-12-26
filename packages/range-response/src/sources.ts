import type { ByteSpan } from "./parse-range.js";
import { SourceChangedError, type ByteSource } from "./range-response.js";

type SourceDetails = Pick<ByteSource, "etag" | "lastModified" | "headers">;

/** What is used of an R2 object's description. `R2Object` from Cloudflare's types fits. */
export type R2ObjectInfo = {
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
  readonly uploaded: Date;
  writeHttpMetadata(headers: Headers): void;
};

export type R2ReadOptions = {
  readonly range: { readonly offset: number; readonly length: number };
  readonly onlyIf: { readonly etagMatches: string };
};

/** What is used of an R2 bucket. `R2Bucket` from Cloudflare's types fits. */
export interface R2Reader {
  head(key: string): Promise<R2ObjectInfo | null>;
  /** The object, without a body when `onlyIf` does not hold. */
  get(key: string, options: R2ReadOptions): Promise<R2ObjectInfo | { readonly body: ReadableStream } | null>;
}

/** Bytes that are already in memory. */
export function bytesSource(bytes: Uint8Array<ArrayBuffer>, details: SourceDetails = {}): ByteSource {
  return {
    ...details,
    size: bytes.byteLength,
    read: (span: ByteSpan): BodyInit => bytes.subarray(span.start, span.end + 1),
  };
}

/**
 * An object in a Cloudflare R2 bucket, or undefined when there is none. The read asks for the version whose size was
 * read, so an object that is replaced in between is never sent in part.
 */
export async function r2Source(bucket: R2Reader, key: string): Promise<ByteSource | undefined> {
  const info: R2ObjectInfo | null = await bucket.head(key);
  if (info === null) {
    return undefined;
  }
  let headers: Headers = new Headers();
  info.writeHttpMetadata(headers);
  return {
    size: info.size,
    etag: info.httpEtag,
    lastModified: info.uploaded,
    headers,
    async read(span: ByteSpan): Promise<BodyInit> {
      const object: R2ObjectInfo | { readonly body: ReadableStream } | null = await bucket.get(key, {
        range: { offset: span.start, length: span.end - span.start + 1 },
        onlyIf: { etagMatches: info.etag },
      });
      if (object === null || !("body" in object)) {
        throw new SourceChangedError();
      }
      return object.body;
    },
  };
}

/** The bytes of `span` from a stream that starts at byte 0. What comes before is read and dropped. */
function sliceStream(stream: ReadableStream<Uint8Array>, span: ByteSpan): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> = stream.getReader();
  let position: number = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
      let sent: number = 0;
      while (sent === 0) {
        const chunk: ReadableStreamReadResult<Uint8Array> = await reader.read();
        if (chunk.done) {
          throw new Error(`The stream ended at byte ${position}, before byte ${span.end}`);
        }
        const from: number = Math.max(0, span.start - position);
        const to: number = Math.min(chunk.value.byteLength, span.end + 1 - position);
        position += chunk.value.byteLength;
        if (to > from) {
          controller.enqueue(chunk.value.subarray(from, to));
          sent = to - from;
        }
      }
      if (position > span.end) {
        controller.close();
        await reader.cancel();
      }
    },
    cancel: (reason: unknown): Promise<void> => reader.cancel(reason),
  });
}

type FixedLengthStreamConstructor = new (length: number) => TransformStream<Uint8Array, Uint8Array>;

/** Gives a stream made in script a known length. The Workers runtime drops Content-Length without it. */
function withKnownLength(stream: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  const constructor: unknown = Reflect.get(globalThis, "FixedLengthStream");
  if (typeof constructor !== "function") {
    return stream;
  }
  // Only the Workers runtime has a global of this name, and this is its documented shape.
  const FixedLengthStream: FixedLengthStreamConstructor = constructor as FixedLengthStreamConstructor;
  const fixed: TransformStream<Uint8Array, Uint8Array> = new FixedLengthStream(length);
  stream.pipeTo(fixed.writable).catch((): void => {
    // Whoever reads the other end is given the same error.
  });
  return fixed.readable;
}

/** Anything with a `fetch`: the static assets of a Worker (`env.ASSETS`), a service binding, or `{ fetch }`. */
export interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

/** The size of each version of each address whose server did not say. A new version has a new ETag. */
let countedSizes: Map<string, number> = new Map<string, number>();

async function countBytes(stream: ReadableStream<Uint8Array>): Promise<number> {
  let reader: ReadableStreamDefaultReader<Uint8Array> = stream.getReader();
  let count: number = 0;
  for (;;) {
    const chunk: ReadableStreamReadResult<Uint8Array> = await reader.read();
    if (chunk.done) {
      return count;
    }
    count += chunk.value.byteLength;
  }
}

/**
 * Something that can only be fetched whole, such as a static asset of a Worker. Undefined when it cannot be cut: the
 * answer is not a 200, has no body or is compressed. Pass the request on as it is then.
 *
 * Nothing is held in memory, but a span near the end reads everything before it. A server that does not say the size,
 * as `env.ASSETS` does not, has its bytes counted once for each ETag, and then the bytes are fetched a second time.
 */
export async function fetchedSource(fetcher: Fetcher, url: string): Promise<ByteSource | undefined> {
  function fetchWhole(): Promise<Response> {
    // A compressed answer has other bytes than the ones a range counts.
    return fetcher.fetch(new Request(url, { headers: { "accept-encoding": "identity" } }));
  }

  const response: Response = await fetchWhole();
  const body: ReadableStream<Uint8Array> | null = response.body;
  if (response.status !== 200 || body === null || response.headers.has("content-encoding")) {
    await body?.cancel();
    return undefined;
  }
  const etag: string | null = response.headers.get("etag");
  const version: string = `${url} ${etag}`;
  const length: string | null = response.headers.get("content-length");
  const knownSize: number | undefined = length === null ? countedSizes.get(version) : Number(length);
  const size: number = knownSize ?? (await countBytes(body));
  if (knownSize === undefined && etag !== null) {
    countedSizes.set(version, size);
  }

  async function unreadBody(): Promise<ReadableStream<Uint8Array>> {
    if (knownSize !== undefined && body !== null) {
      return body;
    }
    const again: Response = await fetchWhole();
    if (again.status !== 200 || again.body === null || again.headers.get("etag") !== etag) {
      throw new SourceChangedError();
    }
    return again.body;
  }

  const modified: Date = new Date(response.headers.get("last-modified") ?? "");
  return {
    size,
    etag: etag ?? undefined,
    lastModified: Number.isNaN(modified.getTime()) ? undefined : modified,
    headers: response.headers,
    async read(span: ByteSpan): Promise<BodyInit> {
      const whole: ReadableStream<Uint8Array> = await unreadBody();
      const isWhole: boolean = span.start === 0 && span.end === size - 1;
      return isWhole ? whole : withKnownLength(sliceStream(whole, span), span.end - span.start + 1);
    },
  };
}
