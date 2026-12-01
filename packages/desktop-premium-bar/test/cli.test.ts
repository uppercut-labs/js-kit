import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'premium-gate-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const write = (name: string, value: unknown) => {
  const file = join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
};
const run = (args: string[]) => {
  const lines: string[] = [];
  const code = main(args, (line) => lines.push(line));
  return { code, text: lines.join('\n') };
};

const stats = { samples: 220, p50: 12, p95: 30, max: 60 };
const palette = { samples: 6, p50: 20, p95: 24, max: 24 };

describe('premium-gate', () => {
  it('exits 0 for a passing report in the input shape', () => {
    const { code, text } = run([write('ok.json', { typing: { emptyDraft: stats }, palette })]);
    expect(code).toBe(0);
    expect(text).toContain('premium bar: passed');
  });

  it('exits 0 for a passing legacy report', () => {
    const { code } = run([write('legacy.json', { typedEntry: stats, paletteOpen: palette, entryOpened: true, windowFocusedAfterTyping: false })]);
    expect(code).toBe(0);
  });

  it('exits 1 and prints the reasons for a failing report', () => {
    const { code, text } = run([write('bad.json', { emptyDraft: { ...stats, max: 300 }, paletteOpen: palette })]);
    expect(code).toBe(1);
    expect(text).toContain('FAIL  typing emptyDraft: max is 300 ms, over the 100 ms limit');
    expect(text).toContain('premium bar: failed');
  });

  it('exits 2 with usage when no file is given or too many are', () => {
    expect(run([])).toEqual({ code: 2, text: 'usage: premium-gate <report.json>' });
    expect(run(['a', 'b']).code).toBe(2);
  });

  it('exits 2 for a file that is missing, not JSON, or not an object', () => {
    expect(run([join(dir, 'missing.json')]).code).toBe(2);
    expect(run([write('text.json', 'not json')]).code).toBe(2);
    const array = run([write('array.json', [1, 2])]);
    expect(array.code).toBe(2);
    expect(array.text).toContain('must be a JSON object');
  });
});
