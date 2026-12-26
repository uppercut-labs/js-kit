import { HostRunError } from './errors.js';

const UNIT_SECONDS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600 };

/** Reads `90s`, `20m`, `1h` or `0`. */
export function parseSeconds(text: string, option: string): number {
  if (text === '0') return 0;
  const parts: RegExpExecArray | null = /^([0-9]+)([smh])$/.exec(text);
  const unit: number | undefined = UNIT_SECONDS[parts?.[2] ?? ''];
  if (parts === null || unit === undefined) throw new HostRunError('usage', `${option} takes a time such as 90s, 20m or 1h, not: ${text}`);
  return Number(parts[1]) * unit;
}

export function formatSeconds(seconds: number): string {
  const whole: number = Math.round(seconds);
  if (whole >= 3600) return `${Math.floor(whole / 3600)}h ${String(Math.floor((whole % 3600) / 60)).padStart(2, '0')}m`;
  if (whole >= 60) return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, '0')}s`;
  return `${whole}s`;
}
