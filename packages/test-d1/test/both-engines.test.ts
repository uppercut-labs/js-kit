import type { D1Database, D1PreparedStatement, D1Result } from "@cloudflare/workers-types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sqliteD1, workerdD1 } from "../src/index.js";
import type { TestD1, TestD1Options } from "../src/index.js";

const SCHEMA: string = `
create table orders (id integer primary key, email text not null unique, cents integer not null check (cents > 0), paid integer);
create table lines (id integer primary key, order_id integer not null references orders (id) on delete cascade, name text);
create table log (id integer primary key, order_id integer);
create trigger orders_logged after insert on orders begin
  insert into log (order_id) values (new.id);
  insert into log (order_id) select case when new.cents > 100 then new.id else 0 end;
end;
insert into orders (id, email, cents) values (1, 'a@example.com', 500);
`;

const ENGINES: readonly { readonly engine: string; readonly open: (options: TestD1Options) => Promise<TestD1> }[] = [
  { engine: "node:sqlite", open: sqliteD1 },
  { engine: "workerd", open: workerdD1 },
];

/** Where in the SQL an error is, which node:sqlite does not say, and the advice Cloudflare adds about transactions. */
function withoutPlace(error: unknown): string {
  const message: string = error instanceof Error ? error.message : String(error);
  return message.replaceAll(/ at offset \d+/g, "").replace(/(To execute a transaction).*/s, "$1");
}

// Every case here was written against workerd first. It runs on both, so the fast engine cannot drift from the true one.
describe.each(ENGINES)("a D1 binding over $engine", ({ open }: { readonly open: (options: TestD1Options) => Promise<TestD1> }): void => {
  let opened: TestD1;
  let d1: D1Database;

  beforeEach(async (): Promise<void> => {
    opened = await open({ sql: SCHEMA });
    d1 = opened.d1;
  });
  afterEach((): Promise<void> => opened.close());

  async function failing(work: () => Promise<unknown>): Promise<string> {
    try {
      await work();
    } catch (error: unknown) {
      return withoutPlace(error);
    }
    throw new Error("It did not fail");
  }

  function run(sql: string, ...values: readonly unknown[]): Promise<D1Result<Record<string, unknown>>> {
    return d1.prepare(sql).bind(...values).run<Record<string, unknown>>();
  }

  async function count(table: string): Promise<unknown> {
    return d1.prepare(`select count(*) as n from ${table}`).first("n");
  }

  it("answers run() and all() alike, with rows only when the statement gives some", async (): Promise<void> => {
    expect(await run("insert into orders (email, cents) values (?, ?)", "b@example.com", 50)).toMatchObject({ success: true, results: [], meta: { last_row_id: 2, changed_db: true } });
    expect(await run("select id, email from orders")).toMatchObject({ results: [{ id: 1, email: "a@example.com" }, { id: 2, email: "b@example.com" }], meta: { changes: 0, changed_db: false } });
    expect((await d1.prepare("update orders set paid = 1 where id = 1 returning id, paid").all()).results).toEqual([{ id: 1, paid: 1 }]);
    expect((await run("update orders set paid = 1 where id = 99")).meta).toMatchObject({ changes: 0, changed_db: false });
  });

  it("counts the rows that triggers change as well", async (): Promise<void> => {
    expect((await run("insert into orders (email, cents) values ('c@example.com', 200)")).meta.changes).toBe(3);
    expect((await run("delete from log")).meta.changes).toBe(4);
  });

  it("gives the first row, one column of it, or null", async (): Promise<void> => {
    const statement: D1PreparedStatement = d1.prepare("select id, email from orders where id = ?");
    expect(await statement.bind(1).first()).toEqual({ id: 1, email: "a@example.com" });
    expect(await statement.bind(1).first("email")).toBe("a@example.com");
    expect(await statement.bind(9).first()).toBeNull();
    expect(await statement.bind(9).first("nothing")).toBeNull();
    expect(await failing((): Promise<unknown> => statement.bind(1).first("nothing"))).toBe("D1_COLUMN_NOTFOUND: Column not found (nothing)");
  });

  it("gives raw rows, with the column names on request", async (): Promise<void> => {
    expect(await d1.prepare("select 1 as a, 2 as a").raw()).toEqual([[1, 2]]);
    expect(await d1.prepare("select 1 as a, 2 as a").raw({ columnNames: true })).toEqual([["a", "a"], [1, 2]]);
    expect(await d1.prepare("select id, email from orders where 0").raw({ columnNames: true })).toEqual([["id", "email"]]);
    expect((await d1.prepare("select 1 as a, 2 as a").all()).results).toEqual([{ a: 2 }]);
  });

  it("replaces the values at each bind() and leaves the statement it came from alone", async (): Promise<void> => {
    const statement: D1PreparedStatement = d1.prepare("select ? as v");
    const one: D1PreparedStatement = statement.bind(1);
    expect(await one.bind(2).first("v")).toBe(2);
    expect(await one.first("v")).toBe(1);
  });

  it("stores each type as D1 does", async (): Promise<void> => {
    const probe: D1PreparedStatement = d1.prepare("select ?1 as v, typeof(?1) as t");
    const cases: readonly (readonly [unknown, unknown, string])[] = [
      ["text", "text", "text"],
      [3, 3, "real"],
      [1.5, 1.5, "real"],
      [true, 1, "real"],
      [null, null, "null"],
      [Number.NaN, null, "null"],
      [new Uint8Array([1, 255]), [1, 255], "blob"],
      [new Uint8Array([9, 1, 2]).subarray(1), [1, 2], "blob"],
      [new Uint8Array([7]).buffer, [7], "blob"],
      [[4, 5], [4, 5], "blob"],
    ];
    for (const [value, back, type] of cases) expect(await probe.bind(value).first()).toEqual({ v: back, t: type });
    expect(await d1.prepare("select 9007199254740993 as big").first("big")).toBe(9007199254740992);
    await run("update orders set paid = ? where id = 1", 1);
    expect(await d1.prepare("select paid, typeof(paid) as t from orders").first()).toEqual({ paid: 1, t: "integer" });
  });

  it("refuses the types D1 refuses, at bind()", async (): Promise<void> => {
    const values: readonly (readonly [unknown, string])[] = [
      [undefined, "Type 'undefined' not supported for value 'undefined'"],
      [5n, "Type 'bigint' not supported for value '5'"],
      [{}, "Type 'object' not supported for value '[object Object]'"],
      [["a"], "Type 'object' not supported for value 'a'"],
      [[300], "Type 'object' not supported for value '300'"],
    ];
    for (const [value, reason] of values) expect((): unknown => d1.prepare("select ?").bind(value)).toThrow(`D1_TYPE_ERROR: ${reason}`);
  });

  it("refuses too few and too many values", async (): Promise<void> => {
    const wrong: string = "D1_ERROR: Wrong number of parameter bindings for SQL query.";
    expect(await failing((): Promise<unknown> => run("select ?, ?", 1))).toBe(wrong);
    expect(await failing((): Promise<unknown> => run("select '?', \"id\" /* ? */ from orders -- ?", 1))).toBe(wrong);
    expect(await failing((): Promise<unknown> => d1.prepare("select ? as v").first())).toBe(wrong);
    expect(await d1.prepare("select ?2 as b, ?1 as a, ? as c").bind("a", "b", "c").first()).toEqual({ a: "a", b: "b", c: "c" });
    expect(await d1.prepare("select ?2 as b, ?1 as a, ?2 as again").bind("a", "b").first()).toEqual({ a: "a", b: "b", again: "b" });
  });

  it("stops at a hundred values and a hundred thousand bytes", async (): Promise<void> => {
    const list = (length: number): string => `select 1 as v where 1 in (${Array<string>(length).fill("?").join(",")})`;
    expect(await d1.prepare(list(100)).bind(...Array<number>(100).fill(1)).first("v")).toBe(1);
    expect(await failing((): Promise<unknown> => run(list(101), ...Array<number>(101).fill(1)))).toBe("D1_ERROR: too many SQL variables: SQLITE_ERROR");
    expect(await failing((): Promise<unknown> => run(`select 1 /*${"x".repeat(100_000)}*/`))).toBe("D1_ERROR: statement too long: SQLITE_TOOBIG");
  });

  it("puts SQLite's own words into its errors", async (): Promise<void> => {
    expect(await failing((): Promise<unknown> => run("insert into orders (email, cents) values ('a@example.com', 1)"))).toBe(
      "D1_ERROR: UNIQUE constraint failed: orders.email: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
    );
    expect(await failing((): Promise<unknown> => run("insert into orders (id, email, cents) values (1, 'z', 1)"))).toMatch(/SQLITE_CONSTRAINT_PRIMARYKEY\)$/);
    expect(await failing((): Promise<unknown> => run("insert into orders (email, cents) values ('z', 0)"))).toMatch(/^D1_ERROR: CHECK constraint failed: .*SQLITE_CONSTRAINT_CHECK\)$/);
    expect(await failing((): Promise<unknown> => run("insert into orders (cents) values (1)"))).toMatch(/^D1_ERROR: NOT NULL constraint failed: orders.email: .*SQLITE_CONSTRAINT_NOTNULL\)$/);
    expect(await failing((): Promise<unknown> => run("select * from missing"))).toBe("D1_ERROR: no such table: missing: SQLITE_ERROR");
    expect(await failing((): Promise<unknown> => run("selec 1"))).toBe('D1_ERROR: near "selec": syntax error: SQLITE_ERROR');
    expect(await failing((): Promise<unknown> => run("-- nothing"))).toBe("D1_ERROR: No SQL statements detected.");
  });

  it("keeps foreign keys on, whatever a pragma says", async (): Promise<void> => {
    const missing: string = "D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)";
    expect(await failing((): Promise<unknown> => run("insert into lines (order_id) values (77)"))).toBe(missing);
    await run("pragma foreign_keys = off");
    expect(await failing((): Promise<unknown> => run("insert into lines (order_id) values (77)"))).toBe(missing);
    await d1.batch([d1.prepare("pragma defer_foreign_keys = on"), d1.prepare("insert into lines (order_id) values (8)"), d1.prepare("insert into orders (id, email, cents) values (8, 'h', 1)")]);
    expect(await count("lines")).toBe(1);
    await expect(d1.batch([d1.prepare("pragma defer_foreign_keys = on"), d1.prepare("insert into lines (order_id) values (9)")])).rejects.toThrow();
    expect(await count("lines")).toBe(1);
  });

  it("runs a batch whole or not at all", async (): Promise<void> => {
    const insert: D1PreparedStatement = d1.prepare("insert into orders (email, cents) values (?, ?) returning id");
    const results: D1Result<unknown>[] = await d1.batch([insert.bind("x", 1), insert.bind("y", 2), d1.prepare("select count(*) as n from orders")]);
    expect(results.map((result: D1Result<unknown>): unknown => result.results)).toEqual([[{ id: 2 }], [{ id: 3 }], [{ n: 3 }]]);
    expect(await failing((): Promise<unknown> => d1.batch([insert.bind("w", 1), insert.bind("x", 1)]))).toMatch(/UNIQUE constraint failed/);
    expect(await count("orders")).toBe(3);
    expect(await failing((): Promise<unknown> => d1.batch([]))).toBe("D1_ERROR: No SQL statements detected.");
  });

  it("never mixes two batches that start together", async (): Promise<void> => {
    const batch = (email: string): Promise<unknown> =>
      d1.batch([d1.prepare("insert into orders (email, cents) values (?, 1)").bind(email), d1.prepare("insert into orders (email, cents) values ('same', 1)")]);
    const settled: readonly PromiseSettledResult<unknown>[] = await Promise.allSettled([batch("p"), batch("q")]);
    expect(settled.map((result: PromiseSettledResult<unknown>): string => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((await d1.prepare("select email from orders order by id").raw()).flat()).toEqual(["a@example.com", "p", "same"]);
  });

  it("runs every statement of one text, and binds only the last", async (): Promise<void> => {
    expect(await run("insert into log (order_id) values (5); select count(*) as n from log where order_id = ?", 5)).toMatchObject({ results: [{ n: 1 }], meta: { changes: 1 } });
    expect(await failing((): Promise<unknown> => run("select ?; select 1", 5))).toMatch(/only the last statement can have parameters/);
    expect(await failing((): Promise<unknown> => run("insert into log (order_id) values (6); select * from missing"))).toMatch(/no such table/);
    expect(await d1.prepare("select count(*) as n from log where order_id = 6").first("n")).toBe(0);
  });

  it("takes each line of exec() as a query of its own", async (): Promise<void> => {
    expect(await d1.exec("insert into log (order_id) values (1);\n\ninsert into log (order_id) values (2); insert into log (order_id) values (3);\n")).toMatchObject({ count: 2 });
    expect(await count("log")).toBe(5);
    expect(await failing((): Promise<unknown> => d1.exec("create table t (\n  id integer\n)"))).toMatch(/^D1_EXEC_ERROR: .*incomplete input/);
    expect(await failing((): Promise<unknown> => d1.exec("insert into log (order_id) values (9);\nselect * from missing;"))).toMatch(/^D1_EXEC_ERROR: .*no such table: missing/);
    expect(await count("log")).toBe(5);
    expect(await failing((): Promise<unknown> => d1.exec(""))).toMatch(/^D1_EXEC_ERROR: .*No SQL statements detected/);
  });

  it("refuses what D1 does not allow", async (): Promise<void> => {
    for (const sql of ["begin", "commit", "rollback", "savepoint a", "release a"]) expect(await failing((): Promise<unknown> => run(sql))).toBe("D1_ERROR: To execute a transaction");
    for (const sql of ["pragma user_version", "pragma journal_mode = wal", "pragma synchronous = off", "attach ':memory:' as other", "create temp table t (a)", "create temporary view v as select 1"]) {
      expect(await failing((): Promise<unknown> => run(sql))).toBe("D1_ERROR: not authorized: SQLITE_AUTH");
    }
    expect(await failing((): Promise<unknown> => run("select sqlite_version()"))).toBe("D1_ERROR: not authorized to use function: sqlite_version: SQLITE_ERROR");
    expect((await run("pragma table_info(orders)")).results).toHaveLength(4);
    expect((await run("pragma main.table_info(orders)")).results).toHaveLength(4);
  });
});
