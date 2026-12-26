// The cases every language must agree on.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Problem, parseReceipt, readSource, type Source, type Verified, verifyReceipt } from "../src/index.js";
import { type Place, scrub } from "../src/write.js";
import { buildRepository, readCases, receiptWith, type SharedCase, writeAll } from "./cases.js";

let place: string = "";
beforeEach((): void => {
  place = mkdtempSync(join(tmpdir(), "run-receipt-"));
});
afterEach((): void => rmSync(place, { recursive: true, force: true }));

describe("shape", (): void => {
  it.each(readCases("shape").cases)("$name", (shared: SharedCase): void => {
    const receipt: unknown = receiptWith(shared["set"]);
    if (shared["error"] === null) {
      expect(parseReceipt(receipt)).toStrictEqual(receipt);
      return;
    }
    expect((): unknown => parseReceipt(receipt)).toThrow(
      expect.objectContaining({ name: "ReceiptError", message: expect.stringMatching(startOf(shared["error"])) }),
    );
  });
});

function startOf(field: unknown): RegExp {
  return new RegExp(`^${String(field).replace(/[.[\]]/g, "\\$&")}: `);
}

describe("source", (): void => {
  it.each(readCases("source").cases)("$name", async (shared: SharedCase): Promise<void> => {
    const folder: string = join(place, "project");
    buildRepository(folder, shared["steps"]);
    const paths: readonly string[] = (shared["paths"] ?? []) as readonly string[];
    if (shared["kind"] === "error") {
      await expect(readSource(folder, paths)).rejects.toThrow("is not in");
      return;
    }
    const source: Source = await readSource(folder, paths);
    expect(source).toMatchObject({ kind: shared["kind"], paths });
    for (const name of ["changes", "digest"]) {
      if (name in shared) expect(source).toHaveProperty(name, shared[name]);
    }
    if ("reason" in shared) expect(source).toHaveProperty("reason", expect.stringContaining(String(shared["reason"])));
  });
});

describe("scrub", (): void => {
  const places: readonly Place[] = readCases("scrub")["places"] as readonly Place[];
  it.each(readCases("scrub").cases)("$text", (shared: SharedCase): void => {
    expect(scrub(String(shared["text"]), places)).toBe(shared["written"]);
  });
});

describe("verify", (): void => {
  it.each(readCases("verify").cases)("$name", async (shared: SharedCase): Promise<void> => {
    const folder: string = join(place, "evidence");
    writeAll(folder, shared["files"]);
    for (const [name, text] of Object.entries((shared["links"] ?? {}) as Record<string, string>)) {
      writeFileSync(join(place, "elsewhere.txt"), text);
      mkdirSync(dirname(join(folder, name)), { recursive: true });
      symlinkSync(join(place, "elsewhere.txt"), join(folder, name));
    }
    const project: string = join(place, "project");
    if ("project" in shared) {
      mkdirSync(project);
      writeAll(project, shared["project"]);
    }
    writeFileSync(join(folder, "receipt.json"), JSON.stringify(receiptWith(shared["set"])));
    const verified: Verified = await verifyReceipt(join(folder, "receipt.json"), {
      ...((shared["options"] ?? {}) as object),
      ...("project" in shared ? { inputsRoot: project } : {}),
    });
    expect(verified.problems.map((problem: Problem): [string, string] => [problem.kind, problem.subject])).toEqual(
      shared["problems"],
    );
  });
});
