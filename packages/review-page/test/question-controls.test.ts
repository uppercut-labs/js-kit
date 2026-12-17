import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunningServer } from '@uppercut-labs/static-file-server';
import type { Manifest } from '../src/index.js';
import { OTHER_LABEL, buildPage, hasComment, hasOtherChoice, readAnswers, renderPage, startReviewServer, validateManifest, validateSubmission } from '../src/index.js';

function numbered(): Manifest {
  return {
    id: 'numbered',
    title: 'Numbered',
    questions: [
      {
        id: 'day',
        number: 6,
        prompt: 'Which day should I publish it?',
        type: 'choice',
        options: [{ value: 'mon', label: 'Monday' }, { value: 'tue', label: 'Tuesday' }],
      },
      { id: 'cuts', number: 7, prompt: 'Which cuts?', type: 'multi', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      { id: 'free', prompt: 'Anything else?', type: 'text' },
      { id: 'strict', prompt: 'Pick one', type: 'choice', options: [{ value: 'x', label: 'X' }], allowOther: false, allowComment: false },
    ],
    items: [
      { id: 'cut', kind: 'link', title: 'The cut', href: 'https://example.com/cut' },
      { id: 'fyi', kind: 'link', title: 'Background', href: 'https://example.com/fyi', verdict: false },
    ],
  };
}

function problemsOf(value: unknown): string[] {
  const result = validateManifest(value);
  return result.ok ? [] : result.problems;
}

describe('question numbers', () => {
  it('shows the number the manifest sets, with the prompt, and never invents one', () => {
    const html = renderPage(numbered());
    expect(html).toContain('<legend><span class="qnum">Question 6</span><span class="visually-hidden">: </span>Which day should I publish it?</legend>');
    expect(html).toContain('<span class="qnum">Question 7</span>');
    expect(html).toContain('<legend>Pick one</legend>');
    expect(html).toContain('<label class="prompt" for="q2">Anything else?</label>');
    expect(html.match(/class="qnum"/g)).toHaveLength(2);
  });

  it('numbers a text question too', () => {
    const html = renderPage({ id: 'p', title: 'T', questions: [{ id: 'q', number: 12, prompt: 'Notes?', type: 'text' }] });
    expect(html).toContain('<label class="prompt" for="q0"><span class="qnum">Question 12</span><span class="visually-hidden">: </span>Notes?</label>');
  });

  it('accepts only whole numbers from 1, once each', () => {
    const question = (number: unknown, id = 'q') => ({ id, number, prompt: 'P', type: 'text' });
    for (const bad of [0, -1, 1.5, '6', null]) {
      expect(problemsOf({ id: 'p', title: 'T', questions: [question(bad)] }), String(bad)).toEqual(['questions[0].number: must be a whole number from 1']);
    }
    expect(problemsOf({ id: 'p', title: 'T', questions: [question(6, 'a'), question(6, 'b')] })).toEqual(['questions[1].number: duplicate number 6']);
    expect(problemsOf({ id: 'p', title: 'T', questions: [question(6, 'a'), question(7, 'b'), { id: 'c', prompt: 'P', type: 'text' }] })).toEqual([]);
  });
});

describe('opt-out and comment on questions', () => {
  it('adds a Something else choice with a hidden text box and a comment box to choice and multi questions', () => {
    const html = renderPage(numbered());
    expect(html).toContain(`<span>${OTHER_LABEL}</span>`);
    expect(html).toMatch(/type="radio" name="q0" id="q0-2" value="other"/);
    expect(html).toMatch(/type="checkbox" name="q1" id="q1-2" value="other"/);
    expect(html).toContain('<div class="other-box" hidden><label for="q0-other">Your own answer</label><textarea id="q0-other" name="q0-other" rows="2" data-other></textarea></div>');
    expect(html).toContain('<textarea id="q0-comment" name="q0-comment" rows="2" data-comment></textarea>');
    expect(html).toContain("If it differs from what you picked, I'll go with your comment.");
  });

  it('leaves them off when the author turns them off, and gives text questions no comment box', () => {
    const html = renderPage(numbered());
    const strict = html.slice(html.indexOf('data-question="strict"'), html.indexOf('</fieldset>', html.indexOf('data-question="strict"')));
    expect(strict).not.toContain('value="other"');
    expect(strict).not.toContain('data-comment');
    expect(html).not.toContain('id="q2-comment"');
    const opted = renderPage({ id: 'p', title: 'T', questions: [{ id: 'q', prompt: 'Q', type: 'text', allowComment: true }] });
    expect(opted).toContain('id="q0-comment"');
    expect(opted).not.toContain('If it differs');
  });

  it('uses an author-defined option with the value other as the opt-out', () => {
    const html = renderPage({
      id: 'p',
      title: 'T',
      questions: [{ id: 'q', prompt: 'Q', type: 'choice', options: [{ value: 'a', label: 'A' }, { value: 'other', label: 'None of these' }], allowComment: false }],
    });
    expect(html).toContain('<span>None of these</span>');
    expect(html).not.toContain(OTHER_LABEL);
    expect(html.match(/value="other"/g)).toHaveLength(1);
    expect(html).toContain('data-other');
  });

  it('validates allowOther and allowComment', () => {
    expect(problemsOf({ id: 'p', title: 'T', questions: [{ id: 'q', prompt: 'Q', type: 'text', allowOther: false }] })).toEqual([
      'questions[0].allowOther: only choice and multi questions take allowOther',
    ]);
    expect(problemsOf({ id: 'p', title: 'T', questions: [{ id: 'q', prompt: 'Q', type: 'text', allowComment: 'yes' }] })).toEqual([
      'questions[0].allowComment: must be true or false',
    ]);
  });

  it('knows which questions have them', () => {
    const [day, , free, strict] = numbered().questions!;
    expect([hasOtherChoice(day!), hasComment(day!)]).toEqual([true, true]);
    expect([hasOtherChoice(free!), hasComment(free!)]).toEqual([false, false]);
    expect([hasOtherChoice(strict!), hasComment(strict!)]).toEqual([false, false]);
  });
});

describe('items without a verdict', () => {
  it('keeps Approve and Needs changes by default and drops them for verdict false, keeping the comment box', () => {
    const html = renderPage(numbered());
    const cut = html.slice(html.indexOf('data-item="cut"'), html.indexOf('</article>', html.indexOf('data-item="cut"')));
    const fyi = html.slice(html.indexOf('data-item="fyi"'), html.indexOf('</article>', html.indexOf('data-item="fyi"')));
    expect(cut).toContain('value="approved"');
    expect(cut).toContain('data-clear-verdict');
    expect(cut).toContain('What would you like me to change?');
    expect(fyi).not.toContain('type="radio"');
    expect(fyi).not.toContain('data-clear-verdict');
    expect(fyi).toContain('Anything you want me to know about this?');
    expect(fyi).toContain('<textarea id="note-1" name="note-1" rows="3"></textarea>');
  });

  it('checks the field is true or false', () => {
    expect(problemsOf({ id: 'p', title: 'T', items: [{ id: 'i', kind: 'link', title: 'I', href: 'https://example.com', verdict: 'optional' }] })).toEqual([
      'items[0].verdict: must be true or false',
    ]);
  });
});

describe('validateSubmission', () => {
  const ok = (body: unknown) => {
    const result = validateSubmission(numbered(), body);
    if (!result.ok) throw new Error(result.problems.join('\n'));
    return result.submission;
  };
  const problems = (body: unknown) => {
    const result = validateSubmission(numbered(), body);
    return result.ok ? [] : result.problems;
  };

  it('takes other as a choice value and a multi member, with the owner text and a comment', () => {
    expect(ok({ answers: { day: 'other', cuts: ['a', 'other'] }, other: { day: 'Friday', cuts: 'The teaser' }, comments: { day: 'Not Monday, whatever else works' } })).toEqual({
      verdicts: {},
      notes: {},
      answers: { day: 'other', cuts: ['a', 'other'] },
      other: { day: 'Friday', cuts: 'The teaser' },
      comments: { day: 'Not Monday, whatever else works' },
    });
  });

  it('takes a comment alongside a picked option', () => {
    expect(ok({ answers: { day: 'mon' }, comments: { day: 'Only if the music is fixed' } }).comments).toEqual({ day: 'Only if the music is fixed' });
  });

  it('refuses what the question does not offer', () => {
    expect(problems({ answers: { strict: 'other' } })).toEqual(['"other" is not an option of "strict".']);
    expect(problems({ answers: { day: 'other' }, other: { strict: 'x' } })).toEqual(['The question "strict" has no "Something else" choice.']);
    expect(problems({ other: { free: 'x' } })).toEqual(['The question "free" has no "Something else" choice.']);
    expect(problems({ answers: { day: 'mon' }, other: { day: 'Friday' } })).toEqual(['The "Something else" text for "day" needs "other" in its answer.']);
    expect(problems({ other: { day: 'Friday' } })).toEqual(['The "Something else" text for "day" needs "other" in its answer.']);
    expect(problems({ other: { nope: 'x' }, comments: { nope: 'x' } })).toEqual(['Unknown question "nope" in other.', 'Unknown question "nope" in comments.']);
    expect(problems({ comments: { strict: 'x' } })).toEqual(['The question "strict" has no comment box.']);
    expect(problems({ comments: { day: 1 } })).toEqual(['The comment on "day" must be text.']);
    expect(problems({ answers: { day: 'other' }, other: { day: 1 } })).toEqual(['The "Something else" text for "day" must be text.']);
  });

  it('refuses a verdict on an item that takes none, and still takes its note', () => {
    expect(problems({ verdicts: { fyi: 'approved' } })).toEqual(['The item "fyi" does not take a verdict.']);
    expect(ok({ verdicts: { cut: 'approved' }, notes: { fyi: 'Read it' } }).notes).toEqual({ fyi: 'Read it' });
  });
});

describe('saved answers', () => {
  const dirs: string[] = [];
  let dir: string;
  let server: RunningServer;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'review-controls-'));
    dirs.push(dir);
    await mkdir(dir, { recursive: true });
    await buildPage({ manifest: numbered(), out: dir });
    server = await startReviewServer({ dir, basePath: '/numbered' });
  });

  afterEach(async () => {
    await server.close();
    await Promise.all(dirs.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
  });

  function post(route: string, body: unknown): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request({ host: server.host, port: server.port, path: `/numbered/api/${route}`, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  }

  it('keeps other text and comments in answers.json, answers.jsonl and api/review', async () => {
    const body = { answers: { day: 'other', cuts: ['b'] }, other: { day: 'Friday' }, comments: { cuts: 'Skip B if the logo is wrong' } };
    expect((await post('answers', body)).status).toBe(200);
    const file = JSON.parse(await readFile(path.join(dir, 'answers.json'), 'utf8'));
    expect(file).toMatchObject(body);
    const log = (await readFile(path.join(dir, 'answers.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(log[0]).toMatchObject({ type: 'answers', ...body });
    const review = await new Promise<string>((resolve, reject) => {
      request({ host: server.host, port: server.port, path: '/numbered/api/review' }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      })
        .on('error', reject)
        .end();
    });
    expect(JSON.parse(review).answers).toMatchObject(body);

    // The next send replaces everything, so an old other text does not linger.
    await post('answers', { answers: { day: 'mon' } });
    expect(await readAnswers(dir)).toMatchObject({ answers: { day: 'mon' }, other: {}, comments: {} });
  });

  it('reads an answers file written before other and comments existed', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(dir, 'answers.json'), JSON.stringify({ page: 'numbered', sentAt: '2026-12-01T00:00:00.000Z', verdicts: {}, notes: {}, answers: { day: 'mon' }, archived: false, archivedAt: null }));
    expect(await readAnswers(dir)).toMatchObject({ answers: { day: 'mon' }, other: {}, comments: {} });
  });
});
