import { computeStats, type PaletteResult, type TypingResult } from '@uppercut-labs/electron-qa-measurements';
import { describe, expect, it } from 'vitest';
import {
  PREMIUM_BAR,
  formatGateResult,
  fromLegacyReport,
  judgePalette,
  judgePremiumBar,
  judgeTyping,
} from '../src/index.js';

/** n samples with the given spread: all `base` ms except the last, which is `top` ms. */
const samples = (n: number, base: number, top = base) => Array.from({ length: n }, (_, i) => (i === n - 1 ? top : base));

const goodTyping = () => computeStats(samples(220, 12, 30));
const goodPalette = () => computeStats([20, 22, 25, 21, 23, 24]);

describe('PREMIUM_BAR', () => {
  it('holds the premium-bar thresholds and cannot be changed', () => {
    expect(PREMIUM_BAR).toEqual({ typingMinSamples: 200, typingP95Ms: 50, typingMaxMs: 100, paletteMaxMs: 50 });
    expect(Object.isFrozen(PREMIUM_BAR)).toBe(true);
  });
});

describe('judgeTyping', () => {
  it('passes 200 samples with p95 within 50 ms and max within 100 ms', () => {
    const result = judgeTyping('typing', goodTyping());
    expect(result).toEqual({ name: 'typing', passed: true, reasons: [] });
  });

  it('passes exactly on the limits', () => {
    const stats = { samples: 200, p50: 10, p95: 50, max: 100 };
    expect(judgeTyping('edge', stats).passed).toBe(true);
  });

  it('fails with 199 samples and says how many were needed', () => {
    const result = judgeTyping('typing', computeStats(samples(199, 10)));
    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(['199 samples, at least 200 are needed']);
  });

  it('fails when p95 is over 50 ms', () => {
    const result = judgeTyping('typing', { samples: 220, p50: 20, p95: 50.1, max: 60 });
    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(['p95 is 50.1 ms, over the 50 ms limit']);
  });

  it('fails when max is over 100 ms', () => {
    const result = judgeTyping('typing', { samples: 220, p50: 20, p95: 40, max: 100.1 });
    expect(result.reasons).toEqual(['max is 100.1 ms, over the 100 ms limit']);
  });

  it('reports every reason at once', () => {
    const result = judgeTyping('typing', { samples: 10, p50: 90, p95: 120, max: 400 });
    expect(result.reasons).toHaveLength(3);
  });

  it('fails a run with no samples with one reason', () => {
    const result = judgeTyping('typing', computeStats([]));
    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(['0 samples, at least 200 are needed']);
  });

  it('fails stats that have enough samples but no p95 or max', () => {
    const result = judgeTyping('typing', { samples: 300 });
    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(['the statistics have no p95 or max']);
  });

  it('accepts a full measureTyping result as well as bare stats', () => {
    const measured = { latency: goodTyping() } as Pick<TypingResult, 'latency'>;
    expect(judgeTyping('typing', measured).passed).toBe(true);
  });

  it('honors thresholds that are passed in', () => {
    const strict = { ...PREMIUM_BAR, typingP95Ms: 10 };
    expect(judgeTyping('typing', goodTyping(), strict).passed).toBe(false);
  });
});

describe('judgePalette', () => {
  it('passes when every open took 50 ms or less', () => {
    expect(judgePalette(goodPalette()).passed).toBe(true);
    expect(judgePalette({ samples: 1, p50: 50, p95: 50, max: 50 }).passed).toBe(true);
  });

  it('fails when the slowest open is over 50 ms', () => {
    const result = judgePalette(computeStats([20, 21, 50.5]));
    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(['max is 50.5 ms, over the 50 ms limit']);
  });

  it('fails when the palette never opened', () => {
    const result = judgePalette({ samples: 0 });
    expect(result.passed).toBe(false);
    expect(result.reasons[0]).toContain('never opened');
  });

  it('accepts a full measureCommandPalette result', () => {
    const measured = { open: goodPalette() } as Pick<PaletteResult, 'open'>;
    expect(judgePalette(measured).passed).toBe(true);
  });
});

describe('judgePremiumBar', () => {
  it('passes when every measurement meets the bar', () => {
    const result = judgePremiumBar({
      typing: { emptyDraft: goodTyping(), longDraft: goodTyping() },
      palette: goodPalette(),
      windowFocusedAfterTyping: false,
      entryOpened: true,
      recovery: { typedSurvived: true, lostChars: 0 },
    });
    expect(result.passed).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.checks.map((entry) => entry.name)).toEqual([
      'typing emptyDraft',
      'typing longDraft',
      'palette',
      'window never focused',
      'entry opened by typing',
      'typing survives a kill',
    ]);
  });

  it('fails when one run of several fails, naming it in the reasons', () => {
    const result = judgePremiumBar({
      typing: { emptyDraft: goodTyping(), longDraft: { samples: 220, p50: 30, p95: 80, max: 90 } },
      palette: goodPalette(),
    });
    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(['typing longDraft: p95 is 80 ms, over the 50 ms limit']);
  });

  it('fails when there is no typing run or no palette measurement', () => {
    expect(judgePremiumBar({ typing: {}, palette: goodPalette() }).reasons).toEqual(['typing: no typing run was measured']);
    expect(judgePremiumBar({ typing: { run: goodTyping() } }).reasons).toEqual(['palette: the palette was not measured']);
  });

  it('fails when the window took focus, the entry did not open, or typing was lost', () => {
    const base = { typing: { run: goodTyping() }, palette: goodPalette() };
    expect(judgePremiumBar({ ...base, windowFocusedAfterTyping: true }).reasons[0]).toContain('window never focused');
    expect(judgePremiumBar({ ...base, entryOpened: false }).reasons[0]).toContain('entry opened by typing');
    const lost = judgePremiumBar({ ...base, recovery: { typedSurvived: false, lostChars: 12 } });
    expect(lost.reasons).toEqual(['typing survives a kill: the typed text did not survive, 12 characters lost']);
  });

  it('does not judge optional measurements that were not given', () => {
    const result = judgePremiumBar({ typing: { run: goodTyping() }, palette: goodPalette() });
    expect(result.checks).toHaveLength(2);
  });

  it('applies threshold overrides', () => {
    const input = { typing: { run: goodTyping() }, palette: goodPalette() };
    expect(judgePremiumBar(input, { typingMaxMs: 20 }).passed).toBe(false);
    expect(judgePremiumBar(input, { paletteMaxMs: 20 }).reasons[0]).toContain('palette');
  });
});

describe('fromLegacyReport', () => {
  it('converts a legacy flat report and agrees with its own gate', () => {
    const report = {
      typedEntry: { samples: 220, p50: 14.2, p95: 31.5, max: 62.3 },
      paletteOpen: { samples: 6, p50: 18, p95: 22, max: 22 },
      entryOpened: true,
      windowFocusedAfterTyping: false,
    };
    const input = fromLegacyReport(report);
    expect(Object.keys(input.typing)).toEqual(['typedEntry']);
    expect(judgePremiumBar(input).passed).toBe(true);
  });

  it('keeps empty and long draft runs apart and fails like the old gate would', () => {
    const input = fromLegacyReport({
      emptyDraft: { samples: 220, p50: 10, p95: 20, max: 30 },
      longDraft: { samples: 220, p50: 10, p95: 20, max: 140 },
      paletteOpen: { samples: 6, p50: 18, p95: 22, max: 22 },
    });
    expect(Object.keys(input.typing)).toEqual(['emptyDraft', 'longDraft']);
    expect(judgePremiumBar(input).reasons).toEqual(['typing longDraft: max is 140 ms, over the 100 ms limit']);
  });

  it('leaves out what the report does not have', () => {
    expect(fromLegacyReport({})).toEqual({ typing: {} });
  });
});

describe('formatGateResult', () => {
  it('prints one line per check and the verdict', () => {
    const passing = formatGateResult(judgePremiumBar({ typing: { run: goodTyping() }, palette: goodPalette() }));
    expect(passing.split('\n')).toEqual(['pass  typing run', 'pass  palette', 'premium bar: passed']);
    const failing = formatGateResult(judgePremiumBar({ typing: {}, palette: goodPalette() }));
    expect(failing).toContain('FAIL  typing: no typing run was measured');
    expect(failing.endsWith('premium bar: failed')).toBe(true);
  });
});
