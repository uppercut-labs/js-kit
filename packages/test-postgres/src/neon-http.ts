import type { CustomTypesConfig, FieldDef, Pool, PoolClient, QueryArrayConfig, QueryArrayResult } from "pg";
import type { TestDatabase } from "./test-postgres.js";

/** One query as Neon's driver sends it: every value is already Postgres text. */
type NeonQuery = {
  readonly query: string;
  readonly params: readonly (string | null)[];
};

type NeonResult = {
  readonly fields: readonly FieldDef[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly command: string;
  readonly rowCount: number | null;
  readonly rowAsArray: true;
};

export type NeonFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Picks the database for a connection string's host, for tests in which several databases sit behind one address. */
export type PickDatabase = (host: string) => TestDatabase | Promise<TestDatabase>;

const ERROR_FIELDS: readonly string[] = [
  "severity",
  "code",
  "detail",
  "hint",
  "position",
  "internalPosition",
  "internalQuery",
  "where",
  "schema",
  "table",
  "column",
  "dataType",
  "constraint",
  "file",
  "line",
  "routine",
];

const ISOLATION_LEVELS: ReadonlyMap<string, string> = new Map([
  ["ReadUncommitted", "read uncommitted"],
  ["ReadCommitted", "read committed"],
  ["RepeatableRead", "repeatable read"],
  ["Serializable", "serializable"],
]);

// Neon answers with the text Postgres wrote, and the driver turns it into values.
const AS_TEXT: CustomTypesConfig = { getTypeParser: (): ((value: string) => string) => (value: string): string => value };

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function isNeonQuery(value: unknown): value is NeonQuery {
  return (
    typeof value === "object" &&
    value !== null &&
    "query" in value &&
    typeof value.query === "string" &&
    "params" in value &&
    Array.isArray(value.params) &&
    value.params.every((param: unknown): boolean => param === null || typeof param === "string")
  );
}

async function run(client: Pool | PoolClient, { query, params }: NeonQuery): Promise<NeonResult> {
  // Neon prepares every query, so two statements in one query are an error there and have to be one here.
  // node-postgres reads queryMode, and its types leave it out.
  const config: QueryArrayConfig<(string | null)[]> & { readonly queryMode: "extended" } = {
    text: query,
    values: [...params],
    rowMode: "array",
    types: AS_TEXT,
    queryMode: "extended",
  };
  const result: QueryArrayResult<(string | null)[]> = await client.query(config);
  return {
    fields: result.fields.map((field: FieldDef): FieldDef => ({ ...field })),
    rows: result.rows,
    command: result.command,
    rowCount: result.rowCount,
    rowAsArray: true,
  };
}

function beginStatement(headers: Headers): string {
  const level: string | null = headers.get("neon-batch-isolation-level");
  const parts: readonly string[] = [
    "begin",
    level === null ? "" : `isolation level ${ISOLATION_LEVELS.get(level) ?? "read committed"}`,
    headers.get("neon-batch-read-only") === "true" ? "read only" : "",
    headers.get("neon-batch-deferrable") === "true" ? "deferrable" : "",
  ];
  return parts.filter((part: string): boolean => part !== "").join(" ");
}

async function runBatch(pool: Pool, begin: string, queries: readonly NeonQuery[]): Promise<readonly NeonResult[]> {
  let client: PoolClient = await pool.connect();
  try {
    await client.query(begin);
    let results: NeonResult[] = [];
    for (const query of queries) results.push(await run(client, query));
    await client.query("commit");
    return results;
  } catch (error: unknown) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

function databaseError(error: unknown): Response {
  if (!(error instanceof Error) || !("code" in error) || !("severity" in error)) throw error;
  const known: readonly [string, unknown][] = Object.entries(error).filter(([name]: [string, unknown]): boolean => ERROR_FIELDS.includes(name));
  return reply(400, { message: error.message, ...Object.fromEntries(known) });
}

async function answer(request: Request, pick: PickDatabase): Promise<Response> {
  const connection: string | null = request.headers.get("neon-connection-string");
  if (request.method !== "POST") return reply(405, { message: "Neon takes a POST" });
  if (connection === null || !URL.canParse(connection)) return reply(400, { message: "Neon-Connection-String is missing or is not a URL" });
  const body: unknown = await request.json();
  const batch: unknown = typeof body === "object" && body !== null && "queries" in body ? body.queries : undefined;
  const { pool }: TestDatabase = await pick(new URL(connection).hostname);
  try {
    if (Array.isArray(batch) && batch.every(isNeonQuery)) return reply(200, { results: await runBatch(pool, beginStatement(request.headers), batch) });
    if (isNeonQuery(body)) return reply(200, await run(pool, body));
  } catch (error: unknown) {
    return databaseError(error);
  }
  return reply(400, { message: "The body is not a query of the form { query, params } or { queries }" });
}

/**
 * Answers Neon's HTTP endpoint from a test database, so the unmodified `neon()` driver runs against real Postgres.
 * Set it as `neonConfig.fetchFunction`, or pass it the Requests that a Worker under test sends out.
 */
export function neonFetch(database: TestDatabase | PickDatabase): NeonFetch {
  const pick: PickDatabase = typeof database === "function" ? database : (): TestDatabase => database;
  return (input: string | URL | Request, init?: RequestInit): Promise<Response> => answer(new Request(input, init), pick);
}
