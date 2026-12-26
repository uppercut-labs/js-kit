import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { checkPrices, costCeiling, costOf, PRICES, UnpricedError } from "../src/index.js";
import type { CheckRequest, Cost, CostOptions, ModelPrice, PricePeriod, PriceTable, Rates, Usage } from "../src/index.js";

type Case = {
  readonly name: string;
  readonly model: string;
  readonly usage: Usage;
  readonly isBatch?: boolean;
  readonly on?: string;
  readonly promptTokens: number;
  readonly maxOutputTokens: number;
  readonly cacheWriteDuration?: string;
  readonly modelIds?: readonly string[];
  readonly maxAgeDays: number;
  readonly want?: unknown;
  readonly fails?: string;
};

const VENDOR_HOSTS: { readonly [vendor: string]: string } = {
  anthropic: "platform.claude.com", google: "aistudio.google.com", openai: "developers.openai.com",
};

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
}

/** The shared cases. The Python tests read the same files, and a wrong shape fails there or here. */
function readCases(name: string): readonly Case[] {
  const cases: unknown = readJson(`cases/${name}.json`);
  if (!Array.isArray(cases) || cases.length === 0) throw new Error(`${name} has no cases`);
  return cases;
}

const table: PriceTable = readJson("cases/table.json") as PriceTable; // Checked against the schema below.

function outcome(run: () => unknown): unknown {
  try {
    return run();
  } catch (error: unknown) {
    if (error instanceof UnpricedError) return error.reason;
    if (error instanceof TypeError) return "invalid";
    throw error;
  }
}

function optionsOf({ isBatch, on }: Case, prices: PriceTable): CostOptions {
  return { isBatch, on, prices };
}

describe("the shared cases", (): void => {
  it.each(readCases("cost"))("cost: $name", (example: Case): void => {
    expect(outcome((): Cost => costOf(example.model, example.usage, optionsOf(example, table)))).toEqual(example.want ?? example.fails);
  });
  it.each(readCases("real-prices"))("real price: $name", (example: Case): void => {
    expect(outcome((): Cost => costOf(example.model, example.usage, optionsOf(example, PRICES)))).toEqual(example.want ?? example.fails);
  });
  it.each(readCases("ceiling"))("ceiling: $name", (example: Case): void => {
    expect(outcome((): Cost => costCeiling(example.model, example, optionsOf(example, table)))).toEqual(example.want ?? example.fails);
  });
  it.each(readCases("check"))("check: $name", (example: Case): void => {
    const request: CheckRequest = { modelIds: example.modelIds, maxAgeDays: example.maxAgeDays, on: example.on, prices: table };
    expect(outcome((): readonly string[] => checkPrices(request))).toEqual(example.want ?? example.fails);
  });
});

describe("the price table", (): void => {
  it("fits its schema, and so do the test prices", (): void => {
    const ajv: Ajv2020 = new Ajv2020({ allErrors: true });
    const schema: unknown = readJson("src/prices.schema.json");
    if (typeof schema !== "object" || schema === null) throw new Error("The schema is not an object");
    for (const path of ["src/prices.json", "cases/table.json"]) {
      expect(ajv.validate(schema, readJson(path)), ajv.errorsText()).toBe(true);
    }
    const [first]: readonly ModelPrice[] = PRICES.models;
    for (const broken of [{ ...first, checkedOn: undefined }, { ...first, source: "seen somewhere" }, { ...first, periods: [] }]) {
      expect(ajv.validate(schema, { unit: "USD per 1,000,000 tokens", models: [broken] })).toBe(false);
    }
  });

  it("names every model once, by id or alias", (): void => {
    const ids: readonly string[] = PRICES.models.flatMap(({ id, aliases }: ModelPrice): readonly string[] => [id, ...aliases]);
    expect(new Set<string>(ids).size).toBe(ids.length);
  });

  it.each(PRICES.models)("$id: comes from its vendor's own site and holds no slip of a digit", ({ vendor, source, periods }: ModelPrice): void => {
    expect(new URL(source).hostname).toBe(VENDOR_HOSTS[vendor]);
    expect(periods[0]?.startsOn).toBeNull();
    const starts: readonly string[] = periods.slice(1).map(({ startsOn }: PricePeriod): string => startsOn ?? "");
    expect(starts).toEqual(starts.toSorted());
    for (const { standard, batch, longPrompt } of periods) {
      for (const rates of [standard, batch, longPrompt?.standard, longPrompt?.batch]) {
        if (rates === undefined || rates === null) continue;
        expect(rates.cacheRead).toBeLessThan(rates.input);
        expect(rates.output).toBeGreaterThan(rates.input);
        for (const write of Object.values(rates.cacheWrite)) expect(write).toBeGreaterThan(rates.input);
      }
      const isCheaper = (low: Rates | null | undefined, high: Rates | null | undefined): boolean => !low || !high || low.input < high.input && low.output < high.output;
      expect([isCheaper(batch, standard), isCheaper(standard, longPrompt?.standard), isCheaper(batch, longPrompt?.batch)]).toEqual([true, true, true]);
    }
  });

  it("uses today when no day is given", (): void => {
    expect(costOf("claude-opus-5-6", { inputTokens: 1_000_000, outputTokens: 0 }).usd).toBeGreaterThan(0);
    expect(checkPrices({ modelIds: ["claude-opus-5-6"], maxAgeDays: 100_000 })).toEqual([]);
  });
});
