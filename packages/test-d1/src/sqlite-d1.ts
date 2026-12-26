import type { DatabaseSync, SQLOutputValue, StatementSync } from "node:sqlite";
import type { D1Database, D1DatabaseSession, D1ExecResult, D1Meta, D1PreparedStatement, D1Result } from "@cloudflare/workers-types";
import { d1Error, sqliteError } from "./d1-error.js";
import { splitStatements } from "./statements.js";
import type { Statement } from "./statements.js";

const MAX_PARAMETERS: number = 100;
const MAX_STATEMENT_BYTES: number = 100_000;

const TRANSACTION_WORDS: readonly string[] = ["begin", "commit", "end", "rollback", "savepoint", "release"];
const REFUSED_WORDS: readonly string[] = ["attach", "detach"];
const REFUSED_FUNCTIONS: readonly string[] = ["sqlite_version", "sqlite_source_id"];

// The pragmas workerd lets through. Every other one is refused there, user_version included.
const ALLOWED_PRAGMAS: readonly string[] = [
  "case_sensitive_like",
  "defer_foreign_keys",
  "foreign_key_check",
  "foreign_key_list",
  "foreign_keys",
  "ignore_check_constraints",
  "index_info",
  "index_list",
  "index_xinfo",
  "legacy_alter_table",
  "optimize",
  "page_size",
  "quick_check",
  "recursive_triggers",
  "reverse_unordered_selects",
  "table_info",
  "table_list",
  "table_xinfo",
];

type StoredValue = null | number | string | Uint8Array;

type Bound = {
  readonly sql: string;
  readonly values: readonly StoredValue[];
};

type Outcome = {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly meta: D1Meta & Record<string, unknown>;
};

type Totals = {
  readonly changes: number;
  readonly schemaVersion: number;
};

function unsupported(value: unknown): Error {
  const reason: string = `Type '${typeof value}' not supported for value '${String(value)}'`;
  return new Error(`D1_TYPE_ERROR: ${reason}`, { cause: new Error(reason) });
}

/** Turns a bound value into what D1 stores for it, and refuses the same types. */
function storedValue(value: unknown): StoredValue {
  if (value === null) return null;
  if (typeof value === "string") return value.toWellFormed();
  if (typeof value === "boolean") return value ? 1 : 0;
  // The binding sends JSON, which has no NaN and no infinity.
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  const isByteList: boolean = Array.isArray(value) && value.every((byte: unknown): boolean => typeof byte === "number" && Number.isInteger(byte) && byte >= 0 && byte < 256);
  if (Array.isArray(value) && isByteList) return Uint8Array.from(value as readonly number[]);
  throw unsupported(value);
}

/** Turns a stored value into what D1 answers: numbers for every integer, and an array of numbers for a blob. */
function answeredValue(value: SQLOutputValue): unknown {
  if (typeof value === "bigint") return Number(value);
  return value instanceof Uint8Array ? [...value] : value;
}

function refuseWhatD1Refuses(statement: Statement): void {
  const [first, second]: readonly string[] = statement.words;
  if (TRANSACTION_WORDS.includes(first ?? "")) {
    throw d1Error("To execute a transaction, use batch() instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements");
  }
  const isTemporary: boolean = first === "create" && ["temp", "temporary"].includes(second ?? "");
  const pragma: string | undefined = first === "pragma" ? statement.words.slice(1).find((word: string): boolean => word !== "main") : undefined;
  if (isTemporary || REFUSED_WORDS.includes(first ?? "") || (first === "pragma" && !ALLOWED_PRAGMAS.includes(pragma ?? ""))) {
    throw d1Error("not authorized: SQLITE_AUTH");
  }
  const called: string | undefined = REFUSED_FUNCTIONS.find((name: string): boolean => statement.words.includes(name));
  if (called !== undefined) throw d1Error(`not authorized to use function: ${called}: SQLITE_ERROR`);
}

function parsed({ sql, values }: Bound): readonly Statement[] {
  if (Buffer.byteLength(sql) > MAX_STATEMENT_BYTES) throw d1Error("statement too long: SQLITE_TOOBIG");
  const statements: readonly Statement[] = splitStatements(sql);
  const last: Statement | undefined = statements.at(-1);
  if (last === undefined) throw d1Error("No SQL statements detected.");
  if (statements.slice(0, -1).some((statement: Statement): boolean => statement.parameterCount > 0)) {
    throw d1Error("When executing multiple SQL statements in a single call, only the last statement can have parameters.");
  }
  if (last.parameterCount > MAX_PARAMETERS) throw d1Error("too many SQL variables: SQLITE_ERROR");
  if (last.parameterCount !== values.length) throw d1Error("Wrong number of parameter bindings for SQL query.");
  return statements;
}

function readNumber(sqlite: DatabaseSync, sql: string): number {
  const row: Record<string, SQLOutputValue> | undefined = sqlite.prepare(sql).get();
  return Number(Object.values(row ?? {})[0]);
}

function totalsOf(sqlite: DatabaseSync): Totals {
  return { changes: readNumber(sqlite, "select total_changes()"), schemaVersion: readNumber(sqlite, "pragma schema_version") };
}

function metaSince(sqlite: DatabaseSync, before: Totals): D1Meta & Record<string, unknown> {
  const after: Totals = totalsOf(sqlite);
  const changes: number = after.changes - before.changes;
  return {
    served_by: "test-d1",
    served_by_primary: true,
    total_attempts: 1,
    timings: { sql_duration_ms: 0 },
    duration: 0,
    changes,
    last_row_id: readNumber(sqlite, "select last_insert_rowid()"),
    changed_db: changes > 0 || after.schemaVersion !== before.schemaVersion,
    size_after: readNumber(sqlite, "pragma page_count") * readNumber(sqlite, "pragma page_size"),
    // SQLite does not count these, and a number that looks real would pass a test that means something else.
    rows_read: -1,
    rows_written: -1,
  };
}

/** Runs one prepared text, which may hold several statements. The last one gives the rows, as in D1. */
function runBound(sqlite: DatabaseSync, bound: Bound): Outcome {
  const before: Totals = totalsOf(sqlite);
  const statements: readonly Statement[] = parsed(bound);
  let columns: readonly string[] = [];
  let rows: readonly (readonly unknown[])[] = [];
  statements.forEach((statement: Statement, index: number): void => {
    refuseWhatD1Refuses(statement);
    const values: readonly StoredValue[] = index === statements.length - 1 ? bound.values : [];
    try {
      let prepared: StatementSync = sqlite.prepare(statement.text);
      prepared.setReadBigInts(true);
      columns = prepared.columns().map((column: { readonly name: string }): string => column.name);
      rows = [];
      if (columns.length === 0) {
        prepared.run(...values);
        return;
      }
      prepared.setReturnArrays(true);
      // setReturnArrays changes what all() answers, and the types do not say so.
      const answered: readonly (readonly SQLOutputValue[])[] = prepared.all(...values) as unknown as readonly (readonly SQLOutputValue[])[];
      rows = answered.map((row: readonly SQLOutputValue[]): readonly unknown[] => row.map(answeredValue));
    } catch (error: unknown) {
      throw sqliteError(error);
    }
  });
  return { columns, rows, meta: metaSince(sqlite, before) };
}

/** Runs everything in one transaction, without a pause in which another caller could get in between. */
function runTogether(sqlite: DatabaseSync, all: readonly Bound[]): readonly Outcome[] {
  sqlite.exec("begin");
  try {
    const outcomes: readonly Outcome[] = all.map((bound: Bound): Outcome => runBound(sqlite, bound));
    try {
      sqlite.exec("commit");
    } catch (error: unknown) {
      throw sqliteError(error);
    }
    return outcomes;
  } catch (error: unknown) {
    sqlite.exec("rollback");
    throw error;
  }
}

function asResult<Row>(outcome: Outcome): D1Result<Row> {
  const results: Row[] = outcome.rows.map(
    (row: readonly unknown[]): Row => Object.fromEntries(outcome.columns.map((name: string, index: number): [string, unknown] => [name, row[index]])) as Row,
  );
  return { success: true, meta: outcome.meta, results };
}

function notOffered(what: string): Error {
  return new Error(`test-d1 has no ${what} over node:sqlite. Use workerdD1 for a test that needs it`);
}

/** A D1 binding over an in-memory node:sqlite database. */
export function bindSqlite(sqlite: DatabaseSync): D1Database {
  let boundOf: WeakMap<object, Bound> = new WeakMap();

  function runOne(bound: Bound): Outcome {
    const [outcome]: readonly Outcome[] = runTogether(sqlite, [bound]);
    if (outcome === undefined) throw d1Error("No SQL statements detected.");
    return outcome;
  }

  function prepared(bound: Bound): D1PreparedStatement {
    async function all<Row>(): Promise<D1Result<Row>> {
      return asResult<Row>(runOne(bound));
    }

    async function first(column?: string): Promise<unknown> {
      const outcome: Outcome = runOne(bound);
      const row: readonly unknown[] | undefined = outcome.rows[0];
      if (row === undefined) return null;
      if (column === undefined) return asResult<Record<string, unknown>>(outcome).results[0];
      const index: number = outcome.columns.lastIndexOf(column);
      if (index === -1) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`, { cause: new Error("Column not found") });
      return row[index];
    }

    async function raw(options?: { readonly columnNames?: boolean }): Promise<unknown[]> {
      const outcome: Outcome = runOne(bound);
      const rows: unknown[] = outcome.rows.map((row: readonly unknown[]): unknown[] => [...row]);
      return options?.columnNames === true ? [[...outcome.columns], ...rows] : rows;
    }

    // first() and raw() are overloaded in D1's types, and one function carries every overload here.
    const statement: D1PreparedStatement = {
      bind: (...values: unknown[]): D1PreparedStatement => prepared({ sql: bound.sql, values: values.map(storedValue) }),
      all,
      run: all,
      first,
      raw,
    } as unknown as D1PreparedStatement;
    boundOf.set(statement, bound);
    return statement;
  }

  return {
    prepare: (sql: string): D1PreparedStatement => prepared({ sql, values: [] }),
    async batch<Row>(statements: D1PreparedStatement[]): Promise<D1Result<Row>[]> {
      if (statements.length === 0) throw d1Error("No SQL statements detected.");
      const all: readonly Bound[] = statements.map((statement: D1PreparedStatement): Bound => {
        const bound: Bound | undefined = boundOf.get(statement);
        if (bound === undefined) throw new TypeError("batch() takes statements from this database's prepare()");
        return bound;
      });
      return runTogether(sqlite, all).map((outcome: Outcome): D1Result<Row> => asResult<Row>(outcome));
    },
    // D1 takes each line of the text as a query of its own, so a statement over two lines is an error.
    async exec(sql: string): Promise<D1ExecResult> {
      const lines: readonly string[] = sql.split("\n").filter((line: string): boolean => line.trim() !== "");
      try {
        if (lines.length === 0) throw d1Error("No SQL statements detected.");
        const runnable: readonly string[] = lines.filter((line: string): boolean => splitStatements(line).length > 0);
        runTogether(sqlite, runnable.map((line: string): Bound => ({ sql: line, values: [] })));
      } catch (error: unknown) {
        const reason: string = error instanceof Error ? error.message.replace(/^D1_ERROR: /, "") : String(error);
        throw new Error(`D1_EXEC_ERROR: ${reason}`, { cause: error });
      }
      return { count: lines.length, duration: 0 };
    },
    withSession(): D1DatabaseSession {
      throw notOffered("withSession()");
    },
    async dump(): Promise<ArrayBuffer> {
      throw notOffered("dump()");
    },
  };
}
