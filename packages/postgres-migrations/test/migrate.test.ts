import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { WebSocketServer } from "ws";
import { baseline, migrate, migrationStatus, parseMigrations } from "../src/index.js";
import type { Migration, MigrationFile, SqlClient, SqlRow } from "../src/index.js";
import { openNeon, openPg, openPglite, startNeonProxy } from "./drivers.js";
import type { Opened } from "./drivers.js";
import { NOTES, oneMigration, ORDER_FILES, THREE_FILES, withCrlf } from "./files.js";
import { startPostgres } from "./real-postgres.js";
import type { RealPostgres } from "./real-postgres.js";

let postgres: RealPostgres;
let proxy: WebSocketServer;

beforeAll(async (): Promise<void> => {
  postgres = await startPostgres();
  proxy = await startNeonProxy(postgres);
});
afterAll(async (): Promise<void> => {
  await new Promise<void>((resolve: () => void): void => proxy.close((): void => resolve()));
  postgres.stop();
});

async function rows(client: SqlClient, sql: string): Promise<readonly SqlRow[]> {
  return (await client.query(sql, [])).rows;
}

describe.each([
  { driver: "node-postgres", open: async (): Promise<Opened> => openPg(await postgres.newDatabase()) },
  { driver: "the Neon serverless pool", open: async (): Promise<Opened> => openNeon(await postgres.newDatabase()) },
  { driver: "PGlite", open: openPglite },
])("over $driver", ({ open }: { readonly open: () => Promise<Opened> }): void => {
  let opened: Opened;
  let client: SqlClient;

  beforeEach(async (): Promise<void> => {
    opened = await open();
    client = opened.client;
  });
  afterEach((): Promise<void> => opened.close());

  it("applies each file once, in order, and reports as it goes", async (): Promise<void> => {
    let seen: string[] = [];
    const two: readonly Migration[] = await parseMigrations(ORDER_FILES);
    expect(await migrationStatus(client, two)).toEqual({ applied: [], pending: ["0001_orders.sql", "0002_refunds.sql"], withoutChecksum: [] });
    expect(await rows(client, "select to_regclass('schema_migrations') as found")).toEqual([{ found: null }]);

    expect(await migrate(client, two, { onApplied: (name: string): unknown => seen.push(name) })).toEqual({ applied: ["0001_orders.sql", "0002_refunds.sql"] });
    expect(seen).toEqual(["0001_orders.sql", "0002_refunds.sql"]);
    expect(await rows(client, "select add_order(2, 300) as id")).toEqual([{ id: 2 }]);
    expect(await migrate(client, two)).toEqual({ applied: [] });
    expect(await migrate(client, await parseMigrations(THREE_FILES))).toEqual({ applied: ["0003_notes.sql"] });
    expect(await rows(client, "select name from schema_migrations order by 1")).toEqual(THREE_FILES.map((file: MigrationFile): SqlRow => ({ name: file.fileName })));
  });

  it("rolls a failing file back whole and leaves it pending", async (): Promise<void> => {
    const migrations: readonly Migration[] = await parseMigrations([
      ...ORDER_FILES,
      { fileName: "0003_bad.sql", contents: "create table half (id integer); select * from no_such_table;" },
    ]);
    await expect(migrate(client, migrations)).rejects.toMatchObject({ code: "failed", fileName: "0003_bad.sql", message: expect.stringMatching(/no_such_table/) as string });
    expect(await rows(client, "select to_regclass('half') as found")).toEqual([{ found: null }]);
    expect((await migrationStatus(client, migrations)).pending).toEqual(["0003_bad.sql"]);
  });

  it("names the file when a deferred constraint fails", async (): Promise<void> => {
    const migrations: readonly Migration[] = await oneMigration(
      "0001_pair.sql",
      "create table a (id int primary key, b int references a (id) deferrable initially deferred); insert into a values (1, 2);",
    );
    await expect(migrate(client, migrations)).rejects.toMatchObject({ code: "failed", fileName: "0001_pair.sql" });
  });

  it("refuses an applied file that was edited or is gone, and takes a CRLF checkout of the same one", async (): Promise<void> => {
    await migrate(client, await parseMigrations(ORDER_FILES));
    await expect(migrate(client, await parseMigrations(withCrlf(ORDER_FILES)))).resolves.toEqual({ applied: [] });
    const [first]: readonly MigrationFile[] = ORDER_FILES;
    const edited: readonly Migration[] = await parseMigrations([{ fileName: "0001_orders.sql", contents: `${first?.contents ?? ""}-- later` }, ...ORDER_FILES.slice(1)]);
    await expect(migrate(client, edited)).rejects.toMatchObject({ code: "changed", fileName: "0001_orders.sql" });
    await expect(migrationStatus(client, edited)).rejects.toMatchObject({ code: "changed" });
    await expect(migrate(client, await parseMigrations(ORDER_FILES.slice(1)))).rejects.toMatchObject({ code: "missing-file" });
  });

  it("builds an index concurrently, one statement at a time", async (): Promise<void> => {
    const migrations: readonly Migration[] = await parseMigrations([
      ...ORDER_FILES,
      { fileName: "0003_index.sql", contents: "-- migrate: no-transaction\ncreate index concurrently if not exists orders_cents on orders (cents);\nvacuum orders;\n" },
      { fileName: "0004_notes.sql", contents: NOTES },
    ]);
    expect((await migrate(client, migrations)).applied).toHaveLength(4);
    expect(await rows(client, "select indisvalid as valid from pg_index where indexrelid = 'orders_cents'::regclass")).toEqual([{ valid: true }]);
  });

  it("finds its record after a migration changed search_path", async (): Promise<void> => {
    const migrations: readonly Migration[] = await parseMigrations([
      { fileName: "0001_dump.sql", contents: "select pg_catalog.set_config('search_path', '', false); create schema other; create table public.a (id int);" },
      { fileName: "0002_next.sql", contents: "create table b (id int);" },
    ]);
    expect((await migrate(client, migrations)).applied).toHaveLength(2);
    expect(await rows(client, "select schemaname::text as schema, tablename::text as name from pg_tables where tablename in ('b', 'schema_migrations') order by 2")).toEqual([
      { schema: "public", name: "b" },
      { schema: "public", name: "schema_migrations" },
    ]);
  });

  it("applies a file that has its own BEGIN and COMMIT together with its record", async (): Promise<void> => {
    const good: MigrationFile = { fileName: "001-a.sql", contents: "-- Kept from psql days.\nBEGIN;\ncreate table a (id int);\nCOMMIT;\n" };
    const bad: MigrationFile = { fileName: "002-b.sql", contents: "BEGIN;\ncreate table b (id int);\nselect 1 / 0;\nCOMMIT;\n" };
    await expect(migrate(client, await parseMigrations([good, bad]))).rejects.toThrow(/division by zero/);
    expect(await rows(client, "select to_regclass('a') is not null as a, to_regclass('b') is not null as b")).toEqual([{ a: true, b: false }]);
  });

  it("makes two runs over one connection take turns", async (): Promise<void> => {
    const migrations: readonly Migration[] = await parseMigrations(THREE_FILES);
    const results: readonly { readonly applied: readonly string[] }[] = await Promise.all([migrate(client, migrations), migrate(client, migrations)]);
    expect(results.map((result: { readonly applied: readonly string[] }): number => result.applied.length)).toEqual([3, 0]);
  });

  it("refuses tables with no record until a baseline says what is there", async (): Promise<void> => {
    const three: readonly Migration[] = await parseMigrations(THREE_FILES);
    for (const file of ORDER_FILES) await client.exec(file.contents);
    await expect(migrate(client, three)).rejects.toMatchObject({ code: "no-record", message: expect.stringMatching(/orders, refunds/) as string });
    await expect(migrationStatus(client, three)).rejects.toMatchObject({ code: "no-record" });
    await expect(baseline(client, three, { through: "0009" })).rejects.toThrow(/no migration 0009/);
    expect(await baseline(client, three, { through: "0002" })).toEqual({ applied: ["0001_orders.sql", "0002_refunds.sql"] });
    await expect(baseline(client, three, { through: "0003" })).rejects.toThrow(/already says what is applied/);
    expect(await migrate(client, three)).toEqual({ applied: ["0003_notes.sql"] });
  });

  it("starts an empty record beside another project's tables", async (): Promise<void> => {
    await client.exec("create table theirs (id int)");
    const two: readonly Migration[] = await parseMigrations(ORDER_FILES);
    await baseline(client, two, { through: "none", table: "ours.applied" });
    expect((await migrate(client, two, { table: "ours.applied" })).applied).toHaveLength(2);
    expect(await rows(client, "select count(*)::int as n from ours.applied")).toEqual([{ n: 2 }]);
  });
});
