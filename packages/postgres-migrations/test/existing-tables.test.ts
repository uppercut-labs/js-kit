import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, migrationStatus, parseMigrations } from "../src/index.js";
import type { Migration, MigrationFile, SqlClient, SqlRow } from "../src/index.js";
import { openPg } from "./drivers.js";
import type { Opened } from "./drivers.js";
import { ORDER_FILES, THREE_FILES, withCrlf } from "./files.js";
import { startPostgres } from "./real-postgres.js";
import type { RealPostgres } from "./real-postgres.js";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type OldTable = {
  readonly shape: string;
  readonly ddl: string;
  /** The columns and values an older runner wrote for a file. */
  readonly row: (file: MigrationFile) => Readonly<Record<string, string | number>>;
  readonly table?: string;
};

const APPLIED_AT: string = "applied_at timestamptz not null default now()";

// Every record table the older hand-written runners made.
const OLD_TABLES: readonly OldTable[] = [
  {
    shape: "version, name and checksum",
    ddl: `create table schema_migrations (version text primary key, name text not null, checksum text not null, ${APPLIED_AT})`,
    row: (file: MigrationFile): Readonly<Record<string, string>> => ({ version: file.fileName.slice(0, 4), name: file.fileName.slice(5, -4), checksum: sha256(file.contents) }),
  },
  {
    shape: "file name and checksum",
    ddl: `create table schema_migrations (name text primary key, checksum text not null, ${APPLIED_AT})`,
    row: (file: MigrationFile): Readonly<Record<string, string>> => ({ name: file.fileName, checksum: sha256(file.contents) }),
  },
  {
    shape: "file name and sha256",
    ddl: `create table schema_migrations (name text primary key, sha256 text not null, ${APPLIED_AT})`,
    row: (file: MigrationFile): Readonly<Record<string, string>> => ({ name: file.fileName, sha256: sha256(file.contents) }),
  },
  {
    shape: "file name alone",
    ddl: `create table schema_migrations (name text primary key, ${APPLIED_AT})`,
    row: (file: MigrationFile): Readonly<Record<string, string>> => ({ name: file.fileName }),
  },
  {
    shape: "file name alone, in a table of its own name",
    ddl: `create table public.app_migrations (name text primary key, ${APPLIED_AT})`,
    row: (file: MigrationFile): Readonly<Record<string, string>> => ({ name: file.fileName }),
    table: "public.app_migrations",
  },
  {
    shape: "file name as id",
    ddl: `create table schema_migrations (id text primary key, ${APPLIED_AT})`,
    row: (file: MigrationFile): Readonly<Record<string, string>> => ({ id: file.fileName }),
  },
  {
    shape: "file name as version",
    ddl: `create table schema_migrations (version text primary key, ${APPLIED_AT})`,
    row: (file: MigrationFile): Readonly<Record<string, string>> => ({ version: file.fileName }),
  },
  {
    shape: "file name without .sql",
    ddl: `create table schema_migrations (id text primary key, ${APPLIED_AT})`,
    row: (file: MigrationFile): Readonly<Record<string, string>> => ({ id: file.fileName.slice(0, -4) }),
  },
  {
    shape: "integer version and checked sha256, in a schema of its own",
    ddl: `create schema shop; create table shop.schema_migrations (version integer primary key check (version > 0), sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'), ${APPLIED_AT})`,
    row: (file: MigrationFile): Readonly<Record<string, string | number>> => ({ version: Number(file.fileName.slice(0, 4)), sha256: sha256(file.contents) }),
    table: "shop.schema_migrations",
  },
];

let postgres: RealPostgres;
let opened: Opened;
let client: SqlClient;

beforeAll(async (): Promise<void> => {
  postgres = await startPostgres();
});
afterAll((): void => postgres.stop());
beforeEach(async (): Promise<void> => {
  opened = await openPg(await postgres.newDatabase());
  client = opened.client;
});
afterEach((): Promise<void> => opened.close());

async function insertOldRow(table: string, row: Readonly<Record<string, string | number>>): Promise<void> {
  const columns: readonly string[] = Object.keys(row);
  await client.query(`insert into ${table} (${columns.join(", ")}) values (${columns.map((_: string, index: number): string => `$${String(index + 1)}`).join(", ")})`, Object.values(row));
}

/** Does what the older runner did for these files. */
async function fillAsOldRunner(old: OldTable, files: readonly MigrationFile[]): Promise<void> {
  await client.exec(old.ddl);
  for (const file of files) {
    await client.exec(file.contents);
    await insertOldRow(old.table ?? "schema_migrations", old.row(file));
  }
}

describe.each(OLD_TABLES)("a database whose record holds $shape", (old: OldTable): void => {
  const options: { readonly table?: string } = old.table === undefined ? {} : { table: old.table };
  const table: string = old.table ?? "schema_migrations";

  it("keeps its rows, runs only the new file, and records it in the same shape", async (): Promise<void> => {
    await fillAsOldRunner(old, ORDER_FILES);
    const before: readonly SqlRow[] = (await client.query(`select applied_at::text from ${table} order by 1`, [])).rows;
    const three: readonly Migration[] = await parseMigrations(THREE_FILES);
    expect(await migrationStatus(client, three, options)).toMatchObject({ applied: ["0001_orders.sql", "0002_refunds.sql"], pending: ["0003_notes.sql"] });

    expect(await migrate(client, three, options)).toEqual({ applied: ["0003_notes.sql"] });

    const { rows }: { readonly rows: readonly SqlRow[] } = await client.query(`select * from ${table} order by applied_at, 1`, []);
    expect(rows).toHaveLength(3);
    THREE_FILES.forEach((file: MigrationFile): void => expect(rows).toContainEqual(expect.objectContaining(old.row(file))));
    expect((await client.query(`select applied_at::text from ${table} order by 1 limit 2`, [])).rows).toEqual(before);
    expect((await migrationStatus(client, three, options)).withoutChecksum).toEqual([]);
  });

  it("notices an edit from then on", async (): Promise<void> => {
    await fillAsOldRunner(old, ORDER_FILES);
    await migrate(client, await parseMigrations(ORDER_FILES), options);
    const edited: readonly Migration[] = await parseMigrations(ORDER_FILES.map((file: MigrationFile): MigrationFile => ({ ...file, contents: `${file.contents}select 1;` })));
    await expect(migrate(client, edited, options)).rejects.toMatchObject({ code: "changed" });
  });

  it("takes a checksum that was recorded from a CRLF checkout", async (): Promise<void> => {
    await fillAsOldRunner(old, withCrlf(ORDER_FILES));
    await expect(migrate(client, await parseMigrations(ORDER_FILES), options)).resolves.toEqual({ applied: [] });
  });

  it("starts from an empty table of that shape", async (): Promise<void> => {
    await fillAsOldRunner(old, []);
    await migrate(client, await parseMigrations(ORDER_FILES), options);
    expect((await client.query(`select 1 from ${table}`, [])).rows).toHaveLength(2);
    expect((await migrate(client, await parseMigrations(ORDER_FILES), options)).applied).toEqual([]);
  });
});

it("uses the table that the first migration makes", async (): Promise<void> => {
  const files: readonly Migration[] = await parseMigrations([
    { fileName: "0001-shop.sql", contents: `create schema shop; create table shop.schema_migrations (version integer primary key, sha256 text not null, ${APPLIED_AT});` },
    { fileName: "0002-items.sql", contents: "create table shop.items (id integer primary key);" },
  ]);
  expect((await migrate(client, files, { table: "shop.schema_migrations" })).applied).toHaveLength(2);
  expect((await client.query("select version from shop.schema_migrations order by 1", [])).rows).toEqual([{ version: 1 }, { version: 2 }]);
});

it("says which applied files have no checksum without writing one", async (): Promise<void> => {
  await client.exec(`create table schema_migrations (name text primary key, ${APPLIED_AT}); insert into schema_migrations (name) values ('0001_orders.sql')`);
  const files: readonly Migration[] = await parseMigrations(ORDER_FILES);
  expect((await migrationStatus(client, files)).withoutChecksum).toEqual(["0001_orders.sql"]);
  expect((await client.query("select 1 from information_schema.columns where table_name = 'schema_migrations' and column_name = 'checksum'", [])).rows).toEqual([]);
});

it("refuses a renamed file, and a table it cannot write", async (): Promise<void> => {
  await client.exec("create table schema_migrations (version text primary key, name text not null); insert into schema_migrations values ('0001', 'invoices')");
  await expect(migrationStatus(client, await parseMigrations(ORDER_FILES))).rejects.toThrow(/is not the file that was applied as 0001_invoices/);
  await client.exec("create table owned (name text primary key, applied_by text not null); create table other (at date)");
  await expect(migrationStatus(client, await parseMigrations(ORDER_FILES), { table: "owned" })).rejects.toMatchObject({ code: "unknown-table", message: expect.stringMatching(/applied_by/) as string });
  await expect(migrationStatus(client, await parseMigrations(ORDER_FILES), { table: "other" })).rejects.toMatchObject({ code: "unknown-table" });
  await expect(migrationStatus(client, await parseMigrations(ORDER_FILES), { table: 'x"; drop' })).rejects.toMatchObject({ code: "unknown-table" });
});
