import { MigrationError } from "./migration-error.js";
import type { TableAddress } from "./record-table.js";
import type { SqlClient, SqlRow } from "./sql-client.js";

const POLL_MS: number = 100;

export type LockPlace = {
  readonly address: TableAddress;
  readonly waitMs: number;
  /** Set again at the start of each piece of work, because a migration may change it for the whole session. */
  readonly searchPath: string;
};

type LockedPid = {
  readonly pid: string;
};

/**
 * Asks for the lock again and again instead of waiting inside Postgres. A waiting statement would hold a
 * snapshot, and CREATE INDEX CONCURRENTLY in the runner that has the lock would wait for that snapshot: a deadlock.
 */
async function takeLock(place: LockPlace, attempt: () => Promise<LockedPid | undefined>): Promise<LockedPid> {
  const deadline: number = Date.now() + place.waitMs;
  for (;;) {
    const locked: LockedPid | undefined = await attempt();
    if (locked !== undefined) return locked;
    if (Date.now() >= deadline) {
      throw new MigrationError("locked", `Another runner has held the lock on ${place.address.sql} for more than ${String(place.waitMs)} ms`);
    }
    await new Promise<void>((resolve: () => void): unknown => setTimeout(resolve, POLL_MS));
  }
}

async function tryLock(client: SqlClient, lockFunction: string, place: LockPlace): Promise<LockedPid | undefined> {
  const { rows }: { readonly rows: readonly SqlRow[] } = await client.query(
    `select ${lockFunction}(hashtextextended($1, 0)) as locked, pg_backend_pid()::text as pid`,
    [`postgres-migrations ${place.address.sql}`],
  );
  return rows[0]?.["locked"] === true ? { pid: String(rows[0]["pid"]) } : undefined;
}

/** Rolls back without hiding the error that made it necessary: a lost connection cannot roll back, and has no need to. */
async function rollBack(client: SqlClient): Promise<void> {
  try {
    await client.exec("rollback");
  } catch {
    // Postgres rolls back by itself when the connection ends.
  }
}

/** Runs `work` in a transaction that holds the lock. The lock ends with the transaction, whatever happens. */
export async function inLockedTransaction<Result>(client: SqlClient, place: LockPlace, work: () => Promise<Result>): Promise<Result> {
  await takeLock(place, async (): Promise<LockedPid | undefined> => {
    await client.exec("begin");
    try {
      const locked: LockedPid | undefined = await tryLock(client, "pg_try_advisory_xact_lock", place);
      if (locked === undefined) await client.exec("rollback");
      return locked;
    } catch (error: unknown) {
      await rollBack(client);
      throw error;
    }
  });
  try {
    await client.query("select set_config('search_path', $1, true)", [place.searchPath]);
    const result: Result = await work();
    await client.exec("commit");
    return result;
  } catch (error: unknown) {
    await rollBack(client);
    throw error;
  }
}

/** Runs `work` with the lock held by the connection and no transaction open. Needs a connection that stays the same. */
export async function inLockedSession<Result>(client: SqlClient, place: LockPlace, work: () => Promise<Result>): Promise<Result> {
  const { pid }: LockedPid = await takeLock(
    place,
    (): Promise<LockedPid | undefined> => tryLock(client, "pg_try_advisory_lock", place),
  );
  const { rows }: { readonly rows: readonly SqlRow[] } = await client.query("select pg_backend_pid()::text as pid", []);
  if (rows[0]?.["pid"] !== pid) {
    throw new MigrationError("pooled", "This connection goes through a transaction pooler. A no-transaction migration needs a direct one");
  }
  try {
    await client.query("select set_config('search_path', $1, false)", [place.searchPath]);
    return await work();
  } finally {
    try {
      await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", [`postgres-migrations ${place.address.sql}`]);
    } catch {
      // The lock ends with the connection when it is already lost.
    }
  }
}
