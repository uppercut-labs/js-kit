import type { PaletteResult, RecoveryResult, Stats, TypingResult } from '@uppercut-labs/electron-qa-measurements';

/**
 * The numbers a desktop app has to meet to count as premium. The public measurement package reports
 * timings and does not judge them; these are the limits a premium desktop app is held to.
 */
export interface PremiumBarThresholds {
  /** Typing runs need at least this many key-to-frame samples to count. */
  typingMinSamples: number;
  /** 95th percentile of key event to rendered frame, in ms. */
  typingP95Ms: number;
  /** Slowest single key event to rendered frame, in ms. */
  typingMaxMs: number;
  /** Slowest command palette open, in ms. */
  paletteMaxMs: number;
}

export const PREMIUM_BAR: Readonly<PremiumBarThresholds> = Object.freeze({
  typingMinSamples: 200,
  typingP95Ms: 50,
  typingMaxMs: 100,
  paletteMaxMs: 50,
});

/** A typing run: the result of `measureTyping`, or just its `latency` statistics. */
export type TypingMeasurement = Pick<TypingResult, 'latency'> | Stats;
/** A palette run: the result of `measureCommandPalette`, or just its `open` statistics. */
export type PaletteMeasurement = Pick<PaletteResult, 'open'> | Stats;

export interface PremiumBarInput {
  /** Named typing runs, for example `emptyDraft` and `longDraft`. At least one is required. */
  typing: Record<string, TypingMeasurement>;
  /** Required: the palette is part of the bar. */
  palette?: PaletteMeasurement;
  /** Judged when given: the window must not have taken focus while the protocol injector typed. Pass `window.isFocused()` after typing. */
  windowFocusedAfterTyping?: boolean;
  /** Judged when given: typing a digit outside a field must open the typed-entry field. */
  entryOpened?: boolean;
  /** Judged when given: text typed before a kill must be there after the relaunch. */
  recovery?: Pick<RecoveryResult, 'typedSurvived' | 'lostChars'>;
}

export interface GateCheck {
  name: string;
  passed: boolean;
  /** Why the check failed; empty when it passed. */
  reasons: string[];
}

export interface GateResult {
  passed: boolean;
  checks: GateCheck[];
  /** Every failure reason, each prefixed with its check name. */
  reasons: string[];
}

const statsOf = (measurement: TypingMeasurement | PaletteMeasurement): Stats => {
  if ('latency' in measurement) return measurement.latency;
  if ('open' in measurement) return measurement.open;
  return measurement;
};

const check = (name: string, reasons: string[]): GateCheck => ({ name, passed: reasons.length === 0, reasons });

/** Judges one typing run: enough samples, p95 within the limit and max within the limit. */
export function judgeTyping(name: string, measurement: TypingMeasurement, thresholds: PremiumBarThresholds = PREMIUM_BAR): GateCheck {
  const stats = statsOf(measurement);
  const reasons: string[] = [];
  if (stats.samples < thresholds.typingMinSamples) {
    reasons.push(`${stats.samples} samples, at least ${thresholds.typingMinSamples} are needed`);
  }
  if (stats.p95 === undefined || stats.max === undefined) {
    if (stats.samples >= thresholds.typingMinSamples) reasons.push('the statistics have no p95 or max');
  } else {
    if (stats.p95 > thresholds.typingP95Ms) reasons.push(`p95 is ${stats.p95} ms, over the ${thresholds.typingP95Ms} ms limit`);
    if (stats.max > thresholds.typingMaxMs) reasons.push(`max is ${stats.max} ms, over the ${thresholds.typingMaxMs} ms limit`);
  }
  return check(name, reasons);
}

/** Judges the palette: it must have opened at least once and its slowest open must be within the limit. */
export function judgePalette(measurement: PaletteMeasurement, thresholds: PremiumBarThresholds = PREMIUM_BAR): GateCheck {
  const stats = statsOf(measurement);
  const reasons: string[] = [];
  if (stats.samples === 0 || stats.max === undefined) reasons.push('the palette never opened, so there is nothing to judge');
  else if (stats.max > thresholds.paletteMaxMs) reasons.push(`max is ${stats.max} ms, over the ${thresholds.paletteMaxMs} ms limit`);
  return check('palette', reasons);
}

/**
 * Judges measurements from the public measurement package against the premium bar.
 * The result lists a check for every measurement given, and `passed` is true only when all of them pass.
 */
export function judgePremiumBar(input: PremiumBarInput, thresholds: Partial<PremiumBarThresholds> = {}): GateResult {
  const limits: PremiumBarThresholds = { ...PREMIUM_BAR, ...thresholds };
  const checks: GateCheck[] = [];

  const runs = Object.entries(input.typing ?? {});
  if (runs.length === 0) checks.push(check('typing', ['no typing run was measured']));
  for (const [name, measurement] of runs) checks.push(judgeTyping(`typing ${name}`, measurement, limits));

  if (input.palette === undefined) checks.push(check('palette', ['the palette was not measured']));
  else checks.push(judgePalette(input.palette, limits));

  if (input.windowFocusedAfterTyping !== undefined) {
    checks.push(check('window never focused', input.windowFocusedAfterTyping ? ['the window took focus while keys were sent'] : []));
  }
  if (input.entryOpened !== undefined) {
    checks.push(check('entry opened by typing', input.entryOpened ? [] : ['typing a digit did not open the entry field']));
  }
  if (input.recovery !== undefined) {
    checks.push(check('typing survives a kill', input.recovery.typedSurvived ? [] : [`the typed text did not survive, ${input.recovery.lostChars} characters lost`]));
  }

  const reasons = checks.flatMap((entry) => entry.reasons.map((reason) => `${entry.name}: ${reason}`));
  return { passed: checks.every((entry) => entry.passed), checks, reasons };
}

/** The older flat report shape some QA harnesses write: named stats at the top level. */
export interface LegacyQaReport {
  emptyDraft?: Stats;
  longDraft?: Stats;
  typedEntry?: Stats;
  paletteOpen?: Stats;
  entryOpened?: boolean;
  windowFocusedAfterTyping?: boolean;
}

/** Converts such a report into the input of {@link judgePremiumBar}. */
export function fromLegacyReport(report: LegacyQaReport): PremiumBarInput {
  const typing: Record<string, Stats> = {};
  for (const key of ['emptyDraft', 'longDraft', 'typedEntry'] as const) {
    const value = report[key];
    if (value) typing[key] = value;
  }
  const input: PremiumBarInput = { typing };
  if (report.paletteOpen) input.palette = report.paletteOpen;
  if (report.entryOpened !== undefined) input.entryOpened = report.entryOpened;
  if (report.windowFocusedAfterTyping !== undefined) input.windowFocusedAfterTyping = report.windowFocusedAfterTyping;
  return input;
}

/** Formats a result as lines of text: one line per check, then the verdict. */
export function formatGateResult(result: GateResult): string {
  const lines = result.checks.map((entry) => (entry.passed ? `pass  ${entry.name}` : `FAIL  ${entry.name}: ${entry.reasons.join('; ')}`));
  lines.push(result.passed ? 'premium bar: passed' : 'premium bar: failed');
  return lines.join('\n');
}
