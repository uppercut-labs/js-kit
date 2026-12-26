// SQLite's result codes, from https://www.sqlite.org/rescode.html. The low byte of an extended code is the primary one.
const PRIMARY_CODES: ReadonlyMap<number, string> = new Map([
  [1, "SQLITE_ERROR"],
  [4, "SQLITE_ABORT"],
  [5, "SQLITE_BUSY"],
  [6, "SQLITE_LOCKED"],
  [8, "SQLITE_READONLY"],
  [11, "SQLITE_CORRUPT"],
  [13, "SQLITE_FULL"],
  [17, "SQLITE_SCHEMA"],
  [18, "SQLITE_TOOBIG"],
  [19, "SQLITE_CONSTRAINT"],
  [20, "SQLITE_MISMATCH"],
  [23, "SQLITE_AUTH"],
  [25, "SQLITE_RANGE"],
]);

const CONSTRAINT_CODES: ReadonlyMap<number, string> = new Map([
  [275, "SQLITE_CONSTRAINT_CHECK"],
  [787, "SQLITE_CONSTRAINT_FOREIGNKEY"],
  [1299, "SQLITE_CONSTRAINT_NOTNULL"],
  [1555, "SQLITE_CONSTRAINT_PRIMARYKEY"],
  [1811, "SQLITE_CONSTRAINT_TRIGGER"],
  [2067, "SQLITE_CONSTRAINT_UNIQUE"],
  [2579, "SQLITE_CONSTRAINT_ROWID"],
  [3091, "SQLITE_CONSTRAINT_DATATYPE"],
]);

/** An error the way a D1 binding throws it: the reason is in the message after a prefix, and alone in the cause. */
export function d1Error(reason: string): Error {
  return new Error(`D1_ERROR: ${reason}`, { cause: new Error(reason) });
}

/** Puts a node:sqlite error into D1's words. Code that looks for "UNIQUE constraint failed" or "SQLITE_CONSTRAINT" finds it. */
export function sqliteError(error: unknown): unknown {
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number") return error;
  const primary: string = PRIMARY_CODES.get(error.errcode & 0xff) ?? `SQLITE_${String(error.errcode & 0xff)}`;
  const extended: string | undefined = CONSTRAINT_CODES.get(error.errcode);
  return d1Error(`${error.message}: ${primary}${extended === undefined ? "" : ` (extended: ${extended})`}`);
}
