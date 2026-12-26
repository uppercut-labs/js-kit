import type { BigIntStats } from "node:fs";
import { open, stat, type FileHandle, type FileReadResult } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { ByteSpan } from "./parse-range.js";
import {
  rangeResponse,
  SourceChangedError,
  type ByteSource,
  type RangeResponseOptions,
} from "./range-response.js";

const CHUNK_BYTES: number = 64 * 1024;
const READ_HEADERS: readonly string[] = ["range", "if-range", "if-none-match", "if-modified-since"];

function hasCode(error: unknown, codes: readonly string[]): boolean {
  return error instanceof Error && "code" in error && codes.includes(String(error.code));
}

/** Changes whenever the file is written or replaced: the time is in nanoseconds and a replaced file has a new inode. */
function etagOf(stats: BigIntStats): string {
  return `"${[stats.size, stats.mtimeNs, stats.ino].map((part: bigint): string => part.toString(36)).join("-")}"`;
}

/** Reads `span` as it is asked for, and closes the file at the end, on an error, on a cancel and on an abort. */
function streamSpan(file: FileHandle, span: ByteSpan, signal: AbortSignal | undefined): ReadableStream<Uint8Array> {
  let position: number = span.start;
  let isOpen: boolean = true;

  async function close(): Promise<void> {
    if (isOpen) {
      isOpen = false;
      signal?.removeEventListener("abort", closeOnAbort);
      await file.close();
    }
  }
  function closeOnAbort(): void {
    close().catch((): void => {
      // The reader is gone, so there is nobody left to tell.
    });
  }
  signal?.addEventListener("abort", closeOnAbort, { once: true });
  if (signal?.aborted === true) {
    closeOnAbort();
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
      try {
        signal?.throwIfAborted();
        const wanted: number = Math.min(CHUNK_BYTES, span.end + 1 - position);
        const read: FileReadResult<Uint8Array> = await file.read(new Uint8Array(wanted), 0, wanted, position);
        if (read.bytesRead === 0) {
          // Ending here would pass off a short file as a whole one.
          throw new Error(`The file ended at byte ${position}, before byte ${span.end}`);
        }
        position += read.bytesRead;
        controller.enqueue(read.buffer.subarray(0, read.bytesRead));
        if (position > span.end) {
          controller.close();
          await close();
        }
      } catch (error: unknown) {
        await close();
        throw error;
      }
    },
    cancel: close,
  });
}

/** A file on disk, or undefined when nothing is there or it is not a regular file. */
export async function fileSource(path: string): Promise<ByteSource | undefined> {
  let stats: BigIntStats;
  try {
    stats = await stat(path, { bigint: true });
  } catch (error: unknown) {
    if (hasCode(error, ["ENOENT", "ENOTDIR"])) {
      return undefined;
    }
    throw error;
  }
  if (!stats.isFile()) {
    return undefined;
  }
  const etag: string = etagOf(stats);
  return {
    size: Number(stats.size),
    etag,
    lastModified: stats.mtime,
    async read(span: ByteSpan, signal: AbortSignal | undefined): Promise<BodyInit> {
      let file: FileHandle;
      try {
        file = await open(path);
      } catch (error: unknown) {
        throw hasCode(error, ["ENOENT"]) ? new SourceChangedError({ cause: error }) : error;
      }
      if (etagOf(await file.stat({ bigint: true })) !== etag) {
        await file.close();
        throw new SourceChangedError();
      }
      return streamSpan(file, span, signal);
    },
  };
}

/** `rangeResponse` for a `node:http` server. Resolves when the answer is sent, or when the client has gone. */
export async function sendRange(
  request: IncomingMessage,
  response: ServerResponse,
  source: ByteSource,
  options: RangeResponseOptions = {},
): Promise<void> {
  let headers: Headers = new Headers();
  for (const name of READ_HEADERS) {
    const value: string | string[] | undefined = request.headers[name];
    if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  let gone: AbortController = new AbortController();
  response.once("close", (): void => gone.abort());
  const answer: Response = await rangeResponse(
    { method: request.method ?? "GET", headers, signal: gone.signal },
    source,
    options,
  );
  response.writeHead(answer.status, Object.fromEntries(answer.headers));
  if (answer.body === null) {
    response.end();
    return;
  }
  try {
    await pipeline(Readable.fromWeb(answer.body as NodeReadableStream), response);
  } catch (error: unknown) {
    if (!gone.signal.aborted || !hasCode(error, ["ERR_STREAM_PREMATURE_CLOSE", "ABORT_ERR"])) {
      throw error;
    }
  }
}
