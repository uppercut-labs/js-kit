import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rename, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rangeResponse, type ByteSource } from "../src/index.js";
import { fileSource, sendRange } from "../src/node.js";

const run: (file: string, args: readonly string[]) => Promise<{ readonly stdout: string }> = promisify(execFile);
const SONG: Buffer = randomBytes(3_000_000);

let folder: string = "";
let song: string = "";
let url: string = "";
let failures: unknown[] = [];

/** Says it has ten bytes and fails after four. */
const FAILING: ByteSource = {
  size: 10,
  read(): BodyInit {
    let sent: number = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
        sent += 1;
        if (sent > 1) {
          throw new Error("the disk is gone");
        }
        controller.enqueue(new Uint8Array(4));
      },
    });
  },
};

async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const source: ByteSource | undefined = request.url === "/failing" ? FAILING : await fileSource(song);
  if (source === undefined) {
    response.writeHead(404).end();
    return;
  }
  await sendRange(request, response, source, { headers: { "Content-Type": "audio/mpeg" } });
}

const server: Server = createServer((request: IncomingMessage, response: ServerResponse): void => {
  serve(request, response).catch((error: unknown): void => {
    failures.push(error);
    response.destroy();
  });
});

beforeAll(async (): Promise<void> => {
  folder = await mkdtemp(path.join(tmpdir(), "range-response-"));
  song = path.join(folder, "song.mp3");
  await writeFile(song, SONG);
  await new Promise<void>((resolve: () => void): void => {
    server.listen(0, "127.0.0.1", resolve);
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/song.mp3`;
});

afterAll(async (): Promise<void> => {
  server.closeAllConnections();
  await new Promise<void>((resolve: () => void): void => {
    server.close((): void => resolve());
  });
  await rm(folder, { recursive: true });
});

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** How many files in this folder the process has open. Linux lists them; elsewhere this cannot be asked. */
async function openFiles(): Promise<number | undefined> {
  if (process.platform !== "linux") {
    return undefined;
  }
  const { readlink }: typeof import("node:fs/promises") = await import("node:fs/promises");
  const links: readonly string[] = await Promise.all(
    (await readdir("/proc/self/fd")).map((fd: string): Promise<string> => readlink(`/proc/self/fd/${fd}`).catch((): string => "")),
  );
  return links.filter((link: string): boolean => link.startsWith(folder)).length;
}

async function expectNoOpenFiles(): Promise<void> {
  await expect.poll(openFiles).toBeOneOf([0, undefined]);
}

/** The source for a file that is there. */
async function sourceOf(file: string): Promise<ByteSource> {
  const source: ByteSource | undefined = await fileSource(file);
  if (source === undefined) {
    throw new Error(`Expected a file at ${file}`);
  }
  return source;
}

describe("sendRange over real HTTP", (): void => {
  it("sends a whole file and a part of one to fetch", async (): Promise<void> => {
    const whole: Response = await fetch(url);
    expect([whole.status, whole.headers.get("content-length")]).toEqual([200, "3000000"]);
    expect(digest(await whole.bytes())).toBe(digest(SONG));
    const part: Response = await fetch(url, { headers: { range: "bytes=1000000-1999999" } });
    expect([part.status, part.headers.get("content-range")]).toEqual([206, "bytes 1000000-1999999/3000000"]);
    expect(digest(await part.bytes())).toBe(digest(SONG.subarray(1_000_000, 2_000_000)));
    await expectNoOpenFiles();
  });

  it("lets curl resume a download that was cut off", async (): Promise<void> => {
    const partial: string = path.join(folder, "download.mp3");
    await writeFile(partial, SONG.subarray(0, 1_234_567));
    await run("curl", ["--silent", "--fail", "--continue-at", "-", "--output", partial, url]);
    const { stdout }: { readonly stdout: string } = await run("sha256sum", [partial]).catch(
      (): Promise<{ readonly stdout: string }> => run("shasum", ["-a", "256", partial]),
    );
    expect(stdout.split(" ")[0]).toBe(digest(SONG));
  });

  it("answers curl's HEAD, 304 and 416", async (): Promise<void> => {
    const { stdout: head }: { readonly stdout: string } = await run("curl", ["--silent", "--head", url]);
    expect(head).toMatch(/^HTTP\/1.1 200 OK\r\n/);
    const etag: string = /etag: (.*)\r/i.exec(head)?.[1] ?? "";
    const code: readonly string[] = ["--silent", "--output", "/dev/null", "--write-out", "%{http_code}"];
    expect((await run("curl", [...code, "--header", `If-None-Match: ${etag}`, url])).stdout).toBe("304");
    expect((await run("curl", [...code, "--range", "3000000-", url])).stdout).toBe("416");
  });

  it("closes the file when the client leaves half way", async (): Promise<void> => {
    await new Promise<void>((resolve: () => void, reject: (error: unknown) => void): void => {
      const client: ClientRequest = httpRequest(url, { headers: { range: "bytes=0-" } }, (answer: IncomingMessage): void => {
        answer.once("data", (): void => {
          answer.destroy();
          resolve();
        });
      });
      client.on("error", reject);
      client.end();
    });
    await expectNoOpenFiles();
    expect(failures).toEqual([]);
  });

  it("breaks the connection when the file is cut short, so the client never takes it for whole", async (): Promise<void> => {
    const short: string = path.join(folder, "short.mp3");
    await writeFile(short, SONG);
    const source: ByteSource = await sourceOf(short);
    const response: Response = await rangeResponse(new Request("http://x/"), source);
    await truncate(short, 100_000);
    await expect(response.arrayBuffer()).rejects.toThrow("The file ended at byte");
    await expectNoOpenFiles();
  });
});

describe("a source that fails", (): void => {
  it("is told to the caller, and the client's download breaks", async (): Promise<void> => {
    const response: Response = await fetch(new URL("/failing", url));
    await expect(response.arrayBuffer()).rejects.toThrow("terminated");
    expect(String(failures.splice(0))).toContain("the disk is gone");
  });
});

describe("fileSource", (): void => {
  it("gives nothing for a missing file or a folder", async (): Promise<void> => {
    expect(await fileSource(path.join(folder, "none.mp3"))).toBeUndefined();
    expect(await fileSource(path.join(song, "below-a-file"))).toBeUndefined();
    expect(await fileSource(folder)).toBeUndefined();
  });

  it("answers 503 when the file is replaced or removed before it is read", async (): Promise<void> => {
    const file: string = path.join(folder, "replaced.mp3");
    await writeFile(file, "old bytes");
    const before: ByteSource = await sourceOf(file);
    await writeFile(`${file}.new`, "new bytes");
    // Same size, same times: only the file itself differs.
    await utimes(`${file}.new`, before.lastModified ?? 0, before.lastModified ?? 0);
    await rename(`${file}.new`, file);
    const request: Request = new Request("http://x/", { headers: { range: "bytes=0-2" } });
    const replaced: Response = await rangeResponse(request, before);
    expect([replaced.status, replaced.headers.get("retry-after"), await replaced.text()]).toEqual([503, "1", ""]);
    const after: ByteSource = await sourceOf(file);
    expect(after.etag).not.toBe(before.etag);
    await rm(file);
    expect((await rangeResponse(request, after)).status).toBe(503);
    await expectNoOpenFiles();
  });

  it("closes the file when the reader cancels or the request is aborted", async (): Promise<void> => {
    const source: ByteSource = await sourceOf(song);
    const cancelled: Response = await rangeResponse(new Request("http://x/"), source);
    // Let the read ahead finish, or its own failure closes the file and hides a cancel that does not.
    await new Promise<void>((resolve: () => void): void => {
      setTimeout(resolve, 50);
    });
    await cancelled.body?.cancel();
    // At once: left alone, garbage collection closes a forgotten file a moment later.
    expect(await openFiles()).toBeOneOf([0, undefined]);
    let controller: AbortController = new AbortController();
    const unread: Request = new Request("http://x/", { signal: controller.signal });
    await rangeResponse(unread, source);
    controller.abort();
    await expectNoOpenFiles();
  });
});
