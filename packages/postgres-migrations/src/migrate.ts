import { inLockedSession, inLockedTransaction } from "./lock.js";
import type { LockPlace } from "./lock.js";
import { MigrationError } from "./migration-error.js";
import type { ConcurrentIndex, Migration, SeparatePlan } from "./migration.js";
import { createTable, findTable, keepChecksums, labelOf, readRecord, recordMigration, tablesBeside } from "./record-table.js";
import type { KeyForm, RecordState, TableAddress } from "./record-table.js";
import type { SqlClient, SqlRow } from "./sql-client.js";

const DEFAULT_WAIT_MS: number = 60_000;

export type StatusOptions = {
  /** The record table, as `name` or `schema.name`. `schema_migrations` unless given. */
  readonly table?: string;
};

export type MigrateOptions = StatusOptions & {
  /** How long to wait for another runner to finish. 60 seconds unless given. */
  readonly waitMs?: number;
  /** Called after each file is applied and recorded. */
  readonly onApplied?: (fileName: string) => void;
};

export type BaselineOptions = StatusOptions & {
  /** The last file that the database already has, by name or number, or `none` for an empty record. */
  readonly through: string;
  readonly waitMs?: number;
};

export type MigrationStatus = {
  readonly applied: readonly string[];
  readonly pending: readonly string[];
  /** Applied by a runner that kept no checksum. `migrate` keeps one from the file as it is now. */
  readonly withoutChecksum: readonly string[];
};

export type MigrateResult = {
  /** The files this run applied, in order. */
  readonly applied: readonly string[];
};

type AppliedStep = {
  readonly kind: "applied";
  readonly fileName: string;
};

type SeparateStep = {
  readonly kind: "separate";
  readonly migration: Migration;
  readonly plan: SeparatePlan;
};

type FinishedStep = {
  readonly kind: "finished";
};

type Step = AppliedStep | SeparateStep | FinishedStep;

function assertNever(value: never): never {
  throw new Error("Unexpected step");
}

function namesOf(migrations: readonly Migration[]): readonly string[] {
  return migrations.map((migration: Migration): string => migration.fileName);
}

function requireMigrations(migrations: readonly Migration[]): void {
  if (migrations.length === 0) throw new MigrationError("bad-file", "There are no migration files to apply");
}

/**
 * A database with tables and no record was filled some other way. Running the first file against it would fail,
 * or worse, half succeed.
 */
async function refuseUnrecorded(client: SqlClient, address: TableAddress, state: RecordState): Promise<void> {
  if (state.layout !== undefined) return;
  const tables: readonly string[] = await tablesBeside(client, address);
  if (tables.length === 0) return;
  throw new MigrationError(
    "no-record",
    `There is no ${address.sql}, but the schema has tables (${tables.slice(0, 5).join(", ")}). ` +
      "Say which files it already has with baseline, or name the right record table",
  );
}

async function lockPlace(client: SqlClient, table: string | undefined, waitMs: number | undefined): Promise<LockPlace> {
  const { rows }: { readonly rows: readonly SqlRow[] } = await client.query("select current_setting('search_path') as path", []);
  return { address: await findTable(client, table), waitMs: waitMs ?? DEFAULT_WAIT_MS, searchPath: String(rows[0]?.["path"]) };
}

function failure(migration: Migration, outcome: string, error: unknown): MigrationError {
  const reason: string = error instanceof Error ? error.message : String(error);
  return new MigrationError("failed", `${migration.fileName} failed ${outcome}: ${reason}`, migration.fileName, error);
}

/** Applies the next pending file in one transaction with its record, or says that it has to run without one. */
async function nextStep(client: SqlClient, place: LockPlace, migrations: readonly Migration[]): Promise<Step> {
  return inLockedTransaction(client, place, async (): Promise<Step> => {
    const state: RecordState = await readRecord(client, place.address, migrations);
    await refuseUnrecorded(client, place.address, state);
    await keepChecksums(client, place.address, state);
    const migration: Migration | undefined = state.pending[0];
    if (migration === undefined) return { kind: "finished" };
    if (migration.plan.kind === "separate") return { kind: "separate", migration, plan: migration.plan };
    try {
      await client.exec(migration.plan.sql);
      // A deferred constraint would otherwise fail at the commit, where nothing says which file it was.
      await client.exec("set constraints all immediate");
      await recordMigration(client, place.address, migration, state.keyForm);
    } catch (error: unknown) {
      throw failure(migration, "and was rolled back", error);
    }
    return { kind: "applied", fileName: migration.fileName };
  });
}

/** An interrupted CREATE INDEX CONCURRENTLY leaves an index that IF NOT EXISTS would take for a finished one. */
async function dropBrokenIndexes(client: SqlClient, indexes: readonly ConcurrentIndex[]): Promise<void> {
  for (const index of indexes) {
    const { rows }: { readonly rows: readonly SqlRow[] } = await client.query(
      `select format('%I.%I', n.nspname, c.relname) as name from pg_catalog.pg_index i
       join pg_catalog.pg_class c on c.oid = i.indexrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace
       where i.indrelid = to_regclass($1) and c.relname = $2 and not i.indisvalid`,
      [index.table, index.indexName],
    );
    for (const row of rows) await client.exec(`drop index concurrently if exists ${String(row["name"])}`);
  }
}

/** Runs a no-transaction file. Another runner may have done it since `nextStep` looked, so it looks again. */
async function applySeparately(client: SqlClient, place: LockPlace, migrations: readonly Migration[], step: SeparateStep): Promise<boolean> {
  return inLockedSession(client, place, async (): Promise<boolean> => {
    const state: RecordState = await readRecord(client, place.address, migrations);
    if (state.pending[0] !== step.migration) return false;
    const keyForm: KeyForm | undefined = state.keyForm;
    try {
      await dropBrokenIndexes(client, step.plan.concurrentIndexes);
      for (const statement of step.plan.statements) await client.exec(statement);
    } catch (error: unknown) {
      throw failure(step.migration, "outside a transaction, so what ran before the error stays, and the next run starts the file again", error);
    }
    await recordMigration(client, place.address, step.migration, keyForm);
    return true;
  });
}

async function applyPending(client: SqlClient, migrations: readonly Migration[], options: MigrateOptions): Promise<MigrateResult> {
  const place: LockPlace = await lockPlace(client, options.table, options.waitMs);
  let applied: string[] = [];

  function report(fileName: string): void {
    applied.push(fileName);
    options.onApplied?.(fileName);
  }

  for (;;) {
    const step: Step = await nextStep(client, place, migrations);
    switch (step.kind) {
      case "applied":
        report(step.fileName);
        break;
      case "separate":
        if (await applySeparately(client, place, migrations, step)) report(step.migration.fileName);
        break;
      case "finished":
        return { applied };
      default:
        return assertNever(step);
    }
  }
}

// Two runs over one connection would share its lock and its transaction, so the second waits for the first.
let runs: WeakMap<SqlClient, Promise<unknown>> = new WeakMap();

function afterOtherRuns<Result>(client: SqlClient, work: () => Promise<Result>): Promise<Result> {
  const previous: Promise<unknown> = runs.get(client) ?? Promise.resolve();
  const run: Promise<Result> = previous.then(work, work);
  runs.set(client, run);
  return run;
}

/**
 * Applies every file the database does not have, in order, each once. A file and its record go in together or
 * not at all. Two runners can start at the same time: a lock lets one apply a file while the other waits.
 * Refuses when an applied file was edited or is gone, and when the database has tables but no record.
 */
export async function migrate(client: SqlClient, migrations: readonly Migration[], options: MigrateOptions = {}): Promise<MigrateResult> {
  requireMigrations(migrations);
  return afterOtherRuns(client, (): Promise<MigrateResult> => applyPending(client, migrations, options));
}

/** Says what is applied and what is pending, with the same refusals as `migrate`. Changes nothing. */
export async function migrationStatus(client: SqlClient, migrations: readonly Migration[], options: StatusOptions = {}): Promise<MigrationStatus> {
  requireMigrations(migrations);
  return afterOtherRuns(client, async (): Promise<MigrationStatus> => {
    const address: TableAddress = await findTable(client, options.table);
    const state: RecordState = await readRecord(client, address, migrations);
    await refuseUnrecorded(client, address, state);
    return { applied: namesOf(state.applied), pending: namesOf(state.pending), withoutChecksum: namesOf(state.withoutChecksum) };
  });
}

function filesThrough(migrations: readonly Migration[], through: string): readonly Migration[] {
  if (through === "none") return [];
  const last: number = migrations.findIndex((migration: Migration): boolean => [migration.fileName, labelOf(migration), migration.version].includes(through));
  if (last === -1) throw new MigrationError("bad-file", `There is no migration ${through}`);
  return migrations.slice(0, last + 1);
}

/**
 * Records files as applied without running them, for a database that was filled before it had a record.
 * Refuses a database that already has rows in its record.
 */
export async function baseline(client: SqlClient, migrations: readonly Migration[], options: BaselineOptions): Promise<MigrateResult> {
  requireMigrations(migrations);
  const files: readonly Migration[] = filesThrough(migrations, options.through);
  return afterOtherRuns(client, async (): Promise<MigrateResult> => {
    const place: LockPlace = await lockPlace(client, options.table, options.waitMs);
    return inLockedTransaction(client, place, async (): Promise<MigrateResult> => {
      const state: RecordState = await readRecord(client, place.address, migrations);
      if (state.applied.length > 0) throw new MigrationError("no-record", `${place.address.sql} already says what is applied`);
      if (state.layout === undefined) await createTable(client, place.address);
      for (const migration of files) await recordMigration(client, place.address, migration, state.keyForm);
      return { applied: namesOf(files) };
    });
  });
}
