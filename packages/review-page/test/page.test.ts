import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ManifestError, escapeHtml, formatSize, isRelativePath, parseManifest, renderPage, validateManifest } from '../src/index.js';
import { sampleManifest } from './fixtures.js';

function problemsOf(value: unknown): string[] {
  const result = validateManifest(value);
  return result.ok ? [] : result.problems;
}

describe('validateManifest', () => {
  it('accepts the sample manifest', () => {
    expect(validateManifest(sampleManifest())).toEqual({ ok: true, manifest: sampleManifest() });
  });

  it('accepts a manifest with no items and no questions', () => {
    expect(validateManifest({ id: 'empty', title: 'Nothing yet' }).ok).toBe(true);
  });

  it('reports every problem with the field it concerns', () => {
    const problems = problemsOf({ id: 'Bad Id', items: [{ id: 'a', kind: 'movie', title: 'x' }], extra: 1 });
    expect(problems).toEqual(
      expect.arrayContaining([
        'extra: unknown field',
        'id: must be lowercase letters, digits and hyphens',
        'title: required',
        'items[0].kind: must be one of video, image, audio, link, file',
      ]),
    );
  });

  it('rejects a body that is not an object', () => {
    expect(problemsOf([])).toEqual(['manifest: must be a JSON object']);
    expect(problemsOf(null)).toEqual(['manifest: must be a JSON object']);
  });

  it('rejects duplicate ids and missing sources', () => {
    const manifest = sampleManifest();
    manifest.items!.push({ id: 'c1', kind: 'image', title: 'Again' } as never);
    expect(problemsOf(manifest)).toEqual(expect.arrayContaining(['items[3].id: duplicate id "c1"', 'items[3].src: required']));
  });

  it('only takes http and https links', () => {
    for (const href of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com/x', '/relative', 'https://']) {
      const manifest = { id: 'p', title: 'T', items: [{ id: 'l', kind: 'link', title: 'L', href }] };
      expect(problemsOf(manifest), href).toContain('items[0].href: must be an http or https URL');
    }
    expect(problemsOf({ id: 'p', title: 'T', items: [{ id: 'l', kind: 'link', title: 'L', href: 'http://host.example:8080/a?b=1' }] })).toEqual([]);
  });

  it('keeps media paths inside the page folder', () => {
    for (const src of ['../secret.mp4', '/etc/passwd', 'a/../../b.mp4', 'https://example.com/a.mp4', 'a\\b.mp4', 'a//b.mp4', 'a.mp4?x=1', 'C:/x.mp4', '']) {
      expect(isRelativePath(src), src).toBe(false);
    }
    expect(isRelativePath('media/clip one.mp4')).toBe(true);
    expect(problemsOf({ id: 'p', title: 'T', items: [{ id: 'v', kind: 'video', title: 'V', src: '../x.mp4' }] })).toEqual([
      'items[0].src: must be a path inside the page folder, such as "media/clip.mp4"',
    ]);
  });

  it('checks question types, options and defaults', () => {
    const problems = problemsOf({
      id: 'p',
      title: 'T',
      questions: [
        { id: 'a', prompt: 'A', type: 'choice', options: [{ value: 'x', label: 'X' }], default: 'y' },
        { id: 'b', prompt: 'B', type: 'multi', options: [{ value: 'x', label: 'X' }, { value: 'x', label: 'Again' }], default: 'x' },
        { id: 'c', prompt: 'C', type: 'choice' },
        { id: 'd', prompt: 'D', type: 'text', options: [] },
        { id: 'e', prompt: 'E', type: 'scale' },
      ],
    });
    expect(problems).toEqual([
      'questions[0].default: "y" is not one of the options',
      'questions[1].options[1].value: duplicate value "x"',
      'questions[1].default: must be a list of option values',
      'questions[2].options: a choice question needs at least one option',
      'questions[3].options: only choice and multi questions take options',
      'questions[4].type: must be one of choice, multi, text',
    ]);
  });

  it('parseManifest throws a ManifestError listing the problems', () => {
    expect(() => parseManifest({ id: 'p' })).toThrow(ManifestError);
    try {
      parseManifest({ id: 'p' });
    } catch (error) {
      expect((error as ManifestError).problems).toEqual(['title: required']);
      expect((error as Error).message).toContain('- title: required');
    }
  });
});

describe('renderPage', () => {
  it('escapes every manifest string', () => {
    const hostile = '<script>alert("x")</script>&\'';
    const manifest = {
      id: 'p',
      title: hostile,
      summary: hostile,
      footer: hostile,
      questions: [{ id: 'q', prompt: hostile, type: 'choice' as const, options: [{ value: '"><img src=x onerror=alert(1)>', label: hostile, detail: hostile }] }],
      items: [
        {
          id: 'i',
          kind: 'video' as const,
          title: hostile,
          src: 'a "b" <c>.mp4',
          status: hostile,
          facts: [hostile],
          sections: [{ heading: hostile, text: hostile, copy: true }, { heading: 'T', table: [[hostile], [hostile]], list: [hostile] }],
          downloads: [{ label: hostile, src: 'd.mp4', size: hostile }],
        },
        { id: 'l', kind: 'link' as const, title: hostile, href: 'https://example.com/?a="<b>' },
      ],
    };
    const html = renderPage(manifest);
    const body = html.slice(html.indexOf('<body>'), html.lastIndexOf('<script>'));
    expect(body).not.toContain('<script>alert');
    expect(body).not.toContain('<img src=x');
    expect(body).toContain(escapeHtml(hostile));
    expect(body).toContain('value="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"');
    expect(body).toContain('src="a%20%22b%22%20%3Cc%3E.mp4"');
    expect(body).toContain('href="https://example.com/?a=%22%3Cb%3E"');
    expect(html).toContain(`<title>${escapeHtml(hostile)}</title>`);
  });

  it('renders questions first, then items, with defaults preselected', () => {
    const html = renderPage(sampleManifest(), { sizes: { 'media/project.zip': 3 * 1024 * 1024, 'media/voice.mp4': 2048 } });
    expect(html.indexOf('id="questions-heading"')).toBeLessThan(html.indexOf('id="items-heading"'));
    expect(html).toMatch(/type="checkbox" name="q0" id="q0-0" value="c1" checked/);
    expect(html).toMatch(/type="checkbox" name="q0" id="q0-1" value="c2">/);
    expect(html).toMatch(/type="radio" name="q1" id="q1-0" value="mon" checked/);
    expect(html).toContain('<video controls playsinline preload="metadata" poster="media/clip.jpg" src="media/clip.mp4">');
    expect(html).toContain('target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('<span class="size">3 MB</span>');
    expect(html).toContain('<span class="size">2 KB</span>');
    expect(html).toContain('value="approved"');
    expect(html).toContain('value="changes"');
    expect(html).toContain('id="send"');
    expect(html).not.toContain('There is nothing to review');
  });

  it('says there is nothing to review for an empty manifest', () => {
    const html = renderPage({ id: 'empty', title: 'Empty' });
    expect(html).toContain('There is nothing to review on this page.');
    expect(html).not.toContain('id="send"');
    expect(html).not.toContain('<form');
  });

  it('allows only its own inline script and style, and makes no external requests', () => {
    const html = renderPage(sampleManifest());
    const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
    const style = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>'));
    const sha = (text: string) => createHash('sha256').update(text).digest('base64');
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)![1]!.replaceAll('&#39;', "'");
    expect(csp).toContain(`script-src 'sha256-${sha(script)}'`);
    expect(csp).toContain(`style-src 'sha256-${sha(style)}'`);
    expect(csp).toContain("default-src 'none'");
    expect(html).not.toMatch(/(src|href)="(https?:)?\/\/(?!example\.com)/);
    expect(html).not.toMatch(/@import|url\(http/);
  });

  it('has no eyebrow labels', () => {
    expect(renderPage(sampleManifest())).not.toMatch(/text-transform\s*:\s*uppercase|letter-spacing/);
  });
});

describe('formatSize', () => {
  it('formats bytes', () => {
    expect(formatSize(1)).toBe('1 byte');
    expect(formatSize(900)).toBe('900 bytes');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(150 * 1024 * 1024)).toBe('150 MB');
    expect(formatSize('about 2 GB')).toBe('about 2 GB');
  });
});
