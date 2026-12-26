import { findModel, parseDay, PRICES, today, UnpricedError } from "./prices.js";
import type { ModelPrice, PricePeriod, PriceTable, Rates } from "./prices.js";

/** What one request used. */
export type Usage = {
  /** Prompt tokens that were neither read from a cache nor written to one. */
  readonly inputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  /** By how long the cache is kept, such as `{ "5m": 1200 }`. */
  readonly cacheWriteTokens?: { readonly [duration: string]: number } | undefined;
  /** Thinking or reasoning tokens included. */
  readonly outputTokens: number;
};

export type CostOptions = {
  readonly isBatch?: boolean | undefined;
  /** The day of the request, such as `2026-12-26`. Default today in UTC. */
  readonly on?: string | undefined;
  /** Another price table, such as one with your own contract's rates. */
  readonly prices?: PriceTable | undefined;
};

export type Cost = {
  readonly usd: number;
  /** Millionths of a dollar, rounded up, so that a sum of them never comes out under the bill. */
  readonly microUsd: number;
  /** Whether the prompt was long enough for the higher rates. */
  readonly isLongPrompt: boolean;
};

export type CeilingRequest = {
  /** The longest the whole prompt can be. */
  readonly promptTokens: number;
  readonly maxOutputTokens: number;
  /** How long the request asks for its prompt to be cached, when it does. */
  readonly cacheWriteDuration?: string | undefined;
};

const MICRO_PER_UNIT: number = 1_000_000;

function checkTokens(name: string, count: number): number {
  if (!Number.isSafeInteger(count) || count < 0) throw new TypeError(`${name} must be a whole number of tokens, 0 or more`);
  return count;
}

function periodOn(model: ModelPrice, day: string): PricePeriod {
  // Days written this way sort as text.
  const period: PricePeriod | undefined = model.periods.findLast(({ startsOn }: PricePeriod): boolean => startsOn === null || startsOn <= day);
  if (period === undefined) throw new UnpricedError("unknown-model", `No price for ${model.id} on ${day}`);
  return period;
}

function writeRate(modelId: string, rates: Rates, duration: string): number {
  const rate: number | undefined = Object.hasOwn(rates.cacheWrite, duration) ? rates.cacheWrite[duration] : undefined;
  if (rate === undefined) throw new UnpricedError("no-cache-write-price", `No price for a ${duration} cache write on ${modelId}`);
  return rate;
}

/** Tokens times dollars per million, in millionths of a millionth of a dollar, so that the sum is exact. */
function exactCost(tokens: number, usdPerMillion: number): bigint {
  return BigInt(tokens) * BigInt(Math.round(usdPerMillion * MICRO_PER_UNIT));
}

/** What a request costs at list price. Throws an `UnpricedError` when the table has no price for a part of it. */
export function costOf(modelId: string, usage: Usage, options: CostOptions = {}): Cost {
  const model: ModelPrice | undefined = findModel(modelId, options.prices ?? PRICES);
  if (model === undefined) throw new UnpricedError("unknown-model", `No price for ${modelId}`);
  const period: PricePeriod = periodOn(model, options.on === undefined ? today() : parseDay(options.on));
  const writes: readonly [string, number][] = Object.entries(usage.cacheWriteTokens ?? {});
  const inputTokens: number = checkTokens("inputTokens", usage.inputTokens);
  const cacheReadTokens: number = checkTokens("cacheReadTokens", usage.cacheReadTokens ?? 0);
  const outputTokens: number = checkTokens("outputTokens", usage.outputTokens);
  const promptTokens: number = writes.reduce(
    (sum: number, [duration, tokens]: [string, number]): number => sum + checkTokens(`cacheWriteTokens.${duration}`, tokens),
    inputTokens + cacheReadTokens,
  );
  const isLongPrompt: boolean = period.longPrompt !== undefined && promptTokens > period.longPrompt.overTokens;
  const tier: Pick<PricePeriod, "standard" | "batch"> = isLongPrompt && period.longPrompt !== undefined ? period.longPrompt : period;
  const rates: Rates | null = options.isBatch === true ? tier.batch : tier.standard;
  if (rates === null) throw new UnpricedError("no-batch-price", `No batch price for ${modelId}`);
  const exact: bigint = writes
    // A count of 0 needs no price: vendors report durations that were not used.
    .filter(([, tokens]: [string, number]): boolean => tokens > 0)
    .map(([duration, tokens]: [string, number]): bigint => exactCost(tokens, writeRate(modelId, rates, duration)))
    .concat(exactCost(inputTokens, rates.input), exactCost(cacheReadTokens, rates.cacheRead), exactCost(outputTokens, rates.output))
    .reduce((sum: bigint, part: bigint): bigint => sum + part, 0n);
  const unit: bigint = BigInt(MICRO_PER_UNIT);
  return {
    usd: Number(exact) / MICRO_PER_UNIT ** 2,
    microUsd: Number((exact + unit - 1n) / unit),
    isLongPrompt,
  };
}

/** The most one request can cost, for a budget to set aside before it is sent: nothing read from a cache, all output used. */
export function costCeiling(modelId: string, request: CeilingRequest, options: CostOptions = {}): Cost {
  const { promptTokens, maxOutputTokens, cacheWriteDuration }: CeilingRequest = request;
  const uncached: Cost = costOf(modelId, { inputTokens: promptTokens, outputTokens: maxOutputTokens }, options);
  if (cacheWriteDuration === undefined) return uncached;
  const written: Cost = costOf(
    modelId, { inputTokens: 0, cacheWriteTokens: { [cacheWriteDuration]: promptTokens }, outputTokens: maxOutputTokens }, options,
  );
  return written.usd > uncached.usd ? written : uncached;
}
