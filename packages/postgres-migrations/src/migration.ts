import { MigrationError } from "./migration-error.js";
import { lineAt, splitStatements } from "./statements.js";
import type { Statement } from "./statements.js";

export type MigrationFile = {
  /** `0001_first_tables.sql` or `001-first-tables.sql`: a number, `_` or `-`, then a name. */
  readonly fileName: string;
  readonly contents: string;
};

/** An index the file builds with CREATE INDEX CONCURRENTLY. */
export type ConcurrentIndex = {
  readonly indexName: string;
  /** The table as the file writes it, quotes included. */
  readonly table: string;
};

/** Runs as one piece inside the runner's own transaction. */
export type TransactionPlan = {
  readonly kind: "transaction";
  readonly sql: string;
};

/** Runs one statement at a time with no transaction around them. */
export type SeparatePlan = {
  readonly kind: "separate";
  readonly statements: readonly string[];
  readonly concurrentIndexes: readonly ConcurrentIndex[];
};

export type MigrationPlan = TransactionPlan | SeparatePlan;

export type Migration = {
  readonly fileName: string;
  /** The number as the file name writes it, leading zeros included. */
  readonly version: string;
  /** The file name without the number and `.sql`. */
  readonly name: string;
  /** SHA-256 of the text with LF line endings, so a CRLF checkout has the same one. */
  readonly checksum: string;
  /** The checksums an older runner may have recorded for this same text: its raw bytes, or its CRLF form. */
  readonly knownChecksums: readonly string[];
  readonly plan: MigrationPlan;
};

const FILE_NAME: RegExp = /^(\d+)[-_](.+)\.sql$/;
const NO_TRANSACTION: RegExp = /^\s*--\s*migrate:\s*no-transaction\s*$/im;
const ANY_DIRECTIVE: RegExp = /^[ \t]*--[ \t]*migrate:(.*)$/gim;
const NAME: string = String.raw`(?:"(?:[^"]|"")+"|[\w$\u0080-\uffff]+)`;
const CREATE_CONCURRENTLY: RegExp = /^create\s+(?:unique\s+)?index\s+concurrently\b/i;
const CREATE_CONCURRENTLY_SAFELY: RegExp = new RegExp(
  String.raw`^create\s+(?:unique\s+)?index\s+concurrently\s+if\s+not\s+exists\s+(${NAME})\s+on\s+(?:only\s+)?(${NAME}(?:\s*\.\s*${NAME})?)`,
  "i",
);
const DROP_CONCURRENTLY: RegExp = /^drop\s+index\s+concurrently\b/i;
const DROP_CONCURRENTLY_SAFELY: RegExp = /^drop\s+index\s+concurrently\s+if\s+exists\b/i;
const OUTSIDE_TRANSACTION_ONLY: RegExp = /^(?:(?:create\s+(?:unique\s+)?|drop\s+)index\s+concurrently|reindex\b.*\bconcurrently|vacuum)\b/is;
const PLAIN_BEGIN: RegExp = /^(?:begin|start\s+transaction)(?:\s+(?:transaction|work))?$/i;
const PLAIN_COMMIT: RegExp = /^(?:commit|end)(?:\s+(?:transaction|work))?$/i;
const TRANSACTION_CONTROL: RegExp = /^(?:begin|start\s+transaction|commit|end|abort|prepare\s+transaction|rollback(?!\s+(?:(?:work|transaction)\s+)?to\b))\b/i;

async function sha256(text: string): Promise<string> {
  const digest: ArrayBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte: number): string => byte.toString(16).padStart(2, "0")).join("");
}

function unquoted(name: string): string {
  return name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toLowerCase();
}

/** Reads the index a statement builds, and refuses one that could not be run again after a crash. */
function concurrentIndex(fileName: string, statement: Statement): ConcurrentIndex | undefined {
  if (DROP_CONCURRENTLY.test(statement.code) && !DROP_CONCURRENTLY_SAFELY.test(statement.code)) {
    throw new MigrationError("bad-file", `${fileName}: write DROP INDEX CONCURRENTLY IF EXISTS, so the file can run again after a crash`, fileName);
  }
  if (!CREATE_CONCURRENTLY.test(statement.code)) return undefined;
  const match: RegExpExecArray | null = CREATE_CONCURRENTLY_SAFELY.exec(statement.code);
  const indexName: string | undefined = match?.[1];
  const table: string | undefined = match?.[2];
  if (indexName === undefined || table === undefined) {
    throw new MigrationError(
      "bad-file",
      `${fileName}: write CREATE INDEX CONCURRENTLY IF NOT EXISTS name ON table, so the file can run again after a crash`,
      fileName,
    );
  }
  return { indexName: unquoted(indexName), table };
}

/** Takes the file's own BEGIN and COMMIT off, since the runner's transaction has to hold the record too. */
function withoutOwnTransaction(fileName: string, sql: string, statements: readonly Statement[]): string {
  const first: Statement | undefined = statements[0];
  const last: Statement | undefined = statements.at(-1);
  const hasOwnPair: boolean = statements.length > 1 && PLAIN_BEGIN.test(first?.code ?? "") && PLAIN_COMMIT.test(last?.code ?? "");
  const inner: readonly Statement[] = hasOwnPair ? statements.slice(1, -1) : statements;
  const control: Statement | undefined = inner.find((statement: Statement): boolean => TRANSACTION_CONTROL.test(statement.code));
  if (control !== undefined) {
    throw new MigrationError(
      "bad-file",
      `${fileName} line ${String(lineAt(sql, control.start))}: ${control.code.slice(0, 40)} would end the transaction that also holds the record. ` +
        "Leave out BEGIN and COMMIT, or keep one pair around the whole file",
      fileName,
    );
  }
  if (!hasOwnPair || first === undefined || last === undefined) return sql;
  return sql.slice(0, first.start) + sql.slice(first.end, last.start) + sql.slice(last.end);
}

function planFor(fileName: string, sql: string): MigrationPlan {
  let statements: readonly Statement[];
  try {
    statements = splitStatements(sql);
  } catch (error: unknown) {
    throw new MigrationError("bad-file", `${fileName}: ${error instanceof Error ? error.message : String(error)}`, fileName, error);
  }
  const firstStatement: Statement | undefined = statements[0];
  if (firstStatement === undefined) throw new MigrationError("bad-file", `${fileName} holds no SQL`, fileName);

  const heading: string = sql.slice(0, firstStatement.start);
  for (const directive of sql.matchAll(ANY_DIRECTIVE)) {
    if (directive[1]?.trim() !== "no-transaction" || directive.index >= heading.length) {
      throw new MigrationError(
        "bad-file",
        `${fileName} line ${String(lineAt(sql, directive.index))}: the only instruction is "-- migrate: no-transaction", above the first statement`,
        fileName,
      );
    }
  }

  if (!NO_TRANSACTION.test(heading)) {
    const outsider: Statement | undefined = statements.find((statement: Statement): boolean => OUTSIDE_TRANSACTION_ONLY.test(statement.code));
    if (outsider !== undefined) {
      throw new MigrationError(
        "bad-file",
        `${fileName} line ${String(lineAt(sql, outsider.start))}: Postgres does not run this inside a transaction. ` +
          'Put it in a file of its own that starts with "-- migrate: no-transaction"',
        fileName,
      );
    }
    return { kind: "transaction", sql: withoutOwnTransaction(fileName, sql, statements) };
  }

  if (statements.some((statement: Statement): boolean => TRANSACTION_CONTROL.test(statement.code))) {
    throw new MigrationError("bad-file", `${fileName} says no-transaction and also starts or ends one`, fileName);
  }
  return {
    kind: "separate",
    statements: statements.map((statement: Statement): string => sql.slice(statement.start, statement.end)),
    concurrentIndexes: statements
      .map((statement: Statement): ConcurrentIndex | undefined => concurrentIndex(fileName, statement))
      .filter((index: ConcurrentIndex | undefined): index is ConcurrentIndex => index !== undefined),
  };
}

async function parseMigration(file: MigrationFile): Promise<Migration> {
  const match: RegExpExecArray | null = FILE_NAME.exec(file.fileName);
  const version: string | undefined = match?.[1];
  const name: string | undefined = match?.[2];
  if (version === undefined || name === undefined) {
    throw new MigrationError("bad-file", `${file.fileName} is not named like 0001_first_tables.sql. If it is not a migration, list it under ignore`, file.fileName);
  }
  const sql: string = file.contents.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const checksum: string = await sha256(sql);
  return {
    fileName: file.fileName,
    version,
    name,
    checksum,
    knownChecksums: [checksum, await sha256(file.contents), await sha256(sql.replaceAll("\n", "\r\n"))],
    plan: planFor(file.fileName, sql),
  };
}

/**
 * Checks a set of migration files and puts them in order of their numbers. Use it for files built into a
 * bundle, where there is no folder to read. Refuses an empty set, a name with no number, two files with one
 * number, and SQL that could not be recorded in the same transaction.
 */
export async function parseMigrations(files: readonly MigrationFile[]): Promise<readonly Migration[]> {
  if (files.length === 0) throw new MigrationError("bad-file", "There are no migration files to apply");
  const migrations: readonly Migration[] = (await Promise.all(files.map(parseMigration))).sort((a: Migration, b: Migration): number =>
    BigInt(a.version) < BigInt(b.version) ? -1 : 1,
  );
  migrations.forEach((migration: Migration, index: number): void => {
    const next: Migration | undefined = migrations[index + 1];
    if (next !== undefined && BigInt(next.version) === BigInt(migration.version)) {
      throw new MigrationError("bad-file", `${migration.fileName} and ${next.fileName} have the same number`, next.fileName);
    }
  });
  return migrations;
}
