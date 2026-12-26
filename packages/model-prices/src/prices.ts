import table from "./prices.json" with { type: "json" };

/** US dollars per million tokens. */
export type Rates = {
  readonly input: number;
  readonly cacheRead: number;
  /** By how long the cache is kept, such as `5m` or `1h`. Empty when the vendor states no price for a write. */
  readonly cacheWrite: { readonly [duration: string]: number };
  readonly output: number;
};

export type LongPromptRates = {
  /** Over this many prompt tokens, cached ones included, the whole request pays these rates. */
  readonly overTokens: number;
  readonly standard: Rates;
  readonly batch: Rates | null;
};

export type PricePeriod = {
  /** The first day of these prices, or null for the first period known. */
  readonly startsOn: string | null;
  readonly standard: Rates;
  readonly batch: Rates | null;
  readonly longPrompt?: LongPromptRates;
};

export type ModelPrice = {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly vendor: string;
  /** The vendor's own page that states these prices. */
  readonly source: string;
  /** The day the source was last read. */
  readonly checkedOn: string;
  readonly note?: string;
  readonly periods: readonly PricePeriod[];
};

export type PriceTable = {
  readonly models: readonly ModelPrice[];
};

/** Every price in the package. */
export const PRICES: PriceTable = table;

export type UnpricedReason = "unknown-model" | "no-batch-price" | "no-cache-write-price";

/** The table has no price for what was asked. There is no fallback price, because a guess would look like a fact. */
export class UnpricedError extends Error {
  readonly reason: UnpricedReason;

  constructor(reason: UnpricedReason, message: string) {
    super(message);
    this.name = "UnpricedError";
    this.reason = reason;
  }
}

export function findModel(modelId: string, prices: PriceTable = PRICES): ModelPrice | undefined {
  return prices.models.find((model: ModelPrice): boolean => model.id === modelId || model.aliases.includes(modelId));
}

/** A day as `2026-12-26`. */
export function parseDay(day: string): string {
  const time: number = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== day) throw new TypeError(`Not a day such as 2026-12-26: ${day}`);
  return day;
}

/** Today in UTC. */
export function today(): string {
  return new Date().toISOString().slice(0, 10);
}
