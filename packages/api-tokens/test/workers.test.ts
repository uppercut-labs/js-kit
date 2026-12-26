// The built package inside workerd, the runtime Cloudflare Workers uses, over its own D1 binding.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Miniflare, type Response as WorkerResponse } from "miniflare";
import { expect, it } from "vitest";

const WORKER: string = `
import { createApiTokens, createSqlTokenStore, createTokenFormat } from "./index.js";
import schema from "./sqlite.sql";
export default {
  async fetch(request, env, ctx) {
    const query = async (text, parameters) => (await env.DB.prepare(text).bind(...parameters).all()).results;
    for (const statement of schema.replaceAll(/^--.*$/gm, "").split(";")) {
      if (statement.trim()) await query(statement, []);
    }
    const tokens = createApiTokens({
      format: createTokenFormat({ prefix: "acme" }),
      store: createSqlTokenStore({ dialect: "sqlite", query }),
      scopes: ["read"],
    });
    const { token, record } = await tokens.create({ ownerId: "owner-1", name: "Laptop", scopes: ["read"] });
    const waitUntil = (work) => ctx.waitUntil(work);
    const before = await tokens.authenticate("Bearer " + token, { waitUntil });
    const outcome = await tokens.revoke("owner-1", record.id);
    const after = await tokens.authenticate("Bearer " + token, { waitUntil });
    return Response.json({ before: before.kind, outcome, after });
  },
};`;

it("makes, checks and revokes a token inside a Worker", async (): Promise<void> => {
  const dist: string = fileURLToPath(new URL("../dist", import.meta.url));
  const files: readonly string[] = ["index.js", "api-tokens.js", "sql-store.js", "token-format.js", "token-record.js"];
  const miniflare: Miniflare = new Miniflare({
    compatibilityDate: "2026-01-01",
    d1Databases: ["DB"],
    modulesRoot: dist,
    modules: [
      { type: "ESModule", path: `${dist}/worker.js`, contents: WORKER },
      { type: "Text", path: `${dist}/sqlite.sql`, contents: readFileSync(new URL("../sql/sqlite.sql", import.meta.url), "utf8") },
      ...files.map((file: string): { type: "ESModule"; path: string } => ({ type: "ESModule", path: `${dist}/${file}` })),
    ],
  });
  try {
    const response: WorkerResponse = await miniflare.dispatchFetch("http://worker.test/");
    expect(await response.json()).toEqual({
      before: "authenticated",
      outcome: "revoked",
      after: { kind: "refused", reason: "revoked" },
    });
  } finally {
    await miniflare.dispose();
  }
});
