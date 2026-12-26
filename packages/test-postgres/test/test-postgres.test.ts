import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { neon, neonConfig } from "@neondatabase/serverless";
import type { NeonQueryFunction } from "@neondatabase/serverless";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertTestDatabase, neonFetch, sqlFolder, startTestPostgres } from "../src/index.js";
import type { NeonFetch, TestDatabase, TestPostgres, TestPostgresOptions } from "../src/index.js";

const FIRST: string = `create table orders (id serial primary key, cents bigint not null, note text);
create function twice(n int) returns int language plpgsql as $$ begin return n * 2; end; $$;`;
const SECOND: string = "insert into orders (cents, note) values (500, 'one; order');";

let folder: string;
let shared: TestPostgres;
let sharedDatabase: TestDatabase;

beforeAll(async (): Promise<void> => {
  folder = mkdtempSync(join(tmpdir(), "sql-"));
  writeFileSync(join(folder, "0002_first_order.sql"), SECOND);
  writeFileSync(join(folder, "0001_orders.sql"), FIRST);
  writeFileSync(join(folder, "grants.sql"), "grant select on orders to nobody_here;");
  shared = await startTestPostgres({ engine: "server" });
  sharedDatabase = await shared.newDatabase();
});
afterAll(async (): Promise<void> => {
  await shared.stop();
  rmSync(folder, { recursive: true });
});

const ENGINES: readonly { readonly engine: "server" | "pglite" | "url" }[] = [{ engine: "server" }, { engine: "pglite" }, { engine: "url" }];

describe.each(ENGINES)("on $engine", ({ engine }: { readonly engine: "server" | "pglite" | "url" }): void => {
  let postgres: TestPostgres;

  beforeAll(async (): Promise<void> => {
    const options: TestPostgresOptions = engine === "url" ? { url: sharedDatabase.url } : { engine };
    postgres = await startTestPostgres({ ...options, setup: sqlFolder(folder, { ignore: ["grants.sql"] }) });
  });
  afterAll((): Promise<void> => postgres.stop());

  it("gives each test a database of its own with the setup in it", async (): Promise<void> => {
    expect(postgres.engine).toBe(engine);
    const one: TestDatabase = await postgres.newDatabase();
    const two: TestDatabase = await postgres.newDatabase();
    await one.pool.query("delete from orders");
    expect((await two.pool.query("select note, twice(4) as eight from orders")).rows).toEqual([{ note: "one; order", eight: 8 }]);
    expect((await two.pool.query("insert into orders (cents) values (1) returning id")).rows).toEqual([{ id: 2 }]);
    await one.close();
    expect((await two.pool.query("select 1 from orders")).rowCount).toBe(2);
    await two.close();
  });

  it("answers as node-postgres does, over the pool or the address", async (): Promise<void> => {
    const database: TestDatabase = await postgres.newDatabase();
    let client: pg.Client = new pg.Client({ connectionString: database.url });
    await client.connect();
    const result: pg.QueryResult = await client.query("insert into orders (cents) values ($1) returning cents, now() as at, null::int as nothing", [7]);
    expect(result).toMatchObject({ command: "INSERT", rowCount: 1, rows: [{ cents: "7", at: expect.any(Date) as Date, nothing: null }] });
    expect((await client.query("select count(*) from orders")).rows).toEqual([{ count: "2" }]);
    await expect(client.query("insert into orders (id, cents) values (1, 1)")).rejects.toMatchObject({ code: "23505", constraint: "orders_pkey" });
    await client.end();
    await database.close();
  });

  it("keeps one client's transaction apart from the others", async (): Promise<void> => {
    const database: TestDatabase = await postgres.newDatabase();
    let client: pg.PoolClient = await database.pool.connect();
    await client.query("begin");
    await client.query("update orders set note = 'draft'");
    const seen: Promise<pg.QueryResult> = database.pool.query("select note from orders");
    await new Promise<void>((resolve: () => void): unknown => setTimeout(resolve, 100));
    await client.query("rollback");
    client.release();
    expect((await seen).rows).toEqual([{ note: "one; order" }]);
    await database.close();
  });
});

describe("the pieces around it", (): void => {
  it("leaves nothing on a server it was given", async (): Promise<void> => {
    const count = async (): Promise<unknown> => (await sharedDatabase.pool.query("select datname from pg_database order by 1")).rows;
    const before: unknown = await count();
    const postgres: TestPostgres = await startTestPostgres({ url: sharedDatabase.url, setup: sqlFolder(folder, { ignore: ["grants.sql"] }) });
    await postgres.newDatabase();
    await postgres.newDatabase();
    expect(await count()).not.toEqual(before);
    await postgres.stop();
    expect(await count()).toEqual(before);

    await expect(startTestPostgres({ url: sharedDatabase.url, setup: sqlFolder(folder) })).rejects.toThrow(/grants.sql: role "nobody_here" does not exist/);
    expect(await count()).toEqual(before);
  });

  it("refuses a folder that would test nothing", async (): Promise<void> => {
    const empty: string = join(folder, "empty");
    await expect(startTestPostgres({ url: sharedDatabase.url, setup: sqlFolder(pathToFileURL(tmpdir())) })).rejects.toThrow(/has no .sql files/);
    await expect(startTestPostgres({ url: sharedDatabase.url, setup: sqlFolder(empty) })).rejects.toThrow(/ENOENT/);
    await expect(startTestPostgres({ url: sharedDatabase.url, setup: sqlFolder(folder, { ignore: ["grant.sql"] }) })).rejects.toThrow(/grant.sql is to be ignored/);
  });

  it("refuses an address that nothing marks as a test one", async (): Promise<void> => {
    const real: string = "postgres://owner:s3cret@db.example.com/shop";
    await expect(startTestPostgres({ url: real })).rejects.toThrow(/Refusing db.example.com\/shop/);
    await expect(startTestPostgres({ url: real })).rejects.not.toThrow(/s3cret/);
    await expect(startTestPostgres({ engine: "url", url: "" })).rejects.toThrow(/needs the address/);
    await expect(startTestPostgres({ url: "shop_test" })).rejects.toThrow(/not a URL/);
    await expect(startTestPostgres({ url: "mysql://localhost/shop_test" })).rejects.toThrow(/not a postgres/);

    expect((): void => assertTestDatabase("postgres://localhost/shop")).toThrow(/Refusing localhost\/shop/);
    expect((): void => assertTestDatabase("postgres://db.example.com/latest")).toThrow(/Refusing/);
    expect((): void => assertTestDatabase("postgres://test.example.com/contest")).toThrow(/Refusing/);
    expect((): void => assertTestDatabase("postgres://db.example.com/shop", { testHosts: ["example.com"] })).toThrow(/Refusing/);
    expect((): void => assertTestDatabase("postgres://db.example.com/shop_test")).not.toThrow();
    expect((): void => assertTestDatabase("postgres://localhost/Test-Shop")).not.toThrow();
    expect((): void => assertTestDatabase("postgres://ep-quiet-lake.example.com/shop", { testHosts: ["ep-quiet-lake.example.com"] })).not.toThrow();
  });
});

type Left = {
  readonly url: string;
  readonly child: ChildProcess;
  readonly ended: Promise<number | null>;
};

async function startAndLeave(argument: string, files: string): Promise<Left> {
  let child: ChildProcess = spawn(process.execPath, [fileURLToPath(new URL("./started-and-left.ts", import.meta.url)), argument], { env: { ...process.env, TMPDIR: files }, stdio: ["ignore", "pipe", "inherit"] });
  const ended: Promise<number | null> = new Promise<number | null>((resolve: (code: number | null) => void): unknown => child.on("exit", resolve));
  const url: string = await new Promise<string>((resolve: (url: string) => void, reject: (error: Error) => void): void => {
    child.stdout?.once("data", (data: Buffer): void => resolve(data.toString().trim()));
    child.once("exit", (): void => reject(new Error("The process ended before it had a server")));
  });
  return { url, child, ended };
}

async function untilRefused(url: string): Promise<void> {
  for (let attempt: number = 0; attempt < 100; attempt += 1) {
    let client: pg.Client = new pg.Client({ connectionString: url });
    client.on("error", (): void => undefined);
    try {
      await client.connect();
      await client.end();
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && error.code === "ECONNREFUSED") return;
    }
    await new Promise<void>((resolve: () => void): unknown => setTimeout(resolve, 100));
  }
  throw new Error("The server is still there");
}

describe("a server whose tests ended without stop", (): void => {
  it.each([{ how: "killed" }, { how: "leave" }])("is stopped when they were $how", async ({ how }: { readonly how: string }): Promise<void> => {
    const files: string = mkdtempSync(join(tmpdir(), "left-"));
    // Run as root, the server is the postgres account, which has to get into this folder.
    chmodSync(files, 0o755);
    const left: Left = await startAndLeave(how, files);
    if (how === "killed") left.child.kill("SIGKILL");
    expect(await left.ended).toBe(how === "killed" ? null : 0);
    await untilRefused(left.url);
    // Run as root, the postgres account may empty its own folder and not remove it.
    const filesLeft = (): readonly string[] => readdirSync(files, { recursive: true, encoding: "utf8" }).filter((name: string): boolean => name.includes("/"));
    await expect.poll(filesLeft, { timeout: 10_000 }).toEqual([]);
    rmSync(files, { recursive: true });
  });
});

describe.each([{ engine: "server" as const }, { engine: "pglite" as const }])("neonFetch on $engine", ({ engine }: { readonly engine: "server" | "pglite" }): void => {
  const address: string = "postgres://app:secret@ep-one.example.com/shop";
  let postgres: TestPostgres;
  let database: TestDatabase;
  let sql: NeonQueryFunction<false, false>;

  beforeAll(async (): Promise<void> => {
    postgres = await startTestPostgres({ engine, setup: sqlFolder(folder, { ignore: ["grants.sql"] }) });
    database = await postgres.newDatabase();
    neonConfig.fetchFunction = neonFetch(database);
    sql = neon(address);
  });
  afterAll(async (): Promise<void> => {
    neonConfig.fetchFunction = undefined;
    await postgres.stop();
  });

  it("carries every kind of value there and back through the real driver", async (): Promise<void> => {
    const at: Date = new Date("2026-02-03T04:05:06.789Z");
    const rows: Record<string, unknown>[] = await sql`select ${true}::boolean as flag, ${[1, 2]}::int[] as numbers, ${{ a: [1] }}::jsonb as doc, ${at}::timestamptz as at,
      ${12}::int as whole, ${"9007199254740993"}::bigint as big, ${null}::text as nothing, ${"it's; fine"} as words, ${Buffer.from([1, 255])}::bytea as bytes`;
    expect(rows).toEqual([{ flag: true, numbers: [1, 2], doc: { a: [1] }, at, whole: 12, big: "9007199254740993", nothing: null, words: "it's; fine", bytes: Buffer.from([1, 255]) }]);
  });

  it("reports what a statement did", async (): Promise<void> => {
    expect(await sql.query("update orders set note = $1", ["seen"], { fullResults: true })).toMatchObject({ command: "UPDATE", rowCount: 1, rows: [] });
    expect(await sql.query("select id, note from orders", [], { arrayMode: true })).toEqual([[1, "seen"]]);
  });

  it("runs a transaction whole or not at all", async (): Promise<void> => {
    await expect(sql.transaction([sql`insert into orders (cents) values (1)`, sql`insert into orders (id, cents) values (1, 1)`])).rejects.toMatchObject({
      code: "23505",
      constraint: "orders_pkey",
      table: "orders",
      severity: "ERROR",
    });
    expect(await sql`select count(*)::int as n from orders`).toEqual([{ n: 1 }]);
    const levels: unknown = await sql.transaction([sql`show transaction_isolation`, sql`show transaction_read_only`], { isolationLevel: "Serializable", readOnly: true });
    expect(levels).toEqual([[{ transaction_isolation: "serializable" }], [{ transaction_read_only: "on" }]]);
  });

  it("refuses what Neon refuses", async (): Promise<void> => {
    await expect(sql.query("select 1; select 2")).rejects.toMatchObject({ code: "42601" });
    await expect(sql`select * from missing`).rejects.toMatchObject({ code: "42P01" });
    const answer: NeonFetch = neonFetch(database);
    const headers: Readonly<Record<string, string>> = { "neon-connection-string": address };
    expect((await answer("https://api.example.com/sql")).status).toBe(405);
    expect((await answer("https://api.example.com/sql", { method: "POST", body: "{}" })).status).toBe(400);
    expect((await answer("https://api.example.com/sql", { method: "POST", body: "{}", headers })).status).toBe(400);
    expect((await answer("https://api.example.com/sql", { method: "POST", body: '{"queries":[{"query":1}]}', headers })).status).toBe(400);
  });

  it("picks a database by the host in the connection string", async (): Promise<void> => {
    const other: TestDatabase = await postgres.newDatabase();
    await other.pool.query("update orders set note = 'other'");
    const answer: NeonFetch = neonFetch((host: string): TestDatabase => (host === "ep-two.example.com" ? other : database));
    const asked: Request = new Request("https://api.example.com/sql", {
      method: "POST",
      body: JSON.stringify({ query: "select note from orders", params: [] }),
      headers: { "neon-connection-string": "postgres://app@ep-two.example.com/shop" },
    });
    expect(await (await answer(asked)).json()).toMatchObject({ rows: [["other"]] });
  });
});
