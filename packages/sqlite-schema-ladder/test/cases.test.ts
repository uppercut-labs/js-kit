import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { climbSchema, inspectSchema, SchemaError } from "../src/index.js";
import type { Climb, Ladder, SchemaState, SqliteDatabase } from "../src/index.js";

type Check = {
  readonly sql: string;
  readonly is: string | number;
};

type LadderCase = {
  readonly applicationId?: number;
  readonly steps: readonly string[];
};

type Case = {
  readonly name: string;
  readonly ladder?: string;
  readonly steps?: readonly string[];
  readonly file: string;
  readonly recognize?: number | null;
  readonly inspect?: SchemaState;
  readonly climb?: Climb;
  readonly after?: { readonly userVersion: number; readonly applicationId: number; readonly rows: readonly Check[] };
  readonly error?: string;
};

type CaseFile = {
  readonly ladders: Readonly<Record<string, LadderCase>>;
  readonly cases: readonly Case[];
};

function isCaseFile(value: unknown): value is CaseFile {
  // Its cases are this package's own. A field that is wrong in one makes that case fail.
  return typeof value === "object" && value !== null && "ladders" in value && "cases" in value && Array.isArray(value.cases);
}

function readCases(): CaseFile {
  const value: unknown = JSON.parse(readFileSync(new URL("../cases/ladder.json", import.meta.url), "utf8"));
  if (!isCaseFile(value)) throw new TypeError("cases/ladder.json has no cases");
  return value;
}

const CASES: CaseFile = readCases();

type Driver = { readonly driver: string; readonly open: () => SqliteDatabase };

/** better-sqlite3 is compiled on install, so it is missing where there is no compiler. */
async function betterSqlite3(): Promise<readonly Driver[]> {
  try {
    const { default: BetterSqlite3 } = await import("better-sqlite3");
    return [{ driver: "better-sqlite3", open: (): SqliteDatabase => new BetterSqlite3(":memory:") }];
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ERR_MODULE_NOT_FOUND") return [];
    throw error;
  }
}

const DRIVERS: readonly Driver[] = [
  { driver: "node:sqlite", open: (): SqliteDatabase => new DatabaseSync(":memory:") },
  ...(await betterSqlite3()),
];

function only(database: SqliteDatabase, sql: string): unknown {
  return Object.values(Object(database.prepare(sql).all()[0]))[0];
}

/** Everything a refused climb has to leave alone. */
function contents(database: SqliteDatabase): unknown {
  const tables: readonly unknown[] = database.prepare("select name from sqlite_master where type = 'table' order by 1").all().map((row: unknown): unknown => Object.values(Object(row))[0]);
  return {
    schema: database.prepare("select type, name, sql from sqlite_master order by 1, 2").all(),
    rows: tables.map((table: unknown): unknown => database.prepare(`select * from ${String(table)}`).all()),
    marks: [only(database, "pragma user_version"), only(database, "pragma application_id"), only(database, "pragma foreign_keys")],
  };
}

function ladderOf(given: Case): Ladder<SqliteDatabase> {
  const named: LadderCase | undefined = CASES.ladders[given.ladder ?? ""];
  const { recognize }: Case = given;
  return {
    steps: given.steps ?? named?.steps ?? [],
    ...(named?.applicationId === undefined ? {} : { applicationId: named.applicationId }),
    ...(recognize === undefined ? {} : { recognize: (): number | undefined => recognize ?? undefined }),
  };
}

function codeOf(work: () => unknown): string {
  try {
    work();
  } catch (error: unknown) {
    if (error instanceof SchemaError) return error.code;
    throw error;
  }
  return "no error";
}

it("has cases to run", (): void => {
  expect(CASES.cases.length).toBeGreaterThan(15);
});

describe.each(DRIVERS)("over $driver", ({ open }: { readonly open: () => SqliteDatabase }): void => {
  it.each(CASES.cases)("$name", (given: Case): void => {
    const database: SqliteDatabase = open();
    database.exec(`pragma foreign_keys = on; ${given.file}`);
    const ladder: Ladder<SqliteDatabase> = ladderOf(given);
    const before: unknown = contents(database);

    if (given.error !== undefined) {
      expect(codeOf((): unknown => climbSchema(database, ladder))).toBe(given.error);
      expect(contents(database)).toEqual(before);
      return;
    }
    expect(inspectSchema(database, ladder)).toEqual(given.inspect);
    expect(contents(database)).toEqual(before);
    expect(climbSchema(database, ladder)).toEqual(given.climb);
    expect(only(database, "pragma user_version")).toBe(given.after?.userVersion);
    expect(only(database, "pragma application_id")).toBe(given.after?.applicationId);
    expect(only(database, "pragma foreign_keys")).toBe(1);
    for (const check of given.after?.rows ?? []) expect(only(database, check.sql)).toBe(check.is);
    expect(inspectSchema(database, ladder)).toEqual({ kind: "current", version: ladder.steps.length });
    expect(climbSchema(database, ladder)).toEqual({ from: ladder.steps.length, to: ladder.steps.length });
  });

  it.each(Object.entries(CASES.ladders))("the %s ladder ends at one schema from every older version", (_: string, ladder: LadderCase): void => {
    const fresh: SqliteDatabase = open();
    climbSchema(fresh, ladder);
    const schema: string = "select type, name, sql from sqlite_master order by 1, 2";
    ladder.steps.forEach((_step: string, index: number): void => {
      const older: SqliteDatabase = open();
      climbSchema(older, { ...ladder, steps: ladder.steps.slice(0, index + 1) });
      expect(climbSchema(older, ladder)).toEqual({ from: index + 1, to: ladder.steps.length });
      expect(older.prepare(schema).all()).toEqual(fresh.prepare(schema).all());
    });
  });
});
