import { findModel, parseDay, PRICES, today } from "./prices.js";
import type { ModelPrice, PriceTable } from "./prices.js";

export type CheckRequest = {
  /** The ids your code sends. Left out, every price in the table is checked. */
  readonly modelIds?: readonly string[] | undefined;
  readonly maxAgeDays: number;
  /** Default today in UTC. */
  readonly on?: string | undefined;
  readonly prices?: PriceTable | undefined;
};

const DAY_MS: number = 24 * 60 * 60 * 1000;

function daysBetween(earlier: string, later: string): number {
  return (Date.parse(later) - Date.parse(earlier)) / DAY_MS;
}

/** One line for each model that has no price or whose price was read too long ago. An empty list means all is well. */
export function checkPrices(request: CheckRequest): readonly string[] {
  const { maxAgeDays, prices = PRICES }: CheckRequest = request;
  const day: string = parseDay(request.on ?? today());
  const modelIds: readonly string[] = request.modelIds ?? prices.models.map((model: ModelPrice): string => model.id);
  if (modelIds.length === 0) throw new TypeError("There are no models to check");
  if (!Number.isSafeInteger(maxAgeDays) || maxAgeDays < 0) throw new TypeError("maxAgeDays must be a whole number, 0 or more");
  return modelIds.flatMap((modelId: string): readonly string[] => {
    const model: ModelPrice | undefined = findModel(modelId, prices);
    if (model === undefined) return [`${modelId}: no price`];
    const age: number = daysBetween(model.checkedOn, day);
    if (age < 0) return [`${modelId}: marked as read on ${model.checkedOn}, which is after ${day}`];
    return age > maxAgeDays ? [`${modelId}: read ${age} days ago, on ${model.checkedOn}. Read ${model.source} again`] : [];
  });
}
