import { readFileSync } from "node:fs";
import type { Purpose, RefusalReason } from "../src/index.js";
import type { OlderValue } from "../src/older-layouts.js";

export type OpenedCase = {
  readonly name: string;
  readonly sealed: string;
  readonly purpose: Purpose;
  readonly plaintext: string;
  readonly needsReseal: boolean;
};
export type RefusedCase = {
  readonly name: string;
  readonly sealed: string;
  readonly purpose: Purpose;
  readonly reason: RefusalReason;
};
export type OlderCase = OlderValue & { readonly name: string; readonly plaintext: string };

type SharedCases = {
  readonly keys: Readonly<Record<string, string>>;
  readonly currentKeyId: string;
  readonly now: string;
  readonly opened: readonly OpenedCase[];
  readonly refused: readonly RefusedCase[];
  readonly older: readonly OlderCase[];
};

function hasCases(value: unknown): value is SharedCases {
  return (
    typeof value === "object" &&
    value !== null &&
    ["opened", "refused", "older"].every((group: string): boolean => {
      const entries: unknown = Reflect.get(value, group);
      return Array.isArray(entries) && entries.length > 0;
    })
  );
}

function readCases(): SharedCases {
  const parsed: unknown = JSON.parse(readFileSync(new URL("../cases/sealed-value.json", import.meta.url), "utf8"));
  if (!hasCases(parsed)) {
    throw new Error("cases/sealed-value.json is missing a group of cases");
  }
  return parsed;
}

export const SHARED_CASES: SharedCases = readCases();
