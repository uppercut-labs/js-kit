import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildIndex, renderIndex, sortIndex, validateIndex } from '../src/index.js';
import type { IndexEntry } from '../src/index.js';

const pages: IndexEntry[] = [
  { id: 'old', title: 'Old open', url: 'https://host.example/old/', host: 'mac-a', created: '2026-11-01T10:00:00Z', status: 'Waiting' },
  { id: 'new', title: 'New open', url: 'https://host.example/new/', host: 'mac-b', created: '2026-11-20T10:00:00Z', updated: '2026-11-28T10:00:00Z' },
  { id: 'done', title: 'Done', url: 'https://host.example/done/', updated: '2026-11-29T10:00:00Z', archived: true },
  { id: 'mid', title: 'Middle open', url: 'https://host.example/mid/', updated: '2026-11-10T10:00:00Z' },
  { id: 'older-done', title: 'Older done', url: 'https://host.example/od/', created: '2026-10-01T10:00:00Z', archived: true },
];

const dirs: string[] = [];
afterAll(async () => {
  for (const folder of dirs) await rm(folder, { recursive: true, force: true });
});

describe('sortIndex', () => {
  it('puts open pages first, newest first, and archived pages apart', () => {
    const { open, archived } = sortIndex(pages);
    expect(open.map((page) => page.id)).toEqual(['new', 'mid', 'old']);
    expect(archived.map((page) => page.id)).toEqual(['done', 'older-done']);
  });
});

describe('renderIndex', () => {
  it('lists open pages before the archived section, each linking to its url', () => {
    const html = renderIndex(pages);
    const order = ['New open', 'Middle open', 'Old open', 'id="archived-heading"', 'Done', 'Older done'].map((text) => html.indexOf(`${text}`));
    expect(order.every((position) => position > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('<a href="https://host.example/new/">New open</a>');
    expect(html).toContain('<time datetime="2026-11-28T10:00:00Z">2026-11-28 10:00 UTC</time>');
    expect(html).toContain('<span>mac-b</span>');
  });

  it('escapes titles and leaves out the archived section when nothing is archived', () => {
    const html = renderIndex([{ id: 'x', title: '<b>bold</b>', url: 'https://host.example/x/', status: '"quoted"' }], { title: 'My <pages>' });
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;');
    expect(html).toContain('&quot;quoted&quot;');
    expect(html).toContain('<h1>My &lt;pages&gt;</h1>');
    expect(html).not.toContain('archived-heading');
  });

  it('says when there are no open pages', () => {
    expect(renderIndex([])).toContain('No open review pages.');
  });

  it('refuses entries without a usable url', () => {
    const result = validateIndex([{ id: 'x', title: 'X', url: 'javascript:alert(1)' }, { id: 'x', title: '', url: 'https://a.example', updated: 'soon', archived: 'yes' }]);
    expect(result).toEqual({
      ok: false,
      problems: [
        'pages[0].url: must be an http or https URL',
        'pages[1].title: required text',
        'pages[1].id: duplicate id "x"',
        'pages[1].updated: must be an ISO 8601 date',
        'pages[1].archived: must be true or false',
      ],
    });
    expect(() => renderIndex([{ id: 'x' }])).toThrow('The page list is not valid');
  });
});

describe('buildIndex', () => {
  it('reads a list file, a { title, pages } file, or a folder of entries', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'review-index-'));
    dirs.push(root);
    await writeFile(path.join(root, 'list.json'), JSON.stringify(pages));
    await writeFile(path.join(root, 'titled.json'), JSON.stringify({ title: 'Reviews', pages }));
    await mkdir(path.join(root, 'pages'));
    for (const page of pages) await writeFile(path.join(root, 'pages', `${page.id}.json`), JSON.stringify({ ...page, answers: { kept: 'out' } }));

    const fromList = await buildIndex({ pages: path.join(root, 'list.json'), out: path.join(root, 'a') });
    expect(fromList.count).toBe(5);
    const fromTitled = await buildIndex({ pages: path.join(root, 'titled.json'), out: path.join(root, 'b') });
    expect(await readFile(fromTitled.file, 'utf8')).toContain('<h1>Reviews</h1>');
    const fromFolder = await buildIndex({ pages: path.join(root, 'pages'), out: path.join(root, 'c') });
    const html = await readFile(fromFolder.file, 'utf8');
    expect(html.indexOf('New open')).toBeLessThan(html.indexOf('Old open'));
    expect(html).not.toContain('kept');
  });
});
