// The Worker that workers.test.ts runs: /r2/<key> from a bucket, anything else from the static assets. It is checked
// against Cloudflare's own types, so it also shows that R2Bucket and Fetcher fit.
import { fetchedSource, r2Source, rangeResponse, type ByteSource } from "../../src/index.js";

type Env = {
  readonly MEDIA: R2Bucket;
  readonly ASSETS: Fetcher;
};

const HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "public, max-age=3600",
  "X-Content-Type-Options": "nosniff",
};

async function answerFromBucket(request: Request, bucket: R2Bucket, key: string): Promise<Response> {
  if (request.method === "PUT") {
    await bucket.put(key, request.body, { httpMetadata: { contentType: "audio/mpeg" } });
    return new Response(null, { status: 204 });
  }
  const source: ByteSource | undefined = await r2Source(bucket, key);
  if (source === undefined) {
    return new Response("Not found", { status: 404 });
  }
  if (request.headers.has("x-replace")) {
    await bucket.put(key, "replaced");
  }
  return rangeResponse(request, source, { headers: HEADERS });
}

const worker: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname }: URL = new URL(request.url);
    if (pathname.startsWith("/r2/")) {
      return answerFromBucket(request, env.MEDIA, pathname.slice("/r2/".length));
    }
    const source: ByteSource | undefined = await fetchedSource(env.ASSETS, request.url);
    return source === undefined ? env.ASSETS.fetch(request) : rangeResponse(request, source, { headers: HEADERS });
  },
};

// The Workers runtime calls the default export.
export default worker;
