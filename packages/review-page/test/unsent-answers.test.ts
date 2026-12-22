import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';
import type { DOMWindow } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunningServer } from '@uppercut-labs/static-file-server';
import type { AnswersFile, Manifest, Question } from '../src/index.js';
import { buildPage, readAnswers, startReviewServer } from '../src/index.js';

const DAY: Question = { id: 'day', prompt: 'Which day should I publish it?', type: 'choice', options: [{ value: 'mon', label: 'Monday' }, { value: 'tue', label: 'Tuesday' }] };
const CUTS: Question = { id: 'cuts', prompt: 'Which cuts?', type: 'multi', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], default: ['a'] };
const FREE: Question = { id: 'free', prompt: 'Anything else?', type: 'text' };

function manifest(changes: Partial<Manifest> = {}): Manifest {
  return {
    id: 'launch',
    title: 'Launch',
    questions: [DAY, CUTS, FREE],
    items: [
      { id: 'intro', kind: 'link', title: 'Intro', href: 'https://example.com/intro' },
      { id: 'demo', kind: 'link', title: 'Demo', href: 'https://example.com/demo' },
    ],
    ...changes,
  };
}

/** One browser's storage. It outlives the pages opened with it, as it does on a phone. */
class DeviceStorage {
  readonly entries = new Map<string, string>();
  full = false;
  getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.full) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    this.entries.set(key, value);
  }
  removeItem(key: string): void {
    this.entries.delete(key);
  }
}

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(page: Manifest = manifest(), basePath = '/launch') {
  const dir = await mkdtemp(path.join(tmpdir(), 'review-unsent-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await buildPage({ manifest: page, out: dir });
  const server: RunningServer = await startReviewServer({ dir, basePath });
  cleanups.push(() => server.close());
  return {
    dir,
    url: `http://127.0.0.1:${server.port}${basePath}/`,
    rebuild: (next: Manifest) => buildPage({ manifest: next, out: dir }),
    answers: () => readAnswers(dir),
    post: (route: string, body: unknown) =>
      fetch(`http://127.0.0.1:${server.port}${basePath}/api/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  };
}

interface OpenOptions {
  /** `blocked` makes reading `window.localStorage` throw, as browsers do when site data is off. */
  storage: DeviceStorage | 'blocked';
  /** Holds back the page's request for the saved answers until it resolves. */
  loadAfter?: Promise<void>;
  origin?: string;
}

async function open(url: string, { storage, loadAfter, origin }: OpenOptions) {
  const posts: string[] = [];
  let loaded = false;
  const virtualConsole = new VirtualConsole();
  const scriptErrors: unknown[] = [];
  virtualConsole.on('jsdomError', (error) => scriptErrors.push(error));
  const shown = origin ? url.replace(new URL(url).origin, origin) : url;
  const dom = new JSDOM(await (await fetch(url)).text(), {
    url: shown,
    runScripts: 'dangerously',
    virtualConsole,
    beforeParse(window: DOMWindow) {
      Object.defineProperty(window, 'localStorage', {
        get() {
          if (storage === 'blocked') throw new DOMException('Access is denied for this document.', 'SecurityError');
          return storage;
        },
      });
      window.fetch = (async (target: string, init?: RequestInit) => {
        if (init?.method === 'POST') posts.push(target);
        else await loadAfter;
        const response = await fetch(new URL(target, url), init);
        loaded = true;
        return response;
      }) as typeof window.fetch;
    },
  });
  cleanups.push(() => dom.window.close());
  const { document } = dom.window;
  const find = <T extends Element>(selector: string): T => {
    const element = document.querySelector<T>(selector);
    if (!element) throw new Error(`${selector} is not on the page`);
    return element;
  };
  const settled = async () => {
    await vi.waitFor(() => expect(loaded).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(scriptErrors).toEqual([]);
  };
  const page = {
    posts,
    settled,
    box: (selector: string) => find<HTMLTextAreaElement>(selector).value,
    type(selector: string, text: string) {
      const box = find<HTMLTextAreaElement>(selector);
      box.value = text;
      box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    },
    tap: (selector: string) => find<HTMLElement>(selector).click(),
    picked: (id: string) => Array.from(document.querySelectorAll<HTMLInputElement>(`[data-question="${id}"] input:checked, [data-item="${id}"] input:checked`), (input) => input.value),
    notice: () => {
      const notice = find<HTMLElement>('#unsent');
      return notice.hidden ? null : find('#unsent-text').textContent;
    },
    text: (selector: string) => find(selector).textContent,
    hidden: (selector: string) => find(selector).closest('[hidden]') !== null,
    async send() {
      find<HTMLElement>('#send').click();
      await vi.waitFor(() => expect(page.text('#send-status')).not.toContain('Sending'));
    },
  };
  if (!loadAfter) await settled();
  return page;
}

const NOTE = '[data-item="intro"] textarea';
const DAY_COMMENT = '[data-question="day"] [data-comment]';
const DAY_OTHER = '[data-question="day"] [data-other]';
const FREE_TEXT = '[data-question="free"] [data-answer]';
const RESTORED = "I restored answers you entered on this device and haven't sent.";

describe('answers that were not sent', () => {
  it('come back after a reload, with one sentence saying so, and are not sent', async () => {
    const { url, answers } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    expect(first.notice()).toBeNull();
    first.type(NOTE, 'The logo is cut o');
    first.type(DAY_COMMENT, 'Only if the music is fixed');
    first.type(FREE_TEXT, 'Half a thou');
    first.tap('[data-question="day"] input[value=other]');
    first.type(DAY_OTHER, 'Friday');
    first.tap('[data-question="cuts"] input[value=b]');
    first.tap('[data-item="intro"] input[value=changes]');
    expect(first.notice()).toBeNull();

    const second = await open(url, { storage });
    expect(second.box(NOTE)).toBe('The logo is cut o');
    expect(second.box(DAY_COMMENT)).toBe('Only if the music is fixed');
    expect(second.box(FREE_TEXT)).toBe('Half a thou');
    expect(second.picked('day')).toEqual(['other']);
    expect(second.box(DAY_OTHER)).toBe('Friday');
    expect(second.hidden(DAY_OTHER)).toBe(false);
    expect(second.picked('cuts')).toEqual(['a', 'b']);
    expect(second.picked('intro')).toEqual(['changes']);
    expect(second.picked('demo')).toEqual([]);
    expect(second.notice()).toBe(RESTORED);
    expect([...first.posts, ...second.posts]).toEqual([]);
    expect(await answers()).toBeNull();
  });

  it('are never invented: an untouched page saves and picks nothing', async () => {
    const { url } = await serve();
    const storage = new DeviceStorage();
    await open(url, { storage });
    const again = await open(url, { storage });
    expect(storage.entries.size).toBe(0);
    expect(again.picked('day')).toEqual([]);
    expect(again.picked('intro')).toEqual([]);
    expect(again.notice()).toBeNull();
  });

  it('keep a cleared verdict cleared', async () => {
    const { url, post } = await serve();
    await post('answers', { verdicts: { intro: 'approved' } });
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    expect(first.picked('intro')).toEqual(['approved']);
    first.tap('[data-item="intro"] [data-clear-verdict]');
    const second = await open(url, { storage });
    expect(second.picked('intro')).toEqual([]);
  });

  it('are gone after a send', async () => {
    const { url, answers } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(NOTE, 'Fix the logo');
    const second = await open(url, { storage });
    await second.send();
    expect((await answers())?.notes).toEqual({ intro: 'Fix the logo' });
    expect(second.notice()).toBeNull();
    expect(storage.entries.size).toBe(0);
    second.type(FREE_TEXT, 'Entered after the send');
    expect(second.notice()).toBeNull();
    second.type(FREE_TEXT, '');
    const third = await open(url, { storage });
    expect(third.box(NOTE)).toBe('Fix the logo');
    expect(third.notice()).toBeNull();
    expect(third.text('#send-status')).toMatch(/^Last sent /);
  });

  it('stay when a send fails', async () => {
    const { url, dir } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(NOTE, 'Fix the logo');
    const saved = await readFile(path.join(dir, 'review.json'), 'utf8');
    await writeFile(path.join(dir, 'review.json'), 'not json');
    await first.send();
    expect(first.hidden('#send-error')).toBe(false);
    await writeFile(path.join(dir, 'review.json'), saved);
    const second = await open(url, { storage });
    expect(second.box(NOTE)).toBe('Fix the logo');
  });

  it('can be discarded after a confirmation, which brings back what was sent', async () => {
    const { url, post } = await serve();
    await post('answers', { answers: { day: 'mon' }, notes: { intro: 'Sent note' } });
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(NOTE, 'Unsent note');
    first.tap('[data-question="day"] input[value=tue]');
    const second = await open(url, { storage });
    second.tap('#unsent-discard');
    second.tap('#unsent-keep');
    expect(second.box(NOTE)).toBe('Unsent note');
    second.tap('#unsent-discard');
    second.tap('#unsent-yes');
    expect(second.box(NOTE)).toBe('Sent note');
    expect(second.picked('day')).toEqual(['mon']);
    expect(second.notice()).toBeNull();
    expect(second.text('#send-status')).toMatch(/^Last sent /);
    const third = await open(url, { storage });
    expect(third.box(NOTE)).toBe('Sent note');
    expect(third.notice()).toBeNull();
  });

  it('survive typing before the saved answers have loaded', async () => {
    const { url, post } = await serve();
    await post('answers', { notes: { intro: 'Sent note', demo: 'Sent demo note' } });
    const storage = new DeviceStorage();
    let release = () => {};
    const page = await open(url, { storage, loadAfter: new Promise((resolve) => { release = resolve; }) });
    page.type(NOTE, 'Typed early');
    release();
    await page.settled();
    expect(page.box(NOTE)).toBe('Typed early');
    expect(page.box('[data-item="demo"] textarea')).toBe('Sent demo note');
  });
});

describe('answers sent from another device after the draft was saved', () => {
  it('fill every field not touched here, and the sentence says other answers were sent', async () => {
    const { url, post } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(NOTE, 'From this phone');
    await post('answers', { answers: { day: 'tue' }, notes: { intro: 'From the laptop', demo: 'Demo from the laptop' } });

    const second = await open(url, { storage });
    expect(second.box(NOTE)).toBe('From this phone');
    expect(second.box('[data-item="demo"] textarea')).toBe('Demo from the laptop');
    expect(second.picked('day')).toEqual(['tue']);
    expect(second.notice()).toMatch(/^I restored answers you entered on this device and haven't sent; other answers were sent on .+, after you started these\.$/);
    second.tap('#unsent-discard');
    second.tap('#unsent-yes');
    expect(second.box(NOTE)).toBe('From the laptop');
  });

  it('drop a draft that says the same', async () => {
    const { url, post } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(NOTE, 'Fix the logo');
    await post('answers', { notes: { intro: 'Fix the logo' } });
    const second = await open(url, { storage });
    expect(second.box(NOTE)).toBe('Fix the logo');
    expect(second.notice()).toBeNull();
    expect(storage.entries.size).toBe(0);
  });
});

describe('an archived page', () => {
  it('still shows what was typed, read-only, and says it was never sent', async () => {
    const { url, post } = await serve();
    await post('answers', { notes: { intro: 'Sent note' } });
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(NOTE, 'Unsent note');
    await post('archive', {});

    const second = await open(url, { storage });
    expect(second.box(NOTE)).toBe('Unsent note');
    expect(second.hidden('#archived-banner')).toBe(false);
    expect(second.hidden('#send')).toBe(true);
    expect(second.notice()).toBe("I restored answers you entered on this device and never sent, and this page is archived, so I can't take them.");
    expect(second.text('#archived-last')).not.toContain('The answers below are what you last sent');
    second.tap('#unsent-discard');
    second.tap('#unsent-yes');
    expect(second.box(NOTE)).toBe('Sent note');
    expect(second.text('#archived-last')).toContain('The answers below are what you last sent');
  });

  it('keeps the draft when the send is refused because the page was archived meanwhile', async () => {
    const { url, post } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(NOTE, 'Unsent note');
    await post('archive', {});
    await first.send();
    expect(first.box(NOTE)).toBe('Unsent note');
    const second = await open(url, { storage });
    expect(second.box(NOTE)).toBe('Unsent note');
  });
});

describe('a page rebuilt with other questions', () => {
  it('restores by question id when the order changes', async () => {
    const { url, rebuild } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(FREE_TEXT, 'My notes');
    first.tap('[data-question="day"] input[value=tue]');
    await rebuild(manifest({ questions: [FREE, { id: 'extra', prompt: 'A new one', type: 'text' }, CUTS, DAY] }));
    const second = await open(url, { storage });
    expect(second.box(FREE_TEXT)).toBe('My notes');
    expect(second.box('[data-question="extra"] [data-answer]')).toBe('');
    expect(second.picked('day')).toEqual(['tue']);
    expect(second.notice()).toBe(RESTORED);
  });

  it('does not carry a pick over to a question that now asks something else, and keeps the typed words', async () => {
    const { url, rebuild } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.tap('[data-question="day"] input[value=tue]');
    first.type(DAY_COMMENT, 'After the newsletter');
    first.tap('[data-item="intro"] input[value=approved]');
    first.type(NOTE, 'Nice');
    await rebuild(
      manifest({
        questions: [{ ...DAY, prompt: 'Which day should I delete it?' }, CUTS, FREE],
        items: [{ id: 'intro', kind: 'link', title: 'Intro, second cut', href: 'https://example.com/intro-2' }],
      }),
    );
    const second = await open(url, { storage });
    expect(second.picked('day')).toEqual([]);
    expect(second.picked('intro')).toEqual([]);
    expect(second.box(DAY_COMMENT)).toBe('After the newsletter');
    expect(second.box(NOTE)).toBe('Nice');
    expect(second.notice()).toBe("I restored answers you entered on this device and haven't sent, except 2 picks on questions or items I've changed.");
  });

  it('keeps a Something else answer on a changed question', async () => {
    const { url, rebuild } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.tap('[data-question="day"] input[value=other]');
    first.type(DAY_OTHER, 'Friday');
    await rebuild(manifest({ questions: [{ ...DAY, options: [{ value: 'wed', label: 'Wednesday' }] }] }));
    const second = await open(url, { storage });
    expect(second.picked('day')).toEqual(['other']);
    expect(second.box(DAY_OTHER)).toBe('Friday');
    expect(second.hidden(DAY_OTHER)).toBe(false);
  });

  it('shows words typed for a question that is gone, and can still be sent', async () => {
    const { url, rebuild, answers } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(FREE_TEXT, 'Words for <b>nobody</b>');
    first.type(NOTE, 'Fix the logo');
    await rebuild(manifest({ questions: [DAY] }));
    const second = await open(url, { storage });
    expect(second.notice()).toBe(RESTORED);
    expect(second.hidden('#unsent-gone')).toBe(false);
    expect(second.text('#unsent-gone')).toContain('Words for <b>nobody</b>');
    await second.send();
    expect(((await answers()) as AnswersFile).notes).toEqual({ intro: 'Fix the logo' });
    expect(storage.entries.size).toBe(0);
  });

  it('does not put a picked value into a text box when the question type changed', async () => {
    const { url, rebuild } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.tap('[data-question="day"] input[value=tue]');
    await rebuild(manifest({ questions: [{ id: 'day', prompt: 'Which day?', type: 'text' }] }));
    const second = await open(url, { storage });
    expect(second.box('[data-question="day"] [data-answer]')).toBe('');
    expect(second.notice()).toBe("I couldn't restore 1 pick you entered on this device, because I've changed its question or item.");
  });
});

describe('two review pages on one host', () => {
  it('keep their drafts apart, even with the same page id', async () => {
    const one = await serve(manifest(), '/one');
    const two = await serve(manifest(), '/two');
    const storage = new DeviceStorage();
    const origin = 'https://reviews.example.com';
    const first = await open(one.url, { storage, origin });
    first.type(NOTE, 'For page one');
    const other = await open(two.url, { storage, origin });
    expect(other.box(NOTE)).toBe('');
    expect(other.notice()).toBeNull();
    other.type(NOTE, 'For page two');
    await other.send();
    const again = await open(one.url, { storage, origin });
    expect(again.box(NOTE)).toBe('For page one');
  });

  it('do not share a draft when another page later takes the same path', async () => {
    const { url, rebuild } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(NOTE, 'For the first page');
    await rebuild(manifest({ id: 'another' }));
    const second = await open(url, { storage });
    expect(second.box(NOTE)).toBe('');
    expect(second.notice()).toBeNull();
  });
});

describe('storage that is blocked or full', () => {
  const WARNING = "This browser can't keep your edits if the page closes.";

  it('leaves the page working when storage is blocked, and says edits are not kept', async () => {
    const { url, answers } = await serve();
    const page = await open(url, { storage: 'blocked' });
    expect(page.text('#send-status')).toBe('Not sent yet.');
    page.type(NOTE, 'Fix the logo');
    expect(page.text('#send-status')).toBe(`Not sent yet. ${WARNING}`);
    await page.send();
    expect((await answers())?.notes).toEqual({ intro: 'Fix the logo' });
    expect(page.text('#send-status')).toMatch(/^Sent /);
  });

  it('says so when storage is full, and saves everything once there is room', async () => {
    const { url } = await serve();
    const storage = new DeviceStorage();
    storage.full = true;
    const first = await open(url, { storage });
    first.type(NOTE, 'Typed while full');
    expect(first.text('#send-status')).toContain(WARNING);
    storage.full = false;
    first.type(FREE_TEXT, 'Typed with room');
    expect(first.text('#send-status')).toBe('Not sent yet.');
    const second = await open(url, { storage });
    expect(second.box(NOTE)).toBe('Typed while full');
    expect(second.box(FREE_TEXT)).toBe('Typed with room');
  });

  it('ignores a stored draft it cannot read', async () => {
    const { url } = await serve();
    const storage = new DeviceStorage();
    const first = await open(url, { storage });
    first.type(NOTE, 'x');
    for (const bad of ['{', 'null', '[]', '{"entries":{"notes/intro":{"value":7},"answers/day":null}}']) {
      for (const key of storage.entries.keys()) storage.entries.set(key, bad);
      const page = await open(url, { storage });
      expect(page.box(NOTE), bad).toBe('');
      expect(page.notice(), bad).toBeNull();
    }
  });
});
