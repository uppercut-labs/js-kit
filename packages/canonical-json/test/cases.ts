import { readFileSync } from "node:fs";

export type AcceptedCase = {
  readonly name: string;
  readonly json: string;
  readonly canonical: string;
  readonly sha256: string;
};
export type RefusedCase = { readonly name: string; readonly json: string };
export type NumberCase = { readonly bits: string; readonly canonical: string };
export type RefusedNumberCase = { readonly bits: string; readonly value: string };

type SharedCases = {
  readonly accepted: readonly AcceptedCase[];
  readonly refused: readonly RefusedCase[];
  readonly numbers: readonly NumberCase[];
  readonly refusedNumbers: readonly RefusedNumberCase[];
};

function hasCases(value: unknown): value is SharedCases {
  const groups: readonly string[] = ["accepted", "refused", "numbers", "refusedNumbers"];
  return (
    typeof value === "object" &&
    value !== null &&
    groups.every((group: string): boolean => {
      const entries: unknown = Reflect.get(value, group);
      return Array.isArray(entries) && entries.length > 0;
    })
  );
}

function readCases(): SharedCases {
  const parsed: unknown = JSON.parse(readFileSync(new URL("../cases/canonical-json.json", import.meta.url), "utf8"));
  if (!hasCases(parsed)) {
    throw new Error("cases/canonical-json.json is missing a group of cases");
  }
  return parsed;
}

export const SHARED_CASES: SharedCases = readCases();

/** The double whose IEEE 754 bits are these 16 hex digits. */
export function doubleFromBits(bits: string): number {
  let view: DataView = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${bits}`));
  return view.getFloat64(0);
}
