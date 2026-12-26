import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import type { Miniflare } from "miniflare";
import { bindSqlite } from "./sqlite-d1.js";
import { splitStatements } from "./statements.js";
import type { Statement } from "./statements.js";

export type TestD1Options = {
  /** A folder of `.sql` files, run in the order of the numbers their names start with, then of their names. */
  readonly migrations?: string | URL;
  /** SQL to run after the migrations, such as a schema that a library exports, or rows for every test. */
  readonly sql?: string;
};

export type TestD1 = {
  /** What the Worker gets as its binding. */
  readonly d1: D1Database;
  close(): Promise<void>;
};

export type SqliteTestD1 = TestD1 & {
  /** The database underneath, for looking at rows without the binding. */
  readonly sqlite: DatabaseSync;
};

type Script = {
  readonly name: string;
  readonly statements: readonly string[];
};

function byNumberThenName(a: string, b: string): number {
  const [numberA, numberB]: readonly number[] = [a, b].map((name: string): number => Number.parseInt(name, 10));
  const difference: number = (numberA ?? 0) - (numberB ?? 0);
  return Number.isFinite(difference) && difference !== 0 ? difference : a < b ? -1 : 1;
}

function script(name: string, sql: string): Script {
  const statements: readonly string[] = splitStatements(sql.replace(/^\uFEFF/, "")).map((statement: Statement): string => statement.text);
  if (statements.length === 0) throw new Error(`${name} holds no SQL`);
  return { name, statements };
}

function scriptsFor(options: TestD1Options): readonly Script[] {
  let scripts: Script[] = [];
  if (options.migrations !== undefined) {
    const folder: string = options.migrations instanceof URL ? fileURLToPath(options.migrations) : options.migrations;
    const names: readonly string[] = readdirSync(folder)
      .filter((name: string): boolean => name.endsWith(".sql"))
      .sort(byNumberThenName);
    if (names.length === 0) throw new Error(`${folder} has no .sql files`);
    scripts = names.map((name: string): Script => script(name, readFileSync(join(folder, name), "utf8")));
  }
  if (options.sql !== undefined) scripts.push(script("sql", options.sql));
  return scripts;
}

function failure(name: string, error: unknown): Error {
  return new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

/** Each file goes in as one batch through the binding, so a migration that D1 would refuse is refused here too. */
async function apply(d1: D1Database, scripts: readonly Script[]): Promise<void> {
  for (const { name, statements } of scripts) {
    try {
      await d1.batch(statements.map((text: string): D1PreparedStatement => d1.prepare(text)));
    } catch (error: unknown) {
      throw failure(name, error);
    }
  }
}

/** A D1 binding over node:sqlite, in memory. Ready in milliseconds, so every test can have its own. */
export async function sqliteD1(options: TestD1Options = {}): Promise<SqliteTestD1> {
  const scripts: readonly Script[] = scriptsFor(options);
  let sqlite: DatabaseSync = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  const d1: D1Database = bindSqlite(sqlite);
  try {
    await apply(d1, scripts);
  } catch (error: unknown) {
    sqlite.close();
    throw error;
  }
  return { d1, sqlite, close: async (): Promise<void> => sqlite.close() };
}

const EMPTY_WORKER: string = 'export default { fetch() { return new Response("ok"); } };';

async function loadMiniflare(): Promise<typeof import("miniflare")> {
  try {
    return await import("miniflare");
  } catch (error: unknown) {
    throw new Error("workerdD1 needs miniflare in the project", { cause: error });
  }
}

/** The D1 binding that Miniflare makes in workerd, the runtime Cloudflare runs. Takes about half a second to start. */
export async function workerdD1(options: TestD1Options = {}): Promise<TestD1> {
  const scripts: readonly Script[] = scriptsFor(options);
  const library: typeof import("miniflare") = await loadMiniflare();
  // Miniflare 5 has another shape of options and brings the function that makes it from this one.
  let runtime: Miniflare = new library.Miniflare(
    library.convertV4MiniflareOptions({ modules: true, script: EMPTY_WORKER, compatibilityDate: "2026-07-01", d1Databases: ["DB"] }),
  );
  try {
    // Miniflare types its binding with a copy of these types of its own, which TypeScript takes for another class.
    const d1: D1Database = (await runtime.getD1Database("DB")) as unknown as D1Database;
    await apply(d1, scripts);
    return { d1, close: (): Promise<void> => runtime.dispose() };
  } catch (error: unknown) {
    await runtime.dispose();
    throw error;
  }
}
