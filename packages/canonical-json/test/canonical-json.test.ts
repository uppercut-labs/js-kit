import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import canonicalize from "canonicalize";
import { describe, expect, it } from "vitest";
import { CanonicalJsonError, canonicalJson, canonicalJsonSha256 } from "../src/index.js";
import {
  doubleFromBits,
  SHARED_CASES,
  type AcceptedCase,
  type NumberCase,
  type RefusedCase,
  type RefusedNumberCase,
} from "./cases.js";

describe("the shared cases", (): void => {
  it.each(SHARED_CASES.accepted)("$name", async (shared: AcceptedCase): Promise<void> => {
    const value: unknown = JSON.parse(shared.json);
    expect(canonicalJson(value)).toBe(shared.canonical);
    expect(await canonicalJsonSha256(value)).toBe(shared.sha256);
    // The text reads back as the same value, so a second pass changes nothing.
    expect(canonicalJson(JSON.parse(shared.canonical))).toBe(shared.canonical);
  });

  it.each(SHARED_CASES.accepted)("another RFC 8785 library agrees: $name", (shared: AcceptedCase): void => {
    expect(canonicalize(JSON.parse(shared.json))).toBe(shared.canonical);
    expect(createHash("sha256").update(shared.canonical, "utf8").digest("hex")).toBe(shared.sha256);
  });

  it.each(SHARED_CASES.refused)("refuses $name", (shared: RefusedCase): void => {
    expect((): string => canonicalJson(JSON.parse(shared.json))).toThrow(CanonicalJsonError);
  });

  it.each(SHARED_CASES.numbers)("writes the double $bits as $canonical", (shared: NumberCase): void => {
    expect(canonicalJson(doubleFromBits(shared.bits))).toBe(shared.canonical);
  });

  it.each(SHARED_CASES.refusedNumbers)("refuses the double $bits ($value)", (shared: RefusedNumberCase): void => {
    expect((): string => canonicalJson(doubleFromBits(shared.bits))).toThrow(CanonicalJsonError);
  });
});

class Price {
  readonly minor: number = 5;
}

type Refusal = { readonly name: string; readonly value: unknown; readonly path: string };

let sparse: unknown[] = [1];
sparse[2] = 3;
let circular: Record<string, unknown> = {};
circular["self"] = circular;

const REFUSALS: readonly Refusal[] = [
  { name: "an undefined value", value: undefined, path: "$" },
  { name: "an undefined member", value: { a: { b: undefined } }, path: "$.a.b" },
  { name: "an undefined entry", value: [1, undefined], path: "$[1]" },
  { name: "a hole in an array", value: sparse, path: "$[1]" },
  { name: "a function", value: { run: (): void => undefined }, path: "$.run" },
  { name: "a symbol", value: [Symbol("mark")], path: "$[0]" },
  { name: "a bigint", value: { id: 1n }, path: "$.id" },
  { name: "NaN, which JSON.stringify writes as null", value: { price: Number.NaN }, path: "$.price" },
  { name: "a Date, which has no members to write", value: { at: new Date(0) }, path: "$.at" },
  { name: "a Map", value: new Map([["a", 1]]), path: "$" },
  { name: "a class instance", value: [new Price()], path: "$[0]" },
  { name: "a value that contains itself", value: circular, path: "$.self" },
];

describe("values that only JavaScript has", (): void => {
  it.each(REFUSALS)("refuses $name and says where", (refusal: Refusal): void => {
    let caught: unknown;
    try {
      canonicalJson(refusal.value);
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CanonicalJsonError);
    expect(caught).toMatchObject({ path: refusal.path });
  });

  it("leaves out undefined members when asked, but never an array entry", (): void => {
    expect(canonicalJson({ b: undefined, a: { c: undefined } }, { undefinedMembers: "omit" })).toBe('{"a":{}}');
    expect((): string => canonicalJson([undefined], { undefinedMembers: "omit" })).toThrow(CanonicalJsonError);
  });

  it("writes one object twice when it is shared rather than circular", (): void => {
    const shared: { readonly z: number } = { z: 1 };
    expect(canonicalJson({ a: shared, b: [shared, shared] })).toBe('{"a":{"z":1},"b":[{"z":1},{"z":1}]}');
  });

  it("takes objects with no prototype and objects from another realm", (): void => {
    const bare: object = Object.assign(Object.create(null), { b: 1, a: 2 });
    expect(canonicalJson([bare, runInNewContext("({ d: 1, c: [2] })")])).toBe('[{"a":2,"b":1},{"c":[2],"d":1}]');
  });

  it("does not put the value in the message, since it may be private", (): void => {
    expect((): string => canonicalJson({ note: "private \ud800" })).toThrow(/^Text holds half of a surrogate pair at \$\.note$/);
  });
});
