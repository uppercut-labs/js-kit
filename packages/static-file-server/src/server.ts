import { open, readFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { contentTypeFor } from './mime.js';
import { resolveStaticPath } from './path.js';
import { parseRange } from './range.js';

export interface ServedRequest {
  method: string;
  /** URL path of the request, or the raw target when it could not be parsed. */
  path: string;
  status: number;
  /**
   * `file`: the file named by the URL. `index`: a directory's index file. `clean-url`: `.html` or
   * `/index.html` added to the path. `fallback`: the SPA index for a client route. `none`: no file was sent.
   */
  served: 'file' | 'index' | 'clean-url' | 'fallback' | 'none';
}

export interface StaticOptions {
  /** Folder to serve. */
  root: string;
  /** Name of a directory's index file. Default `index.html`. */
  index?: string;
  /**
   * Answer unknown paths without a file extension with the index file (status 200), for client-side
   * routing. Paths whose last segment has an extension stay 404, so a missing asset is never hidden.
   * Pass `{ exclude: ['/api'] }` to keep path prefixes out of the fallback.
   */
  spaFallback?: boolean | { exclude?: string[] };
  /** Try `<path>.html` and `<path>/index.html` for extensionless paths. Default false. */
  cleanUrls?: boolean;
  /** Answer `Range` requests with 206 and 416. Default true. */
  ranges?: boolean;
  /** `Cache-Control` value, or a function of the URL path. Default `no-cache`. */
  cacheControl?: string | ((urlPath: string) => string);
  /** Extra response headers, or a function of the file path that returns them. */
  headers?: Record<string, string> | ((file: string) => Record<string, string>);
  /** Extra content types by extension, for example `{ '.glb': 'model/gltf-binary' }`. */
  mime?: Record<string, string>;
  /** File inside the root sent with 404 responses, for example `404.html`. */
  notFoundFile?: string;
  /** Answer 404 for any path with a segment that starts with a dot. Default false. */
  blockDotfiles?: boolean;
  /** URL prefix the site is mounted under, for example `/docs`. Paths outside it are 404. */
  basePath?: string;
  /** Accepted `Host` header names (without port). Others get 403. Default: any host. */
  allowedHosts?: string[];
  /**
   * Run before anything is served, after the `allowedHosts` check. Return `true` (or a promise of `true`)
   * when the hook has answered the request itself, for example a stub route or a test control. Any other
   * result lets the request continue to the folder. Handled requests are not passed to `onRequest`.
   * If the hook throws, the request gets a 500 unless the hook already sent headers.
   */
  before?: (request: IncomingMessage, response: ServerResponse) => boolean | Promise<boolean>;
  /**
   * Serve more folders under URL prefixes, for example `{ '/media': './catalog' }`. A request below a
   * prefix is looked up in that folder with the prefix removed, using the same path guard, ranges,
   * headers and caching. The longest matching prefix wins, and a mount shadows files of the same name in
   * `root`. The `spaFallback` never applies to a mounted folder, so a missing file is a 404.
   */
  mounts?: Record<string, string>;
  /** Called once per finished request. */
  onRequest?: (request: ServedRequest) => void;
}

export interface StartOptions extends StaticOptions {
  /** Port to listen on; 0 picks a free one. Default 0. */
  port?: number;
  /** Interface to bind. Default `127.0.0.1`. */
  host?: string;
}

export interface RunningServer {
  server: Server;
  host: string;
  port: number;
  /** `http://host:port`. */
  url: string;
  close(): Promise<void>;
}

export type StaticHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

type Found = { file: string; served: ServedRequest['served'] };
type Located = Found | 'redirect' | 'bad-request' | 'forbidden' | null;

/** Builds a `(req, res)` handler that serves `options.root`. Use it with `http.createServer` or inside another server. */
export function createStaticHandler(options: StaticOptions): StaticHandler {
  const root = path.resolve(options.root);
  const indexName = options.index ?? 'index.html';
  const rangesOn = options.ranges ?? true;
  const basePath = normalizeBase(options.basePath);
  const hosts = options.allowedHosts ? new Set(options.allowedHosts.map((host) => host.toLowerCase())) : null;
  const exclude = typeof options.spaFallback === 'object' ? (options.spaFallback.exclude ?? []) : [];
  const mounts = Object.entries(options.mounts ?? {})
    .map(([prefix, folder]) => ({ prefix: normalizeBase(prefix), root: path.resolve(folder) }))
    .filter((mount) => mount.prefix !== '')
    .sort((a, b) => b.prefix.length - a.prefix.length);

  async function locate(root: string, local: string, decoded: string, mounted: boolean): Promise<Located> {
    const first = await resolveStaticPath(root, local);
    if (!first.ok) {
      if (first.problem === 'bad-request') return 'bad-request';
      if (first.problem === 'forbidden') return 'forbidden';
    } else if (first.isDirectory) {
      if (!local.endsWith('/')) {
        // A static export has both `docs.html` and a `docs/` folder: the page wins over the redirect.
        if (options.cleanUrls) {
          const page = await resolveStaticPath(root, `${local}.html`);
          if (page.ok && !page.isDirectory) return { file: page.file, served: 'clean-url' };
        }
        return 'redirect';
      }
      const inner = await resolveStaticPath(root, `${local}${indexName}`);
      if (inner.ok && !inner.isDirectory) return { file: inner.file, served: 'index' };
    } else {
      return { file: first.file, served: 'file' };
    }

    const lastSegment = decoded.split('/').filter(Boolean).pop() ?? '';
    const extensionless = path.extname(lastSegment) === '';
    if (options.cleanUrls && extensionless && lastSegment !== '' && !decoded.endsWith('/')) {
      for (const candidate of [`${local}.html`, `${local}/${indexName}`]) {
        const hit = await resolveStaticPath(root, candidate);
        if (hit.ok && !hit.isDirectory) return { file: hit.file, served: 'clean-url' };
      }
    }
    const excluded = exclude.some((prefix) => decoded === prefix || decoded.startsWith(`${prefix.replace(/\/$/, '')}/`));
    if (options.spaFallback && extensionless && !excluded && !mounted) {
      const shell = await resolveStaticPath(root, `/${indexName}`);
      if (shell.ok && !shell.isDirectory) return { file: shell.file, served: 'fallback' };
    }
    return null;
  }

  return async (request, response) => {
    const method = request.method ?? 'GET';
    let logged = false;
    const finish = (status: number, urlPath: string, served: ServedRequest['served']) => {
      if (logged) return;
      logged = true;
      options.onRequest?.({ method, path: urlPath, status, served });
    };
    const reply = (status: number, urlPath: string, body: string, extra: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra });
      response.end(method === 'HEAD' ? undefined : body);
      finish(status, urlPath, 'none');
    };
    const notFound = async (urlPath: string) => {
      if (options.notFoundFile) {
        const page = await resolveStaticPath(root, `/${options.notFoundFile}`);
        if (page.ok && !page.isDirectory) {
          const body = await readFile(page.file);
          response.writeHead(404, { 'content-type': contentTypeFor(page.file, options.mime), 'content-length': body.length, 'cache-control': 'no-store' });
          response.end(method === 'HEAD' ? undefined : body);
          finish(404, urlPath, 'none');
          return;
        }
      }
      reply(404, urlPath, 'Not found\n');
    };
    const send = async (found: Found, urlPath: string) => {
      // Open the file once and take every fact about it (size, validators, body) from that one handle, so a
      // file that is replaced while this request runs cannot give a length from one version and bytes from another.
      let handle: FileHandle;
      try {
        handle = await open(found.file, 'r');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return await notFound(urlPath);
        throw error;
      }
      let streaming = false;
      try {
        const info = await handle.stat({ bigint: true });
        if (!info.isFile()) return await notFound(urlPath);
        const size = Number(info.size);
        const modifiedMs = Number(info.mtimeNs / 1_000_000n);
        const lastModified = new Date(modifiedMs).toUTCString();
        const etag = `"${info.size.toString(16)}-${info.mtimeNs.toString(16)}-${info.ino.toString(16)}"`;
        const cache = typeof options.cacheControl === 'function' ? options.cacheControl(urlPath) : (options.cacheControl ?? 'no-cache');
        const custom = typeof options.headers === 'function' ? options.headers(found.file) : (options.headers ?? {});
        const headers: Record<string, string | number> = {
          ...custom,
          'content-type': contentTypeFor(found.file, options.mime),
          'cache-control': cache,
          etag,
          'last-modified': lastModified,
        };
        if (rangesOn) headers['accept-ranges'] = 'bytes';

        const range =
          rangesOn && ifRangeMatches(request.headers['if-range'], etag, lastModified, modifiedMs) ? parseRange(request.headers.range, size) : null;
        if (range === 'unsatisfiable') {
          response.writeHead(416, { ...headers, 'content-range': `bytes */${size}`, 'content-length': 0 });
          response.end();
          finish(416, urlPath, 'none');
          return;
        }
        const status = range === null ? 200 : 206;
        headers['content-length'] = range === null ? size : range.end - range.start + 1;
        if (range !== null) headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`;
        response.writeHead(status, headers);
        finish(status, urlPath, found.served);
        if (method === 'HEAD' || size === 0) {
          response.end();
          return;
        }
        // A client that has gone already never takes the stream, and nothing else would close the handle.
        if (response.destroyed) return;
        // The stream owns the handle from here and closes it when it ends, fails or the client goes away.
        // It never reads past the size that was announced, even if the file grows in place.
        streaming = true;
        pipeline(handle.createReadStream({ start: range?.start ?? 0, end: range?.end ?? size - 1 }), response, () => undefined);
      } finally {
        if (!streaming) await handle.close().catch(() => undefined);
      }
    };

    try {
      if (hosts !== null) {
        const host = (request.headers.host ?? '').toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
        if (!hosts.has(host)) return reply(403, request.url ?? '/', 'Host not allowed\n');
      }
      if (options.before && (await options.before(request, response)) === true) return;
      if (method !== 'GET' && method !== 'HEAD') return reply(405, request.url ?? '/', 'Method not allowed\n', { allow: 'GET, HEAD' });

      let urlPath: string;
      let search: string;
      try {
        const parsed = new URL(request.url ?? '/', 'http://localhost');
        urlPath = parsed.pathname;
        search = parsed.search;
        decodeURIComponent(urlPath);
      } catch {
        return reply(400, request.url ?? '/', 'Bad request\n');
      }

      let local = urlPath;
      if (basePath !== '') {
        if (urlPath === basePath) {
          response.writeHead(301, { location: `${basePath}/${search}` });
          response.end();
          return finish(301, urlPath, 'none');
        }
        if (!urlPath.startsWith(`${basePath}/`)) return await notFound(urlPath);
        local = urlPath.slice(basePath.length);
      }

      const decoded = safeDecode(local);
      if (options.blockDotfiles && decoded.split('/').some((segment) => segment.startsWith('.'))) return await notFound(urlPath);

      let folder = root;
      let inFolder = local;
      let inFolderDecoded = decoded;
      let mounted = false;
      for (const mount of mounts) {
        if (local === mount.prefix) {
          response.writeHead(301, { location: `${urlPath}/${search}` });
          response.end();
          return finish(301, urlPath, 'none');
        }
        if (local.startsWith(`${mount.prefix}/`)) {
          folder = mount.root;
          inFolder = local.slice(mount.prefix.length);
          inFolderDecoded = safeDecode(inFolder);
          mounted = true;
          break;
        }
      }

      const outcome = await locate(folder, inFolder, inFolderDecoded, mounted);
      if (outcome === 'redirect') {
        response.writeHead(301, { location: `${urlPath}/${search}` });
        response.end();
        return finish(301, urlPath, 'none');
      }
      if (outcome === 'bad-request') return reply(400, urlPath, 'Bad request\n');
      if (outcome === 'forbidden') return reply(403, urlPath, 'Forbidden\n');
      if (outcome === null) return await notFound(urlPath);
      await send(outcome, urlPath);
    } catch {
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('Server error\n');
      } else response.destroy();
      finish(500, request.url ?? '/', 'none');
    }
  };
}

/** An `http.Server` that serves `options.root`. It is not listening yet. */
export function createStaticServer(options: StaticOptions): Server {
  const handler = createStaticHandler(options);
  return createServer((request, response) => {
    void handler(request, response);
  });
}

/** Starts serving `options.root` and resolves once the server is listening. */
export async function startStaticServer(options: StartOptions): Promise<RunningServer> {
  const host = options.host ?? '127.0.0.1';
  const server = createStaticServer(options);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const shown = host.includes(':') ? `[${host}]` : host;
  return {
    server,
    host,
    port,
    url: `http://${shown}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/**
 * Whether a `Range` request may be answered with a partial body, given its `If-Range` header (RFC 9110 section 13.1.5).
 * A missing header always matches. An entity tag must equal the current one under strong comparison. A date must
 * equal `Last-Modified` exactly, and only counts when the file was last changed at least a second ago, because a
 * second-resolution date cannot tell apart two writes inside the same second. Anything else means the client's copy
 * is stale or unknown, so the whole file is sent.
 */
function ifRangeMatches(header: string | string[] | undefined, etag: string, lastModified: string, modifiedMs: number): boolean {
  if (header === undefined) return true;
  if (Array.isArray(header)) return false;
  const value = header.trim();
  if (value.startsWith('"')) return value === etag;
  if (value.startsWith('W/')) return false;
  const sent = Date.parse(value);
  return Number.isFinite(sent) && value === lastModified && Date.now() - modifiedMs >= 1000;
}

function normalizeBase(base: string | undefined): string {
  const trimmed = (base ?? '').split('/').filter(Boolean).join('/');
  return trimmed === '' ? '' : `/${trimmed}`;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
