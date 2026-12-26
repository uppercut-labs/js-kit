/** Why a run stopped. */
export type MigrationErrorCode =
  /** A file cannot be used: its name, its SQL or its place in the folder is wrong. */
  | "bad-file"
  /** An applied file was edited afterwards. */
  | "changed"
  /** The database has a migration that the folder does not. */
  | "missing-file"
  /** Postgres refused the file. */
  | "failed"
  /** Another runner held the lock for longer than the wait allows. */
  | "locked"
  /** The database has tables but no record of which files made them. */
  | "no-record"
  /** The record table is one this package cannot read or write. */
  | "unknown-table"
  /** The connection changes between statements, as behind a transaction pooler. */
  | "pooled";

export class MigrationError extends Error {
  readonly code: MigrationErrorCode;
  /** The file it is about, when it is about one. */
  readonly fileName: string | undefined;

  constructor(code: MigrationErrorCode, message: string, fileName?: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "MigrationError";
    this.code = code;
    this.fileName = fileName;
  }
}
