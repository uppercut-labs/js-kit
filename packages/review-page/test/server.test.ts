import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPage, readAnswers, startReviewServer, validateSubmission } from '../src/index.js';
import type { RunningServer } from '@uppercut-labs/static-file-server';
import { sampleManifest } from './fixtures.js';

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function send(server: RunningServer, target: string, init: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: server.host, port: server.port, path: target, method: init.method ?? 'GET', headers: init.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

const post = (server: RunningServer, route: string, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  send(server, `/sample-page/api/${route}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

const dirs: string[] = [];
let dir: string;
let server: RunningServer;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'review-page-'));
  dirs.push(dir);
  await mkdir(path.join(dir, 'media'));
  await writeFile(path.join(dir, 'media', 'clip.mp4'), '0123456789abcdef');
  await writeFile(path.join(dir, 'media', 'question-cut.mp4'), 'question video bytes');
  await buildPage({ manifest: sampleManifest(), out: dir });
  server = await startReviewServer({ dir, basePath: '/sample-page' });
});

afterEach(async () => {
  await server.close();
});

afterAll(async () => {
  for (const folder of dirs) await rm(folder, { recursive: true, force: true });
});

describe('static serving', () => {
  it('serves the page under the base path and redirects the bare base', async () => {
    const page = await send(server, '/sample-page/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('<h1>Sample review</h1>');
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect((await send(server, '/sample-page')).status).toBe(301);
    expect((await send(server, '/other/')).status).toBe(404);
  });

  it('answers range requests for media under the base path', async () => {
    const part = await send(server, '/sample-page/media/clip.mp4', { headers: { range: 'bytes=2-5' } });
    expect(part.status).toBe(206);
    expect(part.body).toBe('2345');
    expect(part.headers['content-range']).toBe('bytes 2-5/16');
    expect(part.headers['content-type']).toBe('video/mp4');
  });

  it('serves a question video with range requests so it seeks', async () => {
    const page = await send(server, '/sample-page/');
    expect(page.body).toContain('src="media/question-cut.mp4"');
    const part = await send(server, '/sample-page/media/question-cut.mp4', { headers: { range: 'bytes=9-13' } });
    expect(part.status).toBe(206);
    expect(part.body).toBe('video');
    expect(part.headers['content-range']).toBe('bytes 9-13/20');
    expect(part.headers['content-type']).toBe('video/mp4');
    expect(part.headers['accept-ranges']).toBe('bytes');
  });

  it('accepts only GET and HEAD outside the API', async () => {
    const reply = await send(server, '/sample-page/', { method: 'POST' });
    expect(reply.status).toBe(405);
  });

  it('keeps the answers files and dot files off the static route', async () => {
    await post(server, 'answers', { verdicts: { c1: 'approved' } });
    expect((await send(server, '/sample-page/answers.json')).status).toBe(404);
    expect((await send(server, '/sample-page/ANSWERS.JSONL')).status).toBe(404);
    expect((await send(server, '/sample-page/answers%2Ejson')).status).toBe(404);
  });

  it('limits Host names when allowedHosts is set, keeping loopback', async () => {
    const limited = await startReviewServer({ dir, basePath: '/sample-page', allowedHosts: ['review.example.test'] });
    try {
      expect((await send(limited, '/sample-page/', { headers: { host: 'evil.example' } })).status).toBe(403);
      expect((await send(limited, '/sample-page/', { headers: { host: 'review.example.test' } })).status).toBe(200);
      expect((await send(limited, '/sample-page/api/review', { headers: { host: `127.0.0.1:${limited.port}` } })).status).toBe(200);
    } finally {
      await limited.close();
    }
  });
});

describe('GET api/review', () => {
  it('returns the manifest and no answers before the first send', async () => {
    const reply = await send(server, '/sample-page/api/review');
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(reply.body)).toEqual({ manifest: sampleManifest(), answers: null });
  });

  it('refuses other methods', async () => {
    const reply = await post(server, 'review', {});
    expect(reply.status).toBe(405);
    expect(reply.headers.allow).toBe('GET, HEAD');
  });
});

describe('POST api/answers', () => {
  const good = { verdicts: { c1: 'approved', c2: 'changes' }, notes: { c2: 'Shorter intro' }, answers: { post: ['c1', 'c2'], when: 'tue', notes: 'Fine' } };

  it('saves the latest answers and appends to the log', async () => {
    const first = await post(server, 'answers', good);
    expect(first.status).toBe(200);
    const saved = JSON.parse(first.body).answers;
    expect(saved).toMatchObject({ page: 'sample-page', archived: false, ...good });
    expect(Date.parse(saved.sentAt)).not.toBeNaN();

    await post(server, 'answers', { verdicts: { c1: 'changes' }, notes: { c1: 'Fix the end' } });
    const latest = JSON.parse(await readFile(path.join(dir, 'answers.json'), 'utf8'));
    expect(latest.verdicts).toEqual({ c1: 'changes' });
    expect(latest.notes).toEqual({ c1: 'Fix the end' });
    expect(await readAnswers(dir)).toEqual(latest);

    const log = (await readFile(path.join(dir, 'answers.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ type: 'answers', ...good });
    expect(log[1]).toMatchObject({ type: 'answers', verdicts: { c1: 'changes' } });

    const review = JSON.parse((await send(server, '/sample-page/api/review')).body);
    expect(review.answers.verdicts).toEqual({ c1: 'changes' });
  });

  it('refuses a body that is not JSON', async () => {
    const reply = await post(server, 'answers', '{"verdicts":');
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body).error).toBe('The body is not valid JSON.');
  });

  it('refuses a body that is not sent as application/json', async () => {
    const reply = await post(server, 'answers', good, { 'content-type': 'text/plain' });
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body).error).toBe('Send the body as application/json.');
  });

  it('refuses a body over 64 KB, with or without Content-Length', async () => {
    const big = JSON.stringify({ notes: { c1: 'x'.repeat(70 * 1024) } });
    const withLength = await post(server, 'answers', big, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(big)) });
    expect(withLength.status).toBe(400);
    expect(JSON.parse(withLength.body).error).toBe('The body is larger than 64 KB.');
    const chunked = await post(server, 'answers', big, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
    expect(chunked.status).toBe(400);
    expect(JSON.parse(chunked.body).error).toBe('The body is larger than 64 KB.');
  });

  it('refuses unknown item and question ids', async () => {
    const item = await post(server, 'answers', { verdicts: { nope: 'approved' } });
    expect(item.status).toBe(400);
    expect(JSON.parse(item.body).error).toBe('Unknown item "nope" in verdicts.');
    const question = await post(server, 'answers', { answers: { nope: 'x' } });
    expect(question.status).toBe(400);
    expect(JSON.parse(question.body).error).toBe('Unknown question "nope" in answers.');
  });

  it('refuses wrong types and values', async () => {
    const cases: [unknown, string][] = [
      [[], 'The body must be a JSON object.'],
      [{ verdicts: { c1: 'yes' } }, 'The verdict for "c1" must be "approved" or "changes".'],
      [{ notes: { c1: 5 } }, 'The note for "c1" must be text.'],
      [{ answers: { post: 'c1' } }, 'The answer to "post" must be a list of option values.'],
      [{ answers: { post: ['c1', 'c1'] } }, 'The answer to "post" lists an option twice.'],
      [{ answers: { post: ['c9'] } }, '"c9" is not an option of "post".'],
      [{ answers: { when: ['mon'] } }, 'The answer to "when" must be one option value.'],
      [{ answers: { when: 'sun' } }, '"sun" is not an option of "when".'],
      [{ answers: { notes: 1 } }, 'The answer to "notes" must be text.'],
      [{ verdicts: [] }, '"verdicts" must be an object.'],
      [{ extra: true }, 'Unknown field "extra". Send verdicts, notes, answers, other and comments.'],
    ];
    for (const [body, message] of cases) {
      const reply = await post(server, 'answers', body);
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect(JSON.parse(reply.body).error).toBe(message);
    }
    expect(await readAnswers(dir)).toBeNull();
  });

  it('refuses other methods', async () => {
    const reply = await send(server, '/sample-page/api/answers');
    expect(reply.status).toBe(405);
    expect(reply.headers.allow).toBe('POST');
  });
});

describe('POST api/archive', () => {
  it('archives the page, keeps the last answers and refuses new ones with 409', async () => {
    await post(server, 'answers', { verdicts: { c1: 'approved' } });
    const archived = await post(server, 'archive', {});
    expect(archived.status).toBe(200);
    const state = JSON.parse(archived.body).answers;
    expect(state).toMatchObject({ archived: true, verdicts: { c1: 'approved' } });
    expect(Date.parse(state.archivedAt)).not.toBeNaN();

    const refused = await post(server, 'answers', { verdicts: { c1: 'changes' } });
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.body).error).toBe('This page is archived and no longer takes answers.');

    const file = JSON.parse(await readFile(path.join(dir, 'answers.json'), 'utf8'));
    expect(file).toMatchObject({ archived: true, archivedAt: state.archivedAt, verdicts: { c1: 'approved' } });
    const again = await post(server, 'archive', '');
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body).answers.archivedAt).toBe(state.archivedAt);
    const log = (await readFile(path.join(dir, 'answers.jsonl'), 'utf8')).trim().split('\n');
    expect(log.map((line) => JSON.parse(line).type)).toEqual(['answers', 'archive']);
    expect(JSON.parse((await send(server, '/sample-page/api/review')).body).answers.archived).toBe(true);
  });

  it('archives a page with no answers yet', async () => {
    const reply = await post(server, 'archive', '');
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body).answers).toMatchObject({ archived: true, sentAt: null });
  });

  it('refuses a body with fields, and a simple cross-site form post', async () => {
    expect((await post(server, 'archive', { now: true })).status).toBe(400);
    expect((await post(server, 'archive', '', { 'content-type': 'application/x-www-form-urlencoded' })).status).toBe(400);
    expect(await readAnswers(dir)).toBeNull();
  });
});

describe('validateSubmission', () => {
  it('returns a clean submission with only known parts', () => {
    expect(validateSubmission(sampleManifest(), {})).toEqual({ ok: true, submission: { verdicts: {}, notes: {}, answers: {}, other: {}, comments: {} } });
  });
});

describe('buildPage', () => {
  it('writes the page and manifest, fills file sizes and warns about missing media', async () => {
    const out = await mkdtemp(path.join(tmpdir(), 'review-build-'));
    dirs.push(out);
    await mkdir(path.join(out, 'media'));
    await writeFile(path.join(out, 'media', 'project.zip'), Buffer.alloc(2048));
    const result = await buildPage({ manifest: sampleManifest(), out });
    expect(result.file).toBe(path.join(out, 'index.html'));
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining('media/clip.mp4')]));
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('media/question-cut.mp4'),
        expect.stringContaining('media/question-cut.jpg'),
        expect.stringContaining('media/calendar.png'),
      ]),
    );
    expect(result.warnings.some((warning) => warning.includes('project.zip'))).toBe(false);
    expect(await readFile(result.file, 'utf8')).toContain('Download project.zip</a> <span class="size">2 KB</span>');
    expect(JSON.parse(await readFile(path.join(out, 'review.json'), 'utf8'))).toEqual(sampleManifest());
  });
});
