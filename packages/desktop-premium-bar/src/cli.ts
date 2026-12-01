import { readFileSync } from 'node:fs';
import { formatGateResult, fromLegacyReport, judgePremiumBar, type LegacyQaReport, type PremiumBarInput } from './premiumBar.js';

/**
 * premium-gate <report.json>
 *
 * Reads a QA report and judges it against the premium bar. The report is either a PremiumBarInput
 * (a `typing` object of named runs, and `palette`) or the legacy flat report shape
 * (`emptyDraft`, `longDraft`, `typedEntry`, `paletteOpen`). Exit status 0 means pass, 1 means fail, 2 means usage error.
 */
export function main(argv: readonly string[], print: (text: string) => void = console.log): number {
  const file = argv[0];
  if (!file || argv.length !== 1) {
    print('usage: premium-gate <report.json>');
    return 2;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    print(`premium-gate: cannot read ${file}: ${(error as Error).message}`);
    return 2;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    print('premium-gate: the report must be a JSON object');
    return 2;
  }
  const report = parsed as Record<string, unknown>;
  const input = 'typing' in report ? (report as unknown as PremiumBarInput) : fromLegacyReport(report as LegacyQaReport);
  const result = judgePremiumBar(input);
  print(formatGateResult(result));
  return result.passed ? 0 : 1;
}
