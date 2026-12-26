import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadMigrations } from "../src/folder.js";
import { parseMigrations } from "../src/index.js";
import type { Migration } from "../src/index.js";
import { splitStatements } from "../src/statements.js";
import type { Statement } from "../src/statements.js";
import { oneMigration, ORDER_FILES, ORDERS, withCrlf } from "./files.js";

function codes(sql: string): readonly string[] {
  return splitStatements(sql).map((statement: Statement): string => statement.code);
}

describe("splitStatements", (): void => {
  it("keeps semicolons in strings, names, comments, bodies and parentheses", (): void => {
    expect(codes(ORDERS)).toHaveLength(2);
    expect(codes("select 'a;''b'; select \"c;d\"; /* e; /* f; */ g; */ select 1 -- h;\n")).toEqual(["select 'a;''b'", 'select "c;d"', "select 1"]);
    expect(codes("select E'it\\'s; one'; select 2")).toEqual(["select E'it\\'s; one'", "select 2"]);
    expect(codes("create rule r as on insert to t do (select 1; select 2); select 3")).toHaveLength(2);
    expect(codes("do $a$ begin perform '$b$;'; end $a$; select $1")).toHaveLength(2);
    expect(codes("select a$b$c from t; select 1")).toHaveLength(2);
  });

  it("keeps a SQL-standard function body together", (): void => {
    const body: string = "create or replace function f(x int) returns int begin atomic select case when x > 1 then 2 else 3 end; select 4; end";
    expect(codes(`${body}; select 5`)).toEqual([body, "select 5"]);
  });

  it("says where a quote was left open", (): void => {
    expect((): unknown => splitStatements("select 1;\nselect 'open")).toThrow(/line 2 is never closed/);
    expect((): unknown => splitStatements("do $x$ begin")).toThrow(/\$x\$ on line 1 is never closed/);
    expect((): unknown => splitStatements("select 1 /* open")).toThrow(/comment on line 1/);
  });
});

describe("parseMigrations", (): void => {
  it("orders by number, whatever its width", async (): Promise<void> => {
    const migrations: readonly Migration[] = await parseMigrations([
      { fileName: "10_c.sql", contents: "select 3" },
      { fileName: "002-b.sql", contents: "select 2" },
      { fileName: "1_a.sql", contents: "select 1" },
    ]);
    expect(migrations.map((migration: Migration): string => migration.fileName)).toEqual(["1_a.sql", "002-b.sql", "10_c.sql"]);
  });

  it("gives a CRLF checkout, with or without a byte order mark, the same checksum", async (): Promise<void> => {
    const [lf]: readonly Migration[] = await parseMigrations(ORDER_FILES);
    const [crlf]: readonly Migration[] = await parseMigrations(withCrlf(ORDER_FILES));
    const [marked]: readonly Migration[] = await oneMigration("0001_orders.sql", `\uFEFF${ORDERS}`);
    expect(crlf?.checksum).toBe(lf?.checksum);
    expect(marked?.checksum).toBe(lf?.checksum);
    expect(lf?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses what could never be recorded properly", async (): Promise<void> => {
    await expect(parseMigrations([])).rejects.toMatchObject({ code: "bad-file" });
    await expect(oneMigration("grants.sql", "select 1")).rejects.toThrow(/not named like/);
    await expect(oneMigration("0001_empty.sql", "-- nothing yet\n")).rejects.toThrow(/holds no SQL/);
    await expect(
      parseMigrations([
        { fileName: "0001_a.sql", contents: "select 1" },
        { fileName: "1_b.sql", contents: "select 1" },
      ]),
    ).rejects.toThrow(/same number/);
    await expect(oneMigration("0001_a.sql", "create table a ();\ncommit;\ncreate table b ();")).rejects.toThrow(/line 2: commit would end/);
    await expect(oneMigration("0001_a.sql", "begin; select 1; commit; begin; select 2; commit;")).rejects.toThrow(/would end the transaction/);
    await expect(oneMigration("0001_a.sql", "select 1;\ncreate unique index concurrently i on t (a);")).rejects.toThrow(/line 2: Postgres does not run this inside/);
    await expect(oneMigration("0001_a.sql", "-- migrate: no-transactions\nselect 1")).rejects.toThrow(/the only instruction/);
    await expect(oneMigration("0001_a.sql", "select 1;\n-- migrate: no-transaction\nselect 1")).rejects.toThrow(/above the first statement/);
    await expect(oneMigration("0001_a.sql", "-- migrate: no-transaction\ncreate index concurrently i on t (a)")).rejects.toThrow(/IF NOT EXISTS/);
    await expect(oneMigration("0001_a.sql", "-- migrate: no-transaction\ndrop index concurrently i")).rejects.toThrow(/IF EXISTS/);
    await expect(oneMigration("0001_a.sql", "-- migrate: no-transaction\nbegin; select 1; commit")).rejects.toThrow(/also starts or ends/);
  });

  it("allows a savepoint, and words that only look like transaction control", async (): Promise<void> => {
    await expect(oneMigration("0001_a.sql", "savepoint s; select 1; rollback to savepoint s; comment on table t is 'commit;'")).resolves.toHaveLength(1);
  });
});

describe("loadMigrations", (): void => {
  let folder: string;

  beforeEach((): void => {
    folder = mkdtempSync(join(tmpdir(), "migrations-"));
  });
  afterEach((): void => rmSync(folder, { recursive: true }));

  it("reads the .sql files and nothing else", async (): Promise<void> => {
    writeFileSync(join(folder, "0001_a.sql"), "select 1");
    writeFileSync(join(folder, "README.md"), "notes");
    writeFileSync(join(folder, "grants.sql"), "select 1");
    await expect(loadMigrations(folder)).rejects.toThrow(/grants.sql is not named like/);
    await expect(loadMigrations(folder, { ignore: ["grants.sql"] })).resolves.toHaveLength(1);
    await expect(loadMigrations(folder, { ignore: ["grant.sql"] })).rejects.toThrow(/grant.sql is to be ignored but is not in/);
  });

  it("refuses an empty folder and a file that is not text", async (): Promise<void> => {
    await expect(loadMigrations(folder)).rejects.toThrow(/has no migration files/);
    writeFileSync(join(folder, "0001_a.sql"), new Uint8Array([0x73, 0xff, 0xfe]));
    await expect(loadMigrations(folder)).rejects.toThrow(/not UTF-8/);
  });
});

it("keeps Node's modules out of the main entry, so it runs on Cloudflare Workers", (): void => {
  let toRead: string[] = ["index.js"];
  let seen: Set<string> = new Set();
  for (let file: string | undefined = toRead.pop(); file !== undefined; file = toRead.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const text: string = readFileSync(new URL(`../dist/${file}`, import.meta.url), "utf8");
    for (const match of text.matchAll(/from "([^"]+)"/g)) {
      expect(match[1]).toMatch(/^\.\//);
      toRead.push((match[1] ?? "").slice(2));
    }
  }
  expect(seen.size).toBeGreaterThan(4);
});
