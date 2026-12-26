import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT: string = path.join(import.meta.dirname, "..");
const BYTES: Buffer = randomBytes(1_500_000);

let assets: string = "";
let worker: Miniflare | undefined;

/** One request to the Worker, over HTTP as a browser would send it. */
async function ask(pathname: string, headers: Readonly<Record<string, string>> = {}, method: string = "GET"): Promise<Response> {
  const address: URL | undefined = await worker?.ready;
  return fetch(new URL(pathname, address), { method, headers });
}

async function bytesOf(response: Response): Promise<Buffer> {
  return Buffer.from(await response.arrayBuffer());
}

beforeAll(async (): Promise<void> => {
  assets = await mkdtemp(path.join(tmpdir(), "range-response-assets-"));
  await writeFile(path.join(assets, "film.mp4"), BYTES);
  worker = new Miniflare({
    rootPath: ROOT,
    modules: true,
    modulesRoot: ROOT,
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    scriptPath: "build/test/worker/worker.js",
    compatibilityDate: "2026-07-01",
    r2Buckets: ["MEDIA"],
    assets: { directory: assets, binding: "ASSETS", routerConfig: { invoke_user_worker_ahead_of_assets: true, has_user_worker: true } },
  });
  for (const key of ["song.mp3", "race.mp3"]) {
    const stored: Response = await fetch(new URL(`/r2/${key}`, await worker.ready), { method: "PUT", body: new Uint8Array(BYTES) });
    expect(stored.status).toBe(204);
  }
}, 60_000);

afterAll(async (): Promise<void> => {
  await worker?.dispose();
  await rm(assets, { recursive: true });
});

describe.each([
  ["an R2 object", "/r2/song.mp3", "audio/mpeg"],
  ["a static asset", "/film.mp4", "video/mp4"],
])("%s in the Workers runtime", (_name: string, pathname: string, contentType: string): void => {
  it("comes whole, with its length", async (): Promise<void> => {
    const response: Response = await ask(pathname);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("1500000");
    expect(response.headers.get("content-type")).toBe(contentType);
    expect((await bytesOf(response)).equals(BYTES)).toBe(true);
  });

  it("comes in parts, with their length", async (): Promise<void> => {
    const middle: Response = await ask(pathname, { range: "bytes=700000-899999" });
    expect([middle.status, middle.headers.get("content-range")]).toEqual([206, "bytes 700000-899999/1500000"]);
    expect(middle.headers.get("content-length")).toBe("200000");
    expect((await bytesOf(middle)).equals(BYTES.subarray(700_000, 900_000))).toBe(true);
    const tail: Response = await ask(pathname, { range: "bytes=-9999999" });
    expect([tail.status, tail.headers.get("content-range")]).toEqual([206, "bytes 0-1499999/1500000"]);
    expect((await bytesOf(tail)).equals(BYTES)).toBe(true);
  });

  it("answers 416, 304, HEAD and If-Range", async (): Promise<void> => {
    const past: Response = await ask(pathname, { range: "bytes=1500000-" });
    expect([past.status, past.headers.get("content-range")]).toEqual([416, "bytes */1500000"]);
    const head: Response = await ask(pathname, {}, "HEAD");
    expect([head.status, head.headers.get("content-length")]).toEqual([200, "1500000"]);
    const etag: string = head.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[^"]+"$/);
    expect((await ask(pathname, { "if-none-match": etag })).status).toBe(304);
    expect((await ask(pathname, { range: "bytes=0-9", "if-range": etag })).status).toBe(206);
    expect((await ask(pathname, { range: "bytes=0-9", "if-range": '"another"' })).status).toBe(200);
  });
});

describe("an R2 object that is replaced while it is being answered", (): void => {
  it("gets a 503 and not a mix of both", async (): Promise<void> => {
    const response: Response = await ask("/r2/race.mp3", { range: "bytes=0-3", "x-replace": "yes" });
    expect([response.status, response.headers.get("retry-after"), await response.text()]).toEqual([503, "1", ""]);
    expect((await bytesOf(await ask("/r2/race.mp3"))).toString()).toBe("replaced");
  });

  it("is a 404 for the caller to give when there is none", async (): Promise<void> => {
    expect((await ask("/r2/none.mp3")).status).toBe(404);
  });
});

describe("a static asset that is missing", (): void => {
  it("is answered by the assets themselves", async (): Promise<void> => {
    expect((await ask("/none.mp4")).status).toBe(404);
  });
});
