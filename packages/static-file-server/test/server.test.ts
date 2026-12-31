import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contentTypeFor, createStaticHandler, parseRange, resolveStaticPath, startStaticServer } from '../src/index.js';
import type { RunningServer, ServedRequest, StartOptions } from '../src/index.js';

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Sends the request target as written; fetch would normalise `..` away before it left the process. */
function raw(server: RunningServer, target: string, init: { method?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: server.host, port: server.port, path: target, method: init.method ?? 'GET', headers: init.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

let outer: string;
let site: string;
const running: RunningServer[] = [];
const log: ServedRequest[] = [];

async function start(extra: Partial<StartOptions> = {}) {
  const server = await startStaticServer({ root: site, ...extra });
  running.push(server);
  return server;
}

beforeAll(async () => {
  outer = await mkdtemp(path.join(tmpdir(), 'static-file-server-'));
  site = path.join(outer, 'site');
  await mkdir(path.join(site, 'docs'), { recursive: true });
  await mkdir(path.join(site, 'assets'), { recursive: true });
  await mkdir(path.join(site, '.hidden'), { recursive: true });
  await writeFile(path.join(outer, 'secret.txt'), 'top secret');
  await writeFile(path.join(site, 'index.html'), '<h1>home</h1>');
  await writeFile(path.join(site, '404.html'), '<h1>missing page</h1>');
  await writeFile(path.join(site, 'about.html'), '<h1>about</h1>');
  await writeFile(path.join(site, 'docs', 'index.html'), '<h1>docs</h1>');
  await writeFile(path.join(site, 'assets', 'app.js'), 'console.log(1)');
  await writeFile(path.join(site, 'assets', 'data.bin'), '0123456789');
  await writeFile(path.join(site, 'assets', 'model.glb'), 'glb');
  await writeFile(path.join(site, 'assets', 'empty.txt'), '');
  await writeFile(path.join(site, 'a..b.txt'), 'dots');
  await writeFile(path.join(site, 'café.txt'), 'coffee');
  await writeFile(path.join(site, '.hidden', 'x.txt'), 'hidden');
  try {
    await symlink(path.join(outer, 'secret.txt'), path.join(site, 'link.txt'));
  } catch {
    // Symlinks may be unavailable; the symlink test skips itself.
  }
});

afterAll(async () => {
  await Promise.all(running.map((server) => server.close()));
  await rm(outer, { recursive: true, force: true });
});

function lowestFreeDescriptor(file: string): number {
  const descriptor = openSync(file, 'r');
  closeSync(descriptor);
  return descriptor;
}

describe('parseRange', () => {
  it('returns null when there is no usable range', () => {
    expect(parseRange(undefined, 10)).toBeNull();
    expect(parseRange('items=0-1', 10)).toBeNull();
    expect(parseRange('bytes=-', 10)).toBeNull();
    expect(parseRange('bytes=0-1,4-5', 10)).toBeNull();
    expect(parseRange('garbage', 10)).toBeNull();
  });

  it('parses closed, open-ended and suffix ranges', () => {
    expect(parseRange('bytes=2-5', 10)).toEqual({ start: 2, end: 5 });
    expect(parseRange('bytes=4-', 10)).toEqual({ start: 4, end: 9 });
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange('bytes=-50', 10)).toEqual({ start: 0, end: 9 });
  });

  it('clamps an end past the last byte', () => {
    expect(parseRange('bytes=5-99', 10)).toEqual({ start: 5, end: 9 });
  });

  it('flags ranges outside the file', () => {
    expect(parseRange('bytes=10-12', 10)).toBe('unsatisfiable');
    expect(parseRange('bytes=6-2', 10)).toBe('unsatisfiable');
    expect(parseRange('bytes=-0', 10)).toBe('unsatisfiable');
    expect(parseRange('bytes=0-0', 0)).toBe('unsatisfiable');
  });
});

describe('contentTypeFor', () => {
  it('maps known extensions case-insensitively', () => {
    expect(contentTypeFor('a/b/page.HTML')).toBe('text/html; charset=utf-8');
    expect(contentTypeFor('x.woff2')).toBe('font/woff2');
  });

  it('falls back to octet-stream and honours extra entries', () => {
    expect(contentTypeFor('model.glb')).toBe('application/octet-stream');
    expect(contentTypeFor('model.glb', { '.glb': 'model/gltf-binary' })).toBe('model/gltf-binary');
    expect(contentTypeFor('x.js', { '.JS': 'application/x-custom' })).toBe('application/x-custom');
  });
});

describe('resolveStaticPath', () => {
  it('finds files and directories', async () => {
    const file = await resolveStaticPath(site, '/about.html');
    expect(file).toEqual({ ok: true, file: path.join(site, 'about.html'), isDirectory: false });
    const dir = await resolveStaticPath(site, '/docs');
    expect(dir).toMatchObject({ ok: true, isDirectory: true });
  });

  it('rejects traversal in every spelling', async () => {
    for (const target of ['/../secret.txt', '/%2e%2e/secret.txt', '/%2E%2E%2Fsecret.txt', '/docs/../../secret.txt']) {
      expect(await resolveStaticPath(site, target)).toEqual({ ok: false, problem: 'forbidden' });
    }
  });

  it('rejects backslashes, NUL bytes and broken escapes', async () => {
    for (const target of ['/..%5Csecret.txt', '/a%00b', '/%E0%A4%A']) {
      expect(await resolveStaticPath(site, target)).toEqual({ ok: false, problem: 'bad-request' });
    }
  });

  it('allows file names that only contain two dots', async () => {
    expect(await resolveStaticPath(site, '/a..b.txt')).toMatchObject({ ok: true });
  });

  it('reports missing entries', async () => {
    expect(await resolveStaticPath(site, '/nope.txt')).toEqual({ ok: false, problem: 'not-found' });
  });

  it('refuses a symlink that leaves the root', async (ctx) => {
    const result = await resolveStaticPath(site, '/link.txt');
    if (result.ok === false && result.problem === 'not-found') ctx.skip();
    expect(result).toEqual({ ok: false, problem: 'forbidden' });
  });
});

describe('serving files', () => {
  it('serves a file with type, length and cache headers', async () => {
    const server = await start();
    const res = await raw(server, '/assets/app.js');
    expect(res.status).toBe(200);
    expect(res.body).toBe('console.log(1)');
    expect(res.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(res.headers['content-length']).toBe('14');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['accept-ranges']).toBe('bytes');
  });

  it('serves index.html for the root and for directories with a trailing slash', async () => {
    const server = await start();
    expect((await raw(server, '/')).body).toBe('<h1>home</h1>');
    expect((await raw(server, '/docs/')).body).toBe('<h1>docs</h1>');
  });

  it('redirects a directory without a trailing slash', async () => {
    const server = await start();
    const res = await raw(server, '/docs');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/docs/');
  });

  it('decodes percent-encoded names and ignores the query string', async () => {
    const server = await start();
    expect((await raw(server, '/caf%C3%A9.txt?v=2')).body).toBe('coffee');
  });

  it('answers HEAD without a body', async () => {
    const server = await start();
    const res = await raw(server, '/assets/app.js', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.body).toBe('');
    expect(res.headers['content-length']).toBe('14');
  });

  it('serves an empty file', async () => {
    const server = await start();
    const res = await raw(server, '/assets/empty.txt');
    expect(res.status).toBe(200);
    expect(res.headers['content-length']).toBe('0');
  });

  it('refuses other methods with 405', async () => {
    const server = await start();
    const res = await raw(server, '/', { method: 'POST' });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET, HEAD');
  });
});

describe('traversal over HTTP', () => {
  it('never returns a file outside the root', async () => {
    const server = await start();
    for (const target of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/assets/../../secret.txt', '/..%5csecret.txt']) {
      const res = await raw(server, target);
      expect([400, 403, 404]).toContain(res.status);
      expect(res.body).not.toContain('top secret');
    }
  });

  it('refuses a symlink pointing outside the root', async (ctx) => {
    const server = await start();
    const res = await raw(server, '/link.txt');
    if (res.status === 404) ctx.skip();
    expect(res.status).toBe(403);
    expect(res.body).not.toContain('top secret');
  });

  it('returns 400 for a malformed escape', async () => {
    const server = await start();
    expect((await raw(server, '/%E0%A4%A')).status).toBe(400);
  });
});

describe('range requests', () => {
  it('returns 206 with a content-range', async () => {
    const server = await start();
    const res = await raw(server, '/assets/data.bin', { headers: { range: 'bytes=2-5' } });
    expect(res.status).toBe(206);
    expect(res.body).toBe('2345');
    expect(res.headers['content-range']).toBe('bytes 2-5/10');
    expect(res.headers['content-length']).toBe('4');
  });

  it('supports suffix ranges', async () => {
    const server = await start();
    const res = await raw(server, '/assets/data.bin', { headers: { range: 'bytes=-3' } });
    expect(res.status).toBe(206);
    expect(res.body).toBe('789');
  });

  it('returns 416 when the range is outside the file', async () => {
    const server = await start();
    const res = await raw(server, '/assets/data.bin', { headers: { range: 'bytes=50-60' } });
    expect(res.status).toBe(416);
    expect(res.headers['content-range']).toBe('bytes */10');
  });

  it('ignores Range when ranges are off', async () => {
    const server = await start({ ranges: false });
    const res = await raw(server, '/assets/data.bin', { headers: { range: 'bytes=2-5' } });
    expect(res.status).toBe(200);
    expect(res.body).toBe('0123456789');
    expect(res.headers['accept-ranges']).toBeUndefined();
  });
});

describe('not found and SPA fallback', () => {
  it('returns 404 text by default', async () => {
    const server = await start();
    const res = await raw(server, '/missing');
    expect(res.status).toBe(404);
    expect(res.body).toBe('Not found\n');
  });

  it('sends the not-found file with status 404', async () => {
    const server = await start({ notFoundFile: '404.html' });
    const res = await raw(server, '/missing');
    expect(res.status).toBe(404);
    expect(res.body).toBe('<h1>missing page</h1>');
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
  });

  it('falls back to index.html for extensionless paths only', async () => {
    const server = await start({ spaFallback: true });
    const route = await raw(server, '/settings/profile');
    expect(route.status).toBe(200);
    expect(route.body).toBe('<h1>home</h1>');
    expect((await raw(server, '/assets/missing.js')).status).toBe(404);
  });

  it('keeps excluded prefixes out of the fallback', async () => {
    const server = await start({ spaFallback: { exclude: ['/api'] } });
    expect((await raw(server, '/api/users')).status).toBe(404);
    expect((await raw(server, '/api')).status).toBe(404);
    expect((await raw(server, '/apiary')).status).toBe(200);
  });

  it('does not fall back when spaFallback is off', async () => {
    const server = await start();
    expect((await raw(server, '/settings')).status).toBe(404);
  });
});

describe('clean URLs', () => {
  it('tries .html and /index.html', async () => {
    const server = await start({ cleanUrls: true });
    expect((await raw(server, '/about')).body).toBe('<h1>about</h1>');
    expect((await raw(server, '/docs/')).body).toBe('<h1>docs</h1>');
    expect((await raw(server, '/nothing')).status).toBe(404);
  });
});

describe('options', () => {
  it('blocks dot segments when asked', async () => {
    const open = await start();
    expect((await raw(open, '/.hidden/x.txt')).body).toBe('hidden');
    const closed = await start({ blockDotfiles: true });
    expect((await raw(closed, '/.hidden/x.txt')).status).toBe(404);
  });

  it('serves under a base path', async () => {
    const server = await start({ basePath: 'docs/' });
    expect((await raw(server, '/docs/about.html')).body).toBe('<h1>about</h1>');
    expect((await raw(server, '/docs')).headers.location).toBe('/docs/');
    expect((await raw(server, '/about.html')).status).toBe(404);
  });

  it('checks the Host header against allowedHosts', async () => {
    const server = await start({ allowedHosts: ['example.test', '127.0.0.1'] });
    expect((await raw(server, '/', { headers: { host: 'example.test:1234' } })).status).toBe(200);
    expect((await raw(server, '/', { headers: { host: 'evil.test' } })).status).toBe(403);
  });

  it('applies cache control, headers and extra MIME types', async () => {
    const server = await start({
      cacheControl: (urlPath) => (urlPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-store'),
      headers: (file) => ({ 'x-file': path.basename(file), 'x-content-type-options': 'nosniff' }),
      mime: { '.glb': 'model/gltf-binary' },
    });
    const asset = await raw(server, '/assets/model.glb');
    expect(asset.headers['content-type']).toBe('model/gltf-binary');
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(asset.headers['x-file']).toBe('model.glb');
    expect(asset.headers['x-content-type-options']).toBe('nosniff');
    expect((await raw(server, '/')).headers['cache-control']).toBe('no-store');
  });

  it('accepts a plain header map', async () => {
    const server = await start({ headers: { 'x-robots-tag': 'noindex' } });
    expect((await raw(server, '/')).headers['x-robots-tag']).toBe('noindex');
  });

  it('reports each request to onRequest', async () => {
    log.length = 0;
    const server = await start({ spaFallback: true, onRequest: (entry) => log.push(entry) });
    await raw(server, '/about.html');
    await raw(server, '/docs/');
    await raw(server, '/route');
    await raw(server, '/missing.js');
    await raw(server, '/', { method: 'DELETE' });
    expect(log.map((entry) => [entry.method, entry.path, entry.status, entry.served])).toEqual([
      ['GET', '/about.html', 200, 'file'],
      ['GET', '/docs/', 200, 'index'],
      ['GET', '/route', 200, 'fallback'],
      ['GET', '/missing.js', 404, 'none'],
      ['DELETE', '/', 405, 'none'],
    ]);
  });

  it('picks a free port and reports the url', async () => {
    const server = await start();
    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
  });

  it('rejects when the port is taken', async () => {
    const first = await start();
    await expect(startStaticServer({ root: site, port: first.port })).rejects.toThrow();
  });
});

describe('clean URLs next to a folder of the same name', () => {
  it('serves the page instead of redirecting to the folder', async () => {
    const exported = path.join(outer, 'export');
    await mkdir(path.join(exported, 'guide'), { recursive: true });
    await writeFile(path.join(exported, 'guide.html'), '<h1>guide</h1>');
    await writeFile(path.join(exported, 'guide', 'data.txt'), 'payload');
    await writeFile(path.join(exported, 'other.html'), '<h1>other</h1>');
    await mkdir(path.join(exported, 'other'), { recursive: true });
    await writeFile(path.join(exported, 'other', 'index.html'), '<h1>other index</h1>');
    const server = await startStaticServer({ root: exported, cleanUrls: true });
    running.push(server);
    const page = await raw(server, '/guide');
    expect(page.status).toBe(200);
    expect(page.body).toBe('<h1>guide</h1>');
    expect((await raw(server, '/guide/data.txt')).body).toBe('payload');
    expect((await raw(server, '/guide/')).status).toBe(404);
    // The page wins over the folder's index, as static hosts do.
    expect((await raw(server, '/other')).body).toBe('<h1>other</h1>');
    expect((await raw(server, '/other/')).body).toBe('<h1>other index</h1>');
  });

  it('still redirects a folder when cleanUrls is off', async () => {
    const exported = path.join(outer, 'export');
    const server = await startStaticServer({ root: exported });
    running.push(server);
    const res = await raw(server, '/guide');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/guide/');
  });
});

describe('redirects', () => {
  it('keep the query string', async () => {
    const server = await start({ basePath: '/site' });
    const folder = await raw(server, '/site/docs?a=1&b=2');
    expect(folder.status).toBe(301);
    expect(folder.headers.location).toBe('/site/docs/?a=1&b=2');
    const base = await raw(server, '/site?x=y');
    expect(base.headers.location).toBe('/site/?x=y');
  });
});

describe('before hook', () => {
  it('answers a request itself and leaves the rest to the folder', async () => {
    const seen: string[] = [];
    const server = await start({
      before: (req, res) => {
        seen.push(`${req.method} ${req.url}`);
        if (req.url === '/api/contact') {
          res.writeHead(405, { 'content-type': 'text/plain' });
          res.end('disabled');
          return true;
        }
        return false;
      },
    });
    const stub = await raw(server, '/api/contact', { method: 'POST' });
    expect(stub.status).toBe(405);
    expect(stub.body).toBe('disabled');
    expect((await raw(server, '/about.html')).body).toBe('<h1>about</h1>');
    expect(seen).toEqual(['POST /api/contact', 'GET /about.html']);
  });

  it('may be async and may handle methods the folder would refuse', async () => {
    const server = await start({
      before: async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/__control/reset') return false;
        await new Promise((resolve) => setTimeout(resolve, 5));
        res.writeHead(204);
        res.end();
        return true;
      },
    });
    expect((await raw(server, '/__control/reset', { method: 'POST' })).status).toBe(204);
    expect((await raw(server, '/about.html', { method: 'POST' })).status).toBe(405);
  });

  it('runs after the host check and turns a throw into a 500', async () => {
    const calls: string[] = [];
    const logged: ServedRequest[] = [];
    const server = await start({
      allowedHosts: ['127.0.0.1'],
      onRequest: (entry) => logged.push(entry),
      before: (req) => {
        calls.push(req.url ?? '');
        if (req.url === '/boom') throw new Error('hook failed');
        return false;
      },
    });
    expect((await raw(server, '/about.html', { headers: { host: 'evil.example' } })).status).toBe(403);
    expect(calls).toEqual([]);
    const boom = await raw(server, '/boom');
    expect(boom.status).toBe(500);
    expect(boom.body).toBe('Server error\n');
    expect(logged.at(-1)?.status).toBe(500);
  });
});

describe('mounts', () => {
  let media: string;

  beforeAll(async () => {
    media = path.join(outer, 'media');
    await mkdir(path.join(media, 'sub'), { recursive: true });
    await writeFile(path.join(media, 'clip.bin'), '0123456789');
    await writeFile(path.join(media, 'sub', 'index.html'), '<h1>sub</h1>');
    await writeFile(path.join(media, 'clip.glb'), 'glb');
    await writeFile(path.join(site, 'media.txt'), 'not the mount');
    try {
      await symlink(path.join(outer, 'secret.txt'), path.join(media, 'leak.txt'));
    } catch {
      // The symlink check skips itself.
    }
  });

  it('serves another folder under a prefix, with the same options', async () => {
    const server = await start({ mounts: { '/media': media }, headers: { 'access-control-allow-origin': '*' }, mime: { '.glb': 'model/gltf-binary' } });
    const file = await raw(server, '/media/clip.bin');
    expect(file.status).toBe(200);
    expect(file.body).toBe('0123456789');
    expect(file.headers['access-control-allow-origin']).toBe('*');
    expect(file.headers['accept-ranges']).toBe('bytes');
    expect((await raw(server, '/media/clip.glb')).headers['content-type']).toBe('model/gltf-binary');
    const ranged = await raw(server, '/media/clip.bin', { headers: { range: 'bytes=-3' } });
    expect(ranged.status).toBe(206);
    expect(ranged.body).toBe('789');
    expect((await raw(server, '/media/sub/')).body).toBe('<h1>sub</h1>');
    expect((await raw(server, '/about.html')).body).toBe('<h1>about</h1>');
  });

  it('redirects the prefix and folders inside it', async () => {
    const server = await start({ mounts: { '/media': media } });
    const prefix = await raw(server, '/media?v=1');
    expect(prefix.status).toBe(301);
    expect(prefix.headers.location).toBe('/media/?v=1');
    const folder = await raw(server, '/media/sub');
    expect(folder.status).toBe(301);
    expect(folder.headers.location).toBe('/media/sub/');
  });

  it('keeps the path guard inside the mounted folder', async () => {
    const server = await start({ mounts: { '/media': media } });
    expect((await raw(server, '/media/..%2fsite%2fabout.html')).status).toBe(403);
    expect((await raw(server, '/media/%00')).status).toBe(400);
  });

  it('refuses a symlink that leaves the mounted folder', async (ctx) => {
    const server = await start({ mounts: { '/media': media } });
    const res = await raw(server, '/media/leak.txt');
    if (res.status === 404) return ctx.skip();
    expect(res.status).toBe(403);
  });

  it('never applies the SPA fallback to a mounted folder', async () => {
    const server = await start({ spaFallback: true, mounts: { '/media': media } });
    expect((await raw(server, '/media/missing')).status).toBe(404);
    expect((await raw(server, '/gallery')).body).toBe('<h1>home</h1>');
  });

  it('lets a mount shadow a file of the same name and prefers the longest prefix', async () => {
    const deeper = path.join(outer, 'deeper');
    await mkdir(deeper, { recursive: true });
    await writeFile(path.join(deeper, 'clip.bin'), 'deeper clip');
    const server = await start({ mounts: { '/media': media, '/media/raw': deeper } });
    expect((await raw(server, '/media/raw/clip.bin')).body).toBe('deeper clip');
    expect((await raw(server, '/media/clip.bin')).body).toBe('0123456789');
    expect((await raw(server, '/media.txt')).body).toBe('not the mount');
  });

  it('works under a base path', async () => {
    const server = await start({ basePath: '/docs', mounts: { '/media': media } });
    expect((await raw(server, '/docs/media/clip.bin')).body).toBe('0123456789');
    expect((await raw(server, '/media/clip.bin')).status).toBe(404);
  });
});

describe('If-Range', () => {
  it('sends a validator with the file', async () => {
    const server = await start();
    const res = await raw(server, '/assets/data.bin');
    expect(res.headers['etag']).toMatch(/^"[0-9a-z-]+"$/);
    expect(res.headers['last-modified']).toBeTruthy();
  });

  it('answers 206 when If-Range matches the ETag or the Last-Modified date', async () => {
    const aged = new Date(Date.now() - 60_000);
    await utimes(path.join(site, 'assets', 'data.bin'), aged, aged);
    const server = await start();
    const first = await raw(server, '/assets/data.bin');
    const byTag = await raw(server, '/assets/data.bin', { headers: { range: 'bytes=2-5', 'if-range': String(first.headers['etag']) } });
    expect(byTag.status).toBe(206);
    expect(byTag.body).toBe('2345');
    const byDate = await raw(server, '/assets/data.bin', { headers: { range: 'bytes=2-5', 'if-range': String(first.headers['last-modified']) } });
    expect(byDate.status).toBe(206);
    expect(byDate.body).toBe('2345');
  });

  it('answers 200 with the whole file when If-Range no longer matches', async () => {
    const server = await start();
    const stale = ['"stale-tag"', 'W/"stale-tag"', 'Thu, 01 Jan 1970 00:00:00 GMT', 'not a validator'];
    for (const validator of stale) {
      const res = await raw(server, '/assets/data.bin', { headers: { range: 'bytes=2-5', 'if-range': validator } });
      expect(res.status, validator).toBe(200);
      expect(res.body, validator).toBe('0123456789');
      expect(res.headers['content-length'], validator).toBe('10');
      expect(res.headers['content-range'], validator).toBeUndefined();
    }
  });

  it('does not trust a Last-Modified date that cannot tell two writes in one second apart', async () => {
    await writeFile(path.join(site, 'assets', 'fresh.bin'), '0123456789');
    const server = await start();
    const first = await raw(server, '/assets/fresh.bin');
    const byTag = await raw(server, '/assets/fresh.bin', { headers: { range: 'bytes=2-5', 'if-range': String(first.headers['etag']) } });
    expect(byTag.status).toBe(206);
    const byDate = await raw(server, '/assets/fresh.bin', { headers: { range: 'bytes=2-5', 'if-range': String(first.headers['last-modified']) } });
    expect(byDate.status).toBe(200);
    expect(byDate.body).toBe('0123456789');
  });

  it('answers 200 when If-Range names a weak copy of the current ETag', async () => {
    const server = await start();
    const first = await raw(server, '/assets/data.bin');
    const res = await raw(server, '/assets/data.bin', { headers: { range: 'bytes=2-5', 'if-range': `W/${String(first.headers['etag'])}` } });
    expect(res.status).toBe(200);
    expect(res.body).toBe('0123456789');
  });

  it('answers 200 rather than 416 when If-Range is stale and the range lies outside the file', async () => {
    const server = await start();
    const res = await raw(server, '/assets/data.bin', { headers: { range: 'bytes=500-600', 'if-range': '"stale-tag"' } });
    expect(res.status).toBe(200);
    expect(res.body).toBe('0123456789');
  });

  it('ignores If-Range when there is no Range header', async () => {
    const server = await start();
    const res = await raw(server, '/assets/data.bin', { headers: { 'if-range': '"stale-tag"' } });
    expect(res.status).toBe(200);
    expect(res.body).toBe('0123456789');
  });
});

describe('files replaced while they are served', () => {
  const isBusy = (error: unknown) => ['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '');

  async function waitUntil(done: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('the file stayed open after every client left');
  }

  interface Whole {
    status: number;
    length: string | undefined;
    body: Buffer;
    aborted: boolean;
  }

  function fetchWhole(server: RunningServer, target: string): Promise<Whole> {
    return new Promise((resolve, reject) => {
      const req = request({ host: server.host, port: server.port, path: target, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        let aborted = false;
        res.on('aborted', () => (aborted = true));
        res.on('error', () => (aborted = true));
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('close', () => resolve({ status: res.statusCode ?? 0, length: res.headers['content-length'], body: Buffer.concat(chunks), aborted: aborted || !res.complete }));
      });
      req.setTimeout(15_000, () => req.destroy(new Error('request timed out')));
      req.on('error', reject);
      req.end();
    });
  }

  it('sends one complete version of the file to every concurrent request during atomic swaps', async (ctx) => {
    const dir = path.join(outer, 'swap');
    await mkdir(dir, { recursive: true });
    const versions = [Buffer.alloc(1_500_000, 'a'), Buffer.alloc(400_000, 'b'), Buffer.alloc(2_200_000, 'c'), Buffer.alloc(100_000, 'd')];
    const target = path.join(dir, 'asset.bin');
    await writeFile(target, versions[0]!);
    const server = await startStaticServer({ root: dir });
    running.push(server);

    let swapping = true;
    let swaps = 0;
    const writer = (async () => {
      while (swapping) {
        const next = versions[swaps % versions.length]!;
        const temp = path.join(dir, `.asset.${swaps}.tmp`);
        await writeFile(temp, next);
        try {
          await rename(temp, target);
          swaps += 1;
        } catch (error) {
          // Windows refuses to replace a file that a reader holds open; try again.
          await rm(temp, { force: true });
          if (!isBusy(error)) throw error;
        }
      }
    })();

    const results: Whole[] = [];
    const failures: string[] = [];
    for (let round = 0; round < 12; round += 1) {
      const batch = await Promise.allSettled(Array.from({ length: 25 }, () => fetchWhole(server, '/asset.bin')));
      for (const outcome of batch) {
        if (outcome.status === 'fulfilled') results.push(outcome.value);
        else failures.push(String(outcome.reason));
      }
    }
    swapping = false;
    await writer;

    expect(failures).toEqual([]);
    if (swaps < 10) return ctx.skip();
    for (const res of results) {
      expect(res.status).toBe(200);
      expect(res.aborted).toBe(false);
      expect(res.body.length).toBe(Number(res.length));
      const match = versions.find((version) => version.length === res.body.length);
      expect(match, `unexpected length ${res.body.length}`).toBeDefined();
      expect(res.body.equals(match!)).toBe(true);
    }
  }, 60_000);

  it('serves the file it opened when the path is swapped before the body is read', async (ctx) => {
    const dir = path.join(outer, 'swap-once');
    await mkdir(dir, { recursive: true });
    const first = Buffer.alloc(3_000_000, 'x');
    const second = Buffer.alloc(10, 'y');
    const target = path.join(dir, 'big.bin');
    await writeFile(target, first);
    const server = await startStaticServer({ root: dir });
    running.push(server);

    let swapped = true;
    const res = await new Promise<Whole>((resolve, reject) => {
      const req = request({ host: server.host, port: server.port, path: '/big.bin', agent: false }, (incoming) => {
        // Headers are in: swap the file while the body is still being sent.
        incoming.pause();
        void (async () => {
          await writeFile(path.join(dir, 'next.tmp'), second);
          try {
            await rename(path.join(dir, 'next.tmp'), target);
          } catch (error) {
            if (!isBusy(error)) throw error;
            swapped = false;
          }
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
          incoming.on('close', () => resolve({ status: incoming.statusCode ?? 0, length: incoming.headers['content-length'], body: Buffer.concat(chunks), aborted: !incoming.complete }));
          incoming.resume();
        })().catch(reject);
      });
      req.setTimeout(15_000, () => req.destroy(new Error('request timed out')));
      req.on('error', reject);
      req.end();
    });
    expect(res.aborted).toBe(false);
    expect(res.body.length).toBe(Number(res.length));
    expect(res.body.equals(first)).toBe(true);
    if (!swapped) ctx.skip();
  }, 30_000);

  it('releases the file when the client goes away mid-body', async () => {
    const dir = path.join(outer, 'abandon');
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, 'big.bin');
    await writeFile(target, Buffer.alloc(8_000_000, 'z'));
    const server = await startStaticServer({ root: dir });
    running.push(server);
    for (let i = 0; i < 20; i += 1) {
      await new Promise<void>((resolve) => {
        const req = request({ host: server.host, port: server.port, path: '/big.bin', agent: false }, (res) => {
          res.once('data', () => req.destroy());
        });
        req.on('error', () => undefined);
        req.on('close', () => resolve());
        req.end();
      });
    }
    // A file that is still held open cannot be deleted on Windows, and leaks a descriptor elsewhere.
    await waitUntil(async () => {
      try {
        await rm(target);
        return true;
      } catch (error) {
        if (isBusy(error)) return false;
        throw error;
      }
    });
  }, 30_000);

  it('releases the file when the client goes away before the reply', async () => {
    const dir = path.join(outer, 'gone-early');
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, 'big.bin');
    await writeFile(target, Buffer.alloc(1_000_000, 'z'));
    let opened = 0;
    let closed = 0;
    const handler = createStaticHandler({ root: dir });
    const server = createServer((req, res) => {
      opened += 1;
      // Gone by the time the handler has found and opened the file.
      res.destroy();
      void handler(req, res).then(() => {
        closed += 1;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const before = lowestFreeDescriptor(target);
    for (let i = 0; i < 20; i += 1) {
      await new Promise<void>((resolve) => {
        const req = request({ host: '127.0.0.1', port, path: '/big.bin', agent: false });
        req.on('error', () => undefined);
        req.on('close', () => resolve());
        req.end();
      });
    }
    await waitUntil(async () => closed === opened);
    expect(opened).toBe(20);
    // A new file gets the lowest free number, so 20 files left open push it up.
    expect(lowestFreeDescriptor(target)).toBeLessThan(before + 10);
    await new Promise((resolve) => server.close(resolve));
  }, 30_000);
});
