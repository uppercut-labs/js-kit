export type SqlRow = Readonly<Record<string, unknown>>;

export type SqlRows = {
  readonly rows: readonly SqlRow[];
};

/** One connection, held for the whole run. A pool's own `query` is not one: it can switch connections. */
export interface SqlClient {
  /** Runs one statement with `$1` parameters. */
  query(text: string, parameters: readonly unknown[]): Promise<SqlRows>;
  /** Runs a script of one or more statements. */
  exec(text: string): Promise<void>;
}

/** What this package uses of a `pg` or `@neondatabase/serverless` Client, or of a client from their Pool. */
export interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<unknown>;
}

export interface PgPoolClientLike extends PgClientLike {
  release(destroy?: boolean): void;
}

export interface PgPoolLike {
  connect(): Promise<PgPoolClientLike>;
}

/** What this package uses of a PGlite database. */
export interface PgliteLike {
  query(text: string, parameters?: unknown[]): Promise<SqlRows>;
  exec(text: string): Promise<unknown>;
}

// The same connection always gets the same SqlClient, so two runs over it wait for each other.
let clients: WeakMap<object, SqlClient> = new WeakMap();

function remembered(connection: object, make: () => SqlClient): SqlClient {
  const known: SqlClient | undefined = clients.get(connection);
  if (known !== undefined) return known;
  let client: SqlClient = make();
  clients.set(connection, client);
  return client;
}

function rowsOf(result: unknown): SqlRows {
  if (typeof result === "object" && result !== null && "rows" in result && Array.isArray(result.rows)) {
    return { rows: result.rows as readonly SqlRow[] };
  }
  throw new TypeError("The client answered a query without rows");
}

/** A connected `pg` or Neon client. Refuses a pool; use `withPoolClient` for one. */
export function fromPg(client: PgClientLike): SqlClient {
  if ("totalCount" in client || "idleCount" in client) {
    throw new TypeError("fromPg needs one connected client. For a pool, use withPoolClient");
  }
  return remembered(
    client,
    (): SqlClient => ({
      async query(text: string, parameters: readonly unknown[]): Promise<SqlRows> {
        return rowsOf(await client.query(text, [...parameters]));
      },
      async exec(text: string): Promise<void> {
        await client.query(text);
      },
    }),
  );
}

export function fromPglite(database: PgliteLike): SqlClient {
  return remembered(
    database,
    (): SqlClient => ({
      async query(text: string, parameters: readonly unknown[]): Promise<SqlRows> {
        return rowsOf(await database.query(text, [...parameters]));
      },
      async exec(text: string): Promise<void> {
        await database.exec(text);
      },
    }),
  );
}

/**
 * Takes one client from a `pg` or Neon pool for the whole of `work`. After a failure the connection is closed
 * and not given back, because it may still hold a lock or an open transaction.
 */
export async function withPoolClient<Result>(pool: PgPoolLike, work: (client: SqlClient) => Promise<Result>): Promise<Result> {
  let client: PgPoolClientLike = await pool.connect();
  let hasFailed: boolean = true;
  try {
    const result: Result = await work(fromPg(client));
    hasFailed = false;
    return result;
  } finally {
    client.release(hasFailed);
  }
}
