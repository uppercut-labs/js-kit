/** What this package uses of a database. node:sqlite's DatabaseSync and a better-sqlite3 Database both fit. */
export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
}

export interface SqliteStatement {
  all(): unknown[];
}

/** A step written as code, for a change that SQL alone cannot make. It must not be async, and must not begin or commit. */
export type StepFunction<Database extends SqliteDatabase> = (database: Database) => void;

/** One schema change. Its place in the list is its version: the first step makes version 1. */
export type Step<Database extends SqliteDatabase> = string | StepFunction<Database>;

export type Ladder<Database extends SqliteDatabase> = {
  /** Append only. A released step is never edited, moved or taken out. */
  readonly steps: readonly Step<Database>[];
  /** Marks the file as this app's through `PRAGMA application_id`. Any positive 32-bit number, the same for ever. */
  readonly applicationId?: number;
  /**
   * Asked about a file that has tables and nothing that says whose it is. Answer the version its schema really is
   * at, which can be 0, or undefined when it is not this app's file.
   */
  readonly recognize?: (database: Database, userVersion: number) => number | undefined;
};

export type FreshSchema = {
  readonly kind: "fresh";
  readonly version: 0;
};

export type CurrentSchema = {
  readonly kind: "current";
  readonly version: number;
};

export type BehindSchema = {
  readonly kind: "behind";
  readonly version: number;
};

/** An empty file, a file at the newest version, or one that has steps to climb. */
export type SchemaState = FreshSchema | CurrentSchema | BehindSchema;

export type Climb = {
  readonly from: number;
  readonly to: number;
};

export type SchemaErrorCode =
  /** The ladder itself is wrong. */
  | "bad-ladder"
  /** The file belongs to a newer build. */
  | "newer"
  /** The file is another app's, or nothing shows that it is this one's. */
  | "not-ours"
  /** A step failed. The file is as it was. */
  | "step-failed"
  /** The steps left rows that point at nothing. The file is as it was. */
  | "broken-references";

export class SchemaError extends Error {
  readonly code: SchemaErrorCode;

  constructor(code: SchemaErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "SchemaError";
    this.code = code;
  }
}

const MAX_APPLICATION_ID: number = 0x7fff_ffff;

function readNumber(database: SqliteDatabase, sql: string): number {
  const row: unknown = database.prepare(sql).all()[0];
  const value: unknown = typeof row === "object" && row !== null ? Object.values(row)[0] : undefined;
  if (typeof value !== "number" && typeof value !== "bigint") throw new TypeError(`${sql} gave no number`);
  return Number(value);
}

function requireLadder<Database extends SqliteDatabase>({ steps, applicationId }: Ladder<Database>): void {
  if (steps.length === 0) throw new SchemaError("bad-ladder", "The ladder has no steps");
  const isUsableId: boolean = applicationId === undefined || (Number.isInteger(applicationId) && applicationId > 0 && applicationId <= MAX_APPLICATION_ID);
  if (!isUsableId) throw new SchemaError("bad-ladder", "applicationId must be a whole number from 1 to 2147483647");
}

/**
 * Says where a file stands and changes nothing. Throws for a file from a newer build and for one that is not this
 * app's. Call it before `climbSchema` to make a backup when the answer is `behind`.
 */
export function inspectSchema<Database extends SqliteDatabase>(database: Database, ladder: Ladder<Database>): SchemaState {
  requireLadder(ladder);
  const newest: number = ladder.steps.length;
  const fileId: number = readNumber(database, "pragma application_id");
  const userVersion: number = readNumber(database, "pragma user_version");
  const isEmpty: boolean = readNumber(database, "select count(*) from sqlite_master") === 0;

  if (fileId === 0 && userVersion === 0 && isEmpty) return { kind: "fresh", version: 0 };
  if (fileId !== 0 && fileId !== ladder.applicationId) {
    throw new SchemaError("not-ours", `This file belongs to another app (application_id ${String(fileId)}). It was not changed`);
  }
  const isMarked: boolean = fileId !== 0 || (ladder.applicationId === undefined && userVersion !== 0);
  const version: number | undefined = isMarked ? userVersion : ladder.recognize?.(database, userVersion);
  if (version === undefined || !Number.isInteger(version) || version < 0) {
    throw new SchemaError("not-ours", "This file has tables, and nothing shows that they are this app's. It was not changed");
  }
  if (version > newest) {
    throw new SchemaError("newer", `This file is from a newer build (schema ${String(version)}, and this build knows ${String(newest)}). It was not changed`);
  }
  return { kind: version === newest && isMarked ? "current" : "behind", version };
}

function runStep<Database extends SqliteDatabase>(database: Database, step: Step<Database>, version: number): void {
  try {
    if (typeof step === "string") {
      database.exec(step);
    } else {
      const answer: unknown = step(database);
      if (answer instanceof Promise) {
        // The transaction is over before it settles, so how it ends does not matter any more.
        answer.catch((): void => undefined);
        throw new TypeError("a step must not be async");
      }
    }
  } catch (error: unknown) {
    throw new SchemaError("step-failed", `Schema step ${String(version)} failed: ${error instanceof Error ? error.message : String(error)}`, error);
  }
  if (!isInTransaction(database)) throw new SchemaError("step-failed", `Schema step ${String(version)} ended the transaction. Leave BEGIN and COMMIT out of the steps`);
}

/** SQLite refuses a BEGIN inside a transaction, which every driver passes on in the same way. */
function isInTransaction(database: SqliteDatabase): boolean {
  try {
    database.exec("begin");
  } catch {
    return true;
  }
  database.exec("rollback");
  return false;
}

function refuseBrokenReferences(database: SqliteDatabase): void {
  const broken: unknown = database.prepare("pragma foreign_key_check").all()[0];
  if (broken === undefined) return;
  const table: string = typeof broken === "object" && broken !== null && "table" in broken ? String(broken.table) : "a table";
  throw new SchemaError("broken-references", `The schema steps left rows in ${table} that point at rows that are not there`);
}

function climbLocked<Database extends SqliteDatabase>(database: Database, ladder: Ladder<Database>): Climb {
  // Looked at again under the lock, because another process may have climbed since.
  const state: SchemaState = inspectSchema(database, ladder);
  const newest: number = ladder.steps.length;
  if (state.kind === "current") return { from: newest, to: newest };
  ladder.steps.slice(state.version).forEach((step: Step<Database>, index: number): void => runStep(database, step, state.version + index + 1));
  refuseBrokenReferences(database);
  database.exec(`pragma user_version = ${String(newest)}`);
  if (ladder.applicationId !== undefined) database.exec(`pragma application_id = ${String(ladder.applicationId)}`);
  return { from: state.version, to: newest };
}

/** Undoes the work, unless SQLite already has. An error here would hide the one that matters. */
function rollBack(database: SqliteDatabase): void {
  try {
    database.exec("rollback");
  } catch {
    // There was no transaction left to undo.
  }
}

/**
 * Brings the file to the newest version. Every step runs in one transaction that holds the write lock, so the file
 * ends up at the newest version or exactly as it was. Foreign keys are not enforced while the steps run, which is
 * what lets one rebuild a table, and every reference is checked before the commit.
 */
export function climbSchema<Database extends SqliteDatabase>(database: Database, ladder: Ladder<Database>): Climb {
  if (inspectSchema(database, ladder).kind === "current") return { from: ladder.steps.length, to: ladder.steps.length };
  const hadForeignKeys: boolean = readNumber(database, "pragma foreign_keys") === 1;
  database.exec("pragma foreign_keys = off");
  try {
    database.exec("begin immediate");
    try {
      const climb: Climb = climbLocked(database, ladder);
      database.exec("commit");
      return climb;
    } catch (error: unknown) {
      rollBack(database);
      throw error;
    }
  } finally {
    if (hadForeignKeys) database.exec("pragma foreign_keys = on");
  }
}
