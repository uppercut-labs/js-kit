import { KNOWN_CLIENTS } from "./clients.js";
import type { KnownAddress, KnownClient } from "./clients.js";

export type CheckRequest = {
  readonly maxAgeDays: number;
  /** A day such as `2026-12-26`. Default today in UTC. */
  readonly on?: string | undefined;
};

const DAY_MS: number = 24 * 60 * 60 * 1000;

function dayNumber(day: string): number {
  const time: number = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : Number.NaN;
  if (Number.isNaN(time)) throw new TypeError(`Not a day such as 2026-12-26: ${day}`);
  return time / DAY_MS;
}

/** One line for each confirmed address whose source was read too long ago. An empty list means all is well. */
export function checkKnownClients(request: CheckRequest): readonly string[] {
  const { maxAgeDays, on = new Date().toISOString().slice(0, 10) }: CheckRequest = request;
  if (!Number.isSafeInteger(maxAgeDays) || maxAgeDays < 0) throw new TypeError("maxAgeDays must be a whole number, 0 or more");
  const today: number = dayNumber(on);
  return KNOWN_CLIENTS.flatMap(({ callbacks, clientIds }: KnownClient): readonly string[] =>
    [...callbacks, ...clientIds].flatMap(({ uri, source, checkedOn }: KnownAddress): readonly string[] => {
      if (source === null || checkedOn === undefined) return [];
      const age: number = today - dayNumber(checkedOn);
      if (age < 0) return [`${uri}: marked as read on ${checkedOn}, which is after ${on}`];
      return age > maxAgeDays ? [`${uri}: read ${age} days ago, on ${checkedOn}. Read ${source} again`] : [];
    }));
}
