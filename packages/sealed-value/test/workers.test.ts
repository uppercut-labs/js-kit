// The built package inside workerd, the runtime Cloudflare Workers uses, against the same cases.

import { fileURLToPath } from "node:url";
import { Miniflare, type Response as WorkerResponse } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHARED_CASES, type OlderCase, type OpenedCase, type RefusedCase } from "./cases.js";

const WORKER: string = `
import { createSealer } from "./index.js";
import { openOlderValue } from "./older-layouts.js";
export default {
  async fetch(request) {
    const cases = await request.json();
    const sealer = createSealer({ keys: cases.keys, currentKeyId: cases.currentKeyId, now: () => new Date(cases.now) });
    const sealed = await sealer.seal("sealed in workerd", { purpose: ["test"] });
    return Response.json({
      opened: await Promise.all(cases.opened.map((entry) => sealer.open(entry.sealed, entry.purpose))),
      refused: await Promise.all(cases.refused.map((entry) => sealer.open(entry.sealed, entry.purpose))),
      older: await Promise.all(cases.older.map((entry) => openOlderValue(entry))),
      own: await sealer.open(sealed, ["test"]),
    });
  },
};`;

const dist: string = fileURLToPath(new URL("../dist", import.meta.url));
let miniflare: Miniflare;

beforeAll((): void => {
  miniflare = new Miniflare({
    compatibilityDate: "2026-01-01",
    modulesRoot: dist,
    modules: [
      { type: "ESModule", path: `${dist}/worker.js`, contents: WORKER },
      { type: "ESModule", path: `${dist}/index.js` },
      { type: "ESModule", path: `${dist}/bytes.js` },
      { type: "ESModule", path: `${dist}/older-layouts.js` },
    ],
  });
});
afterAll(async (): Promise<void> => {
  await miniflare.dispose();
});

describe("in Cloudflare's runtime", (): void => {
  it("gives every shared case the same answer", async (): Promise<void> => {
    const response: WorkerResponse = await miniflare.dispatchFetch("http://worker.test/", {
      method: "POST",
      body: JSON.stringify(SHARED_CASES),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      opened: SHARED_CASES.opened.map(({ plaintext, needsReseal }: OpenedCase): object => ({
        kind: "opened",
        plaintext,
        needsReseal,
      })),
      refused: SHARED_CASES.refused.map(({ reason }: RefusedCase): object => ({ kind: "refused", reason })),
      older: SHARED_CASES.older.map(({ plaintext }: OlderCase): object => ({ kind: "opened", plaintext, needsReseal: true })),
      own: { kind: "opened", plaintext: "sealed in workerd", needsReseal: false },
    });
  });
});
