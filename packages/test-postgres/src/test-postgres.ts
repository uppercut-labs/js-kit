import { randomBytes } from "node:crypto";
import type { Extensions } from "@electric-sql/pglite";
import pg from "pg";
import type { Engine, EngineKind } from "./engine.js";
import { assertTestServer } from "./guard.js";
import type { GuardOptions } from "./guard.js";
import { loadPglite, startPglite } from "./pglite-engine.js";
import { findPostgres, onServer, startServer } from "./server-engine.js";

export type TestDatabase = {
  /** Its address, for code that makes its own connection. */
  readonly url: string;
  /** A real node-postgres pool on it. */
  readonly pool: pg.Pool;
  /** Ends the pool and removes the database. */
  close(): Promise<void>;
};

/** Fills the first database. Every database a test gets is a copy of that one. */
export type Setup = (database: TestDatabase) => Promise<void>;

export type TestPostgresOptions = GuardOptions & {
  /**
   * `server` starts the Postgres installed here, `pglite` runs PGlite, `url` uses the server in `url`. Left out, the
   * first of these that is there: `url`, an installed Postgres, PGlite.
   */
  readonly engine?: EngineKind;
  /** A server where new databases may be made. An empty string counts as not given, so an unset variable can be passed on. */
  readonly url?: string | undefined;
  readonly setup?: Setup;
  /** PGlite extensions by name. A server has whatever is installed on it. */
  readonly extensions?: Extensions;
};

export type TestPostgres = {
  readonly engine: EngineKind;
  /** A new database that holds what `setup` made and nothing of any other test. */
  newDatabase(): Promise<TestDatabase>;
  /** Removes every database and stops whatever was started. */
  stop(): Promise<void>;
};

async function engineFor(options: TestPostgresOptions): Promise<Engine> {
  const url: string = options.url ?? "";
  if (options.engine === "url" || (options.engine === undefined && url !== "")) {
    if (url === "") throw new Error("The url engine needs the address of a test server");
    assertTestServer(url, options);
    return onServer("url", url, async (): Promise<void> => undefined);
  }
  const bin: string | undefined = options.engine === "pglite" ? undefined : findPostgres();
  if (bin !== undefined) return startServer(bin);
  if (options.engine === "server") throw new Error("There is no Postgres here. Install it, or name the folder with initdb in PG_BIN");
  const modules: Awaited<ReturnType<typeof loadPglite>> = await loadPglite();
  if (modules !== undefined) return startPglite(modules, options.extensions ?? {});
  throw new Error("There is nothing to test on. Install Postgres, or add @electric-sql/pglite and @electric-sql/pglite-socket to the project, or give a url");
}

function openPool(url: string): pg.Pool {
  let pool: pg.Pool = new pg.Pool({ connectionString: url });
  // An idle connection that ends with its server is no news to a test that is over.
  pool.on("error", (): void => undefined);
  return pool;
}

/** Starts a throwaway Postgres. Call `stop` when the tests are done; an ending process stops it as well. */
export async function startTestPostgres(options: TestPostgresOptions = {}): Promise<TestPostgres> {
  let engine: Engine = await engineFor(options);
  let open: Map<string, TestDatabase> = new Map();
  const run: string = `test_${randomBytes(6).toString("hex")}`;
  let made: number = 0;

  async function makeDatabase(name: string, template: string | undefined): Promise<TestDatabase> {
    const url: string = await engine.create(name, template);
    let pool: pg.Pool = openPool(url);
    let database: TestDatabase = {
      url,
      pool,
      async close(): Promise<void> {
        if (!open.delete(name)) return;
        await pool.end();
        await engine.drop(name);
      },
    };
    open.set(name, database);
    return database;
  }

  async function stop(): Promise<void> {
    for (const database of [...open.values()]) await database.close();
    if (template !== undefined) await engine.drop(template);
    await engine.stop();
  }

  let template: string | undefined;
  if (options.setup !== undefined) {
    template = `${run}_setup`;
    try {
      const database: TestDatabase = await makeDatabase(template, undefined);
      await options.setup(database);
      // Postgres copies a database only while nobody is connected to it.
      await database.pool.end();
      open.delete(template);
    } catch (error: unknown) {
      await stop();
      throw error;
    }
  }

  return {
    engine: engine.kind,
    newDatabase(): Promise<TestDatabase> {
      made += 1;
      return makeDatabase(`${run}_${String(made)}`, template);
    },
    stop,
  };
}
