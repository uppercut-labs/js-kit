// Real databases for the tests: Postgres compiled to WebAssembly (PGlite), a Postgres server when
// TEST_DATABASE_URL names one, and Cloudflare D1 inside workerd.

import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Miniflare } from "miniflare";
import pg from "pg";
import { createSqlTokenStore, type ApiTokenStore, type SqlParameter, type SqlQuery, type SqlRow } from "../src/index.js";

export type TestDatabase = {
  readonly store: ApiTokenStore;
  readonly query: SqlQuery;
  readonly close: () => Promise<void>;
};

export type DatabaseChoice = {
  readonly name: string;
  readonly open: () => Promise<TestDatabase>;
};

function schema(file: "postgres.sql" | "sqlite.sql"): string {
  return readFileSync(new URL(`../sql/${file}`, import.meta.url), "utf8");
}

async function openPglite(): Promise<TestDatabase> {
  const database: PGlite = new PGlite();
  await database.exec(schema("postgres.sql"));
  const query: SqlQuery = async (text: string, parameters: readonly SqlParameter[]): Promise<readonly SqlRow[]> =>
    (await database.query<SqlRow>(text, [...parameters])).rows;
  return {
    store: createSqlTokenStore({ dialect: "postgres", query }),
    query,
    close: async (): Promise<void> => database.close(),
  };
}

/** Works in a schema of its own, which also tries a table name with a schema in front. */
async function openPostgres(url: string): Promise<TestDatabase> {
  const client: pg.Client = new pg.Client({ connectionString: url });
  await client.connect();
  const name: string = `api_tokens_test_${crypto.randomUUID().slice(0, 8)}`;
  await client.query(`CREATE SCHEMA ${name}; SET search_path TO ${name}; ${schema("postgres.sql")}; SET search_path TO public`);
  const query: SqlQuery = async (text: string, parameters: readonly SqlParameter[]): Promise<readonly SqlRow[]> =>
    (await client.query<SqlRow>(text, [...parameters])).rows;
  return {
    store: createSqlTokenStore({ dialect: "postgres", query, table: `${name}.api_tokens` }),
    query: async (text: string, parameters: readonly SqlParameter[]): Promise<readonly SqlRow[]> =>
      query(text.replace("api_tokens", `${name}.api_tokens`), parameters),
    close: async (): Promise<void> => {
      await client.query(`DROP SCHEMA ${name} CASCADE`);
      await client.end();
    },
  };
}

type D1Database = Awaited<ReturnType<Miniflare["getD1Database"]>>;
type D1Statement = ReturnType<D1Database["prepare"]>;

async function openD1(): Promise<TestDatabase> {
  const miniflare: Miniflare = new Miniflare({
    compatibilityDate: "2026-01-01",
    modules: true,
    script: "export default {}",
    d1Databases: ["DB"],
  });
  const database: D1Database = await miniflare.getD1Database("DB");
  const statements: readonly string[] = schema("sqlite.sql")
    .replaceAll(/^--.*$/gm, "")
    .split(";")
    .filter((statement: string): boolean => statement.trim() !== "");
  await database.batch(statements.map((statement: string): D1Statement => database.prepare(statement)));
  const query: SqlQuery = async (text: string, parameters: readonly SqlParameter[]): Promise<readonly SqlRow[]> =>
    (await database.prepare(text).bind(...parameters).all<SqlRow>()).results;
  return {
    store: createSqlTokenStore({ dialect: "sqlite", query }),
    query,
    close: async (): Promise<void> => miniflare.dispose(),
  };
}

const serverUrl: string | undefined = process.env["TEST_DATABASE_URL"];

export const DATABASES: readonly DatabaseChoice[] = [
  { name: "Postgres (PGlite)", open: openPglite },
  { name: "Cloudflare D1", open: openD1 },
  ...(serverUrl === undefined
    ? []
    : [{ name: "a Postgres server", open: async (): Promise<TestDatabase> => openPostgres(serverUrl) }]),
];
