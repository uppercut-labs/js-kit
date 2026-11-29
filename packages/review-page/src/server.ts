import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { BodyError, readBodyText } from '@uppercut-labs/read-body-with-size-limit';
import { securityHeaders } from '@uppercut-labs/security-headers';
import { startStaticServer } from '@uppercut-labs/static-file-server';
import type { RunningServer, ServedRequest } from '@uppercut-labs/static-file-server';
import { AnswersStore, validateSubmission } from './answers.js';
import type { Manifest } from './manifest.js';
import { parseManifest } from './manifest.js';

/** Largest request body the API accepts. */
export const MAX_BODY_BYTES = 64 * 1024;
export const MANIFEST_FILE = 'review.json';
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];

export interface ReviewApiOptions {
  /** The page folder: `index.html`, `review.json`, the media, and where the answers are written. */
  dir: string;
  /** URL prefix the page is served under, for example `/starter-shorts`. Default: the root. */
  basePath?: string;
  /** Manifest file. Default `<dir>/review.json`. It is read again on every request, so a rebuilt page needs no restart. */
  manifestFile?: string;
}

export interface ReviewServerOptions extends ReviewApiOptions {
  /** Port to listen on; 0 picks a free one. Default 0. */
  port?: number;
  /** Interface to bind. Default `127.0.0.1`. */
  host?: string;
  /**
   * Accepted `Host` header names, such as the name a reverse proxy publishes the page under. Loopback names
   * are added, so checks on the machine itself keep working. Default: any host.
   */
  allowedHosts?: string[];
  /** Called once per finished static request. */
  onRequest?: (request: ServedRequest) => void;
}

const BODY_MESSAGES: Record<BodyError['code'], string> = {
  body_too_large: `The body is larger than ${MAX_BODY_BYTES / 1024} KB.`,
  invalid_content_length: 'The Content-Length header is not valid.',
  missing_body: 'The body is empty.',
  unsupported_media_type: 'Send the body as application/json.',
  unsupported_content_encoding: 'Compressed bodies are not accepted.',
  invalid_utf8: 'The body is not valid UTF-8.',
  invalid_json: 'The body is not valid JSON.',
};

const API_HEADERS = { ...securityHeaders(), 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' };

function normalizeBase(base: string | undefined): string {
  const trimmed = (base ?? '').split('/').filter(Boolean).join('/');
  return trimmed === '' ? '' : `/${trimmed}`;
}

/**
 * The request body as a web stream that only stops reading when cancelled, so the response can still be sent
 * after a body is refused part way through.
 */
function bodyStream(request: IncomingMessage): ReadableStream<Uint8Array> {
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      request.on('data', (chunk: Buffer) => {
        if (cancelled) return;
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if ((controller.desiredSize ?? 0) <= 0) request.pause();
      });
      request.on('end', () => {
        if (!cancelled) controller.close();
      });
      request.on('error', (error) => {
        if (!cancelled) controller.error(error);
      });
    },
    pull() {
      request.resume();
    },
    cancel() {
      cancelled = true;
      request.resume();
    },
  });
}

function asFetchRequest(request: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return new Request('http://review.invalid/', { method: 'POST', headers, body: bodyStream(request), duplex: 'half' } as RequestInit & { duplex: 'half' });
}

/** Reads a JSON body of at most 64 KB. An empty body is `undefined` when `allowEmpty` is set. */
async function readJson(request: IncomingMessage, allowEmpty: boolean): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> {
  try {
    const text = await readBodyText(asFetchRequest(request), {
      maxBytes: MAX_BODY_BYTES,
      requireContentType: 'application/json',
      requireIdentityEncoding: true,
      allowMissing: true,
    });
    if (text.trim() === '') return allowEmpty ? { ok: true, value: undefined } : { ok: false, message: BODY_MESSAGES.missing_body };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false, message: BODY_MESSAGES.invalid_json };
    }
  } catch (error) {
    if (error instanceof BodyError) return { ok: false, message: BODY_MESSAGES[error.code] };
    throw error;
  }
}

function json(response: ServerResponse, method: string, status: number, body: unknown, extra: Record<string, string> = {}): true {
  const text = `${JSON.stringify(body)}\n`;
  response.writeHead(status, { ...API_HEADERS, 'content-length': String(Buffer.byteLength(text)), ...extra });
  response.end(method === 'HEAD' ? undefined : text);
  return true;
}

/**
 * The page's API as a `before` hook for `@uppercut-labs/static-file-server`: `GET <base>/api/review`,
 * `POST <base>/api/answers` and `POST <base>/api/archive`. It answers `true` for every request under
 * `<base>/api/` and `false` for everything else, which the static server then serves from the folder.
 */
export function createReviewApi(options: ReviewApiOptions): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  const dir = path.resolve(options.dir);
  const base = normalizeBase(options.basePath);
  const manifestFile = path.resolve(options.manifestFile ?? path.join(dir, MANIFEST_FILE));
  const store = new AnswersStore(dir);
  const prefix = `${base}/api/`;

  const loadManifest = async (): Promise<Manifest> => parseManifest(JSON.parse(await readFile(manifestFile, 'utf8')));

  return async (request, response) => {
    const method = request.method ?? 'GET';
    let pathname: string;
    try {
      pathname = new URL(request.url ?? '/', 'http://review.invalid').pathname;
    } catch {
      return false;
    }
    if (!pathname.startsWith(prefix)) return false;
    const route = pathname.slice(prefix.length);
    const only = (allowed: string) => json(response, method, 405, { error: `Use ${allowed} for this address.` }, { allow: allowed });

    let manifest: Manifest;
    try {
      manifest = await loadManifest();
    } catch (error) {
      return json(response, method, 500, { error: `The page's manifest could not be read: ${(error as Error).message}` });
    }

    if (route === 'review') {
      if (method !== 'GET' && method !== 'HEAD') return only('GET, HEAD');
      return json(response, method, 200, { manifest, answers: await store.read() });
    }

    if (route === 'answers') {
      if (method !== 'POST') return only('POST');
      const current = await store.read();
      if (current?.archived) return json(response, method, 409, { error: 'This page is archived and no longer takes answers.', answers: current }, { connection: 'close' });
      const body = await readJson(request, false);
      if (!body.ok) return json(response, method, 400, { error: body.message }, { connection: 'close' });
      const checked = validateSubmission(manifest, body.value);
      if (!checked.ok) return json(response, method, 400, { error: checked.problems.join(' '), problems: checked.problems });
      const saved = await store.submit(manifest.id, checked.submission);
      if (saved === 'archived') return json(response, method, 409, { error: 'This page is archived and no longer takes answers.', answers: await store.read() });
      return json(response, method, 200, { answers: saved });
    }

    if (route === 'archive') {
      if (method !== 'POST') return only('POST');
      const body = await readJson(request, true);
      if (!body.ok) return json(response, method, 400, { error: body.message }, { connection: 'close' });
      const value = body.value;
      if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0)) {
        return json(response, method, 400, { error: 'The archive request takes an empty body or {}.' });
      }
      return json(response, method, 200, { answers: await store.archive(manifest.id) });
    }

    return json(response, method, 404, { error: 'Unknown API address. Use api/review, api/answers or api/archive.' });
  };
}

/**
 * Serves a built page folder on loopback: the page and its media with range requests, under `basePath`,
 * plus the API from `createReviewApi`. Dot files are hidden. Resolves once the server is listening.
 */
export async function startReviewServer(options: ReviewServerOptions): Promise<RunningServer> {
  const dir = path.resolve(options.dir);
  const allowedHosts = options.allowedHosts && options.allowedHosts.length > 0 ? [...new Set([...options.allowedHosts, ...LOOPBACK])] : undefined;
  const pageHeaders = securityHeaders();
  // The answers files sit in the page folder; reading them goes through the API, not the static route.
  const api = createReviewApi({ ...options, dir });
  const base = normalizeBase(options.basePath);
  const hidden = new Set([`${base}/answers.json`, `${base}/answers.jsonl`].map((name) => name.toLowerCase()));
  return startStaticServer({
    root: dir,
    basePath: base,
    host: options.host ?? '127.0.0.1',
    port: options.port ?? 0,
    allowedHosts,
    blockDotfiles: true,
    headers: pageHeaders,
    onRequest: options.onRequest,
    before: async (request, response) => {
      if (await api(request, response)) return true;
      let pathname = '';
      try {
        pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://review.invalid').pathname).toLowerCase();
      } catch {
        return false;
      }
      if (hidden.has(pathname)) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        response.end('Not found\n');
        return true;
      }
      return false;
    },
  });
}

