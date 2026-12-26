import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bindSqlite, sqliteD1, workerdD1 } from "../src/index.js";
import type { SqliteTestD1, TestD1 } from "../src/index.js";
import { splitStatements } from "../src/statements.js";
import type { Statement } from "../src/statements.js";

let folder: string;

beforeEach((): void => {
  folder = mkdtempSync(join(tmpdir(), "d1-"));
});
afterEach((): void => rmSync(folder, { recursive: true }));

it("runs a folder in the order of its numbers, then the extra SQL", async (): Promise<void> => {
  writeFileSync(join(folder, "10_add.sql"), "alter table notes add column body text;\nalter table notes add column seen integer;");
  writeFileSync(join(folder, "9_notes.sql"), "\uFEFF-- Notes; first.\r\ncreate table notes (id integer primary key);\r\n");
  writeFileSync(join(folder, "README.md"), "not SQL");
  for (const open of [sqliteD1, workerdD1]) {
    const opened: TestD1 = await open({ migrations: pathToFileURL(`${folder}/`), sql: "insert into notes (body) values ('one')" });
    expect(await opened.d1.prepare("select * from notes").first()).toEqual({ id: 1, body: "one", seen: null });
    await opened.close();
  }
});

it("names the migration that fails, and refuses one that D1 would refuse", async (): Promise<void> => {
  writeFileSync(join(folder, "0001_a.sql"), "create table a (id integer);");
  writeFileSync(join(folder, "0002_b.sql"), "begin; create table b (id integer); commit;");
  await expect(sqliteD1({ migrations: folder })).rejects.toThrow(/^0002_b.sql: D1_ERROR: To execute a transaction/);
  await expect(workerdD1({ migrations: folder })).rejects.toThrow(/^0002_b.sql: D1_ERROR: To execute a transaction/);
});

it("refuses a folder or a file that holds nothing", async (): Promise<void> => {
  await expect(sqliteD1({ migrations: folder })).rejects.toThrow(/has no .sql files/);
  writeFileSync(join(folder, "0001_a.sql"), "-- later");
  await expect(sqliteD1({ migrations: folder })).rejects.toThrow(/0001_a.sql holds no SQL/);
});

it("gives every call its own database, and shows the one underneath", async (): Promise<void> => {
  const one: SqliteTestD1 = await sqliteD1({ sql: "create table t (id integer)" });
  const two: SqliteTestD1 = await sqliteD1({ sql: "create table t (id integer)" });
  await one.d1.prepare("insert into t values (1)").run();
  expect(one.sqlite.prepare("select count(*) as n from t").get()).toEqual({ n: 1 });
  expect(two.sqlite.prepare("select count(*) as n from t").get()).toEqual({ n: 0 });
  await one.close();
  await two.close();
});

it("binds a database that is already there", async (): Promise<void> => {
  const one: SqliteTestD1 = await sqliteD1({ sql: "create table t (id integer); insert into t values (4)" });
  const copy: string = join(folder, "copy.sqlite");
  one.sqlite.exec(`vacuum into '${copy}'`);
  let restored: DatabaseSync = new DatabaseSync(copy);
  expect(await bindSqlite(restored).prepare("select id from t").first("id")).toBe(4);
  restored.close();
  await one.close();
});

it("says what it does not do", async (): Promise<void> => {
  const opened: TestD1 = await sqliteD1();
  expect((): unknown => opened.d1.withSession()).toThrow(/Use workerdD1/);
  await expect(opened.d1.dump()).rejects.toThrow(/Use workerdD1/);
  const other: TestD1 = await sqliteD1();
  await expect(opened.d1.batch([other.d1.prepare("select 1")])).rejects.toThrow(/this database's prepare/);
  expect((await opened.d1.prepare("select 1").run()).meta).toMatchObject({ rows_read: -1, rows_written: -1 });
  await opened.close();
  await other.close();
});

it("splits on the semicolons that end a statement and no others", (): void => {
  const trigger: string = "create trigger t after insert on a begin update a set x = case when 1 then ';' else 2 end; delete from b; end";
  const texts: readonly string[] = splitStatements(`${trigger};\nselect 1; -- a;b\n select [c;d], \`e;f\`, "g;h" /* i;j */; ;`).map((statement: Statement): string => statement.text);
  expect(texts).toEqual([trigger, "select 1", 'select [c;d], `e;f`, "g;h" /* i;j */']);
});
