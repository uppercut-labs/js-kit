import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadMigrations } from "../src/folder.js";
import { fromPg, migrate, migrationStatus, parseMigrations, withPoolClient } from "../src/index.js";
import type { Migration, MigrateResult, MigrationFile, SqlClient, SqlRow, SqlRows } from "../src/index.js";
import { openPg } from "./drivers.js";
import type { Opened } from "./drivers.js";
import { ORDER_FILES, THREE_FILES } from "./files.js";
import { startPostgres } from "./real-postgres.js";
import type { RealPostgres } from "./real-postgres.js";

let postgres: RealPostgres;
let url: string;
let first: Opened;
let second: Opened;
let folder: string;

beforeAll(async (): Promise<void> => {
  postgres = await startPostgres();
});
afterAll((): void => postgres.stop());
beforeEach(async (): Promise<void> => {
  url = await postgres.newDatabase();
  first = await openPg(url);
  second = await openPg(url);
  folder = mkdtempSync(join(tmpdir(), "migrations-"));
});
afterEach(async (): Promise<void> => {
  await first.close();
  await second.close();
  rmSync(folder, { recursive: true });
});

type Ending = {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
};

async function runNode(program: string, args: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Ending> {
  let child: ChildProcess = spawn(process.execPath, [fileURLToPath(new URL(program, import.meta.url)), ...args], { env: { ...process.env, ...env } });
  let stdout: string = "";
  let stderr: string = "";
  child.stdout?.on("data", (data: Buffer): void => void (stdout += data.toString()));
  child.stderr?.on("data", (data: Buffer): void => void (stderr += data.toString()));
  return new Promise<Ending>((resolve: (ending: Ending) => void): unknown =>
    child.on("close", (code: number | null, signal: string | null): void => resolve({ code, signal, stdout, stderr })),
  );
}

function writeFiles(files: readonly MigrationFile[]): void {
  for (const file of files) writeFileSync(join(folder, file.fileName), file.contents);
}

async function indexes(client: SqlClient): Promise<readonly SqlRow[]> {
  return (await client.query("select c.relname::text as name, i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname like 'orders_c%'", [])).rows;
}

const INDEX_FILE: MigrationFile = {
  fileName: "0003_index.sql",
  contents: "-- migrate: no-transaction\ncreate unique index concurrently if not exists orders_cents on orders (cents);\n",
};

describe("two runners starting together", (): void => {
  it("apply each file once between them", async (): Promise<void> => {
    const slow: readonly MigrationFile[] = Array.from({ length: 8 }, (_: unknown, index: number): MigrationFile => ({
      fileName: `000${String(index + 1)}_step.sql`,
      contents: `create table step_${String(index + 1)} (id int); select pg_sleep(0.05);`,
    }));
    const migrations: readonly Migration[] = await parseMigrations(slow);
    const results: readonly MigrateResult[] = await Promise.all([migrate(first.client, migrations), migrate(second.client, migrations)]);
    const applied: readonly string[] = results.flatMap((result: MigrateResult): readonly string[] => result.applied);
    expect([...applied].sort()).toEqual(slow.map((file: MigrationFile): string => file.fileName));
    expect((await migrationStatus(first.client, migrations)).pending).toEqual([]);
  });

  it("do not lock each other out over an index built concurrently", async (): Promise<void> => {
    const migrations: readonly Migration[] = await parseMigrations([
      { fileName: "0001_orders.sql", contents: "create table orders (cents int); insert into orders select generate_series(1, 400000);" },
      { fileName: "0002_index.sql", contents: "-- migrate: no-transaction\ncreate index concurrently if not exists orders_cents on orders (cents);" },
      { fileName: "0003_after.sql", contents: "create table after_index (id int);" },
    ]);
    const results: readonly MigrateResult[] = await Promise.all([migrate(first.client, migrations), migrate(second.client, migrations)]);
    expect(results.flatMap((result: MigrateResult): readonly string[] => result.applied)).toHaveLength(3);
    expect(await indexes(first.client)).toEqual([{ name: "orders_cents", valid: true }]);
  });

  it("give up after the wait when the other never finishes", async (): Promise<void> => {
    const stuck: readonly Migration[] = await parseMigrations([{ fileName: "0001_slow.sql", contents: "select pg_sleep(2)" }]);
    const running: Promise<MigrateResult> = migrate(first.client, stuck);
    await new Promise<void>((resolve: () => void): unknown => setTimeout(resolve, 300));
    await expect(migrate(second.client, stuck, { waitMs: 200 })).rejects.toMatchObject({ code: "locked" });
    await expect(running).resolves.toEqual({ applied: ["0001_slow.sql"] });
    await expect(migrate(second.client, stuck)).resolves.toEqual({ applied: [] });
  });
});

describe("a runner that is killed", (): void => {
  it("between a file and its record leaves neither, and the next run applies it", async (): Promise<void> => {
    writeFiles(THREE_FILES);
    expect((await runNode("./killed-runner.ts", [url, folder, "0002_refunds.sql"])).signal).toBe("SIGKILL");
    const migrations: readonly Migration[] = await loadMigrations(folder);
    expect(await migrate(first.client, migrations)).toEqual({ applied: ["0002_refunds.sql", "0003_notes.sql"] });
    expect((await first.client.query("select count(*)::int as n from orders", [])).rows).toEqual([{ n: 1 }]);
  });

  it("after an index was built concurrently but before its record can run again", async (): Promise<void> => {
    writeFiles([...ORDER_FILES, INDEX_FILE]);
    expect((await runNode("./killed-runner.ts", [url, folder, "0003_index.sql"])).signal).toBe("SIGKILL");
    expect(await indexes(first.client)).toEqual([{ name: "orders_cents", valid: true }]);
    expect(await migrate(first.client, await loadMigrations(folder))).toEqual({ applied: ["0003_index.sql"] });
  });
});

it("builds a broken concurrent index again instead of taking it for a finished one", async (): Promise<void> => {
  const migrations: readonly Migration[] = await parseMigrations([...ORDER_FILES, INDEX_FILE]);
  await migrate(first.client, migrations.slice(0, 2));
  await first.client.exec("insert into orders (id, cents) values (2, 500)");
  await expect(migrate(first.client, migrations)).rejects.toMatchObject({ code: "failed", message: expect.stringMatching(/could not create unique index/) as string });
  expect(await indexes(first.client)).toEqual([{ name: "orders_cents", valid: false }]);

  await first.client.exec("delete from orders where id = 2");
  expect(await migrate(second.client, migrations)).toEqual({ applied: ["0003_index.sql"] });
  expect(await indexes(first.client)).toEqual([{ name: "orders_cents", valid: true }]);
});

/** A connection behind a transaction pooler: each transaction may land on another session, and so may each query outside one. */
function pooledClient(): SqlClient {
  let turn: number = 0;
  let isInTransaction: boolean = false;

  function session(): SqlClient {
    if (!isInTransaction) turn += 1;
    return (turn % 2 === 0 ? first : second).client;
  }
  return {
    query: (text: string, parameters: readonly unknown[]): Promise<SqlRows> => session().query(text, parameters),
    async exec(text: string): Promise<void> {
      await session().exec(text);
      if (text === "begin") isInTransaction = true;
      if (text === "commit" || text === "rollback") isInTransaction = false;
    },
  };
}

it("works through a transaction pooler, except for a no-transaction file", async (): Promise<void> => {
  const pooled: SqlClient = pooledClient();
  expect((await migrate(pooled, await parseMigrations(ORDER_FILES))).applied).toHaveLength(2);
  await expect(migrate(pooled, await parseMigrations([...ORDER_FILES, INDEX_FILE]))).rejects.toMatchObject({ code: "pooled" });
});

it("takes one client from a pool, and closes it after a failure", async (): Promise<void> => {
  let pool: pg.Pool = new pg.Pool({ connectionString: url });
  expect((): unknown => fromPg(pool)).toThrow(/use withPoolClient/);
  const good: readonly Migration[] = await parseMigrations(ORDER_FILES);
  await withPoolClient(pool, (client: SqlClient): Promise<MigrateResult> => migrate(client, good));
  expect(pool.totalCount).toBe(1);
  const bad: readonly Migration[] = await parseMigrations([...ORDER_FILES, { fileName: "0003_bad.sql", contents: "select 1 / 0" }]);
  await expect(withPoolClient(pool, (client: SqlClient): Promise<MigrateResult> => migrate(client, bad))).rejects.toThrow(/division by zero/);
  expect(pool.totalCount).toBe(0);
  await pool.end();
});

describe("the command", (): void => {
  const cli: string = "../dist/cli.js";

  it("shows, applies and records", async (): Promise<void> => {
    writeFiles(ORDER_FILES);
    const env: Readonly<Record<string, string>> = { TEST_URL: url };
    const options: readonly string[] = ["--dir", folder, "--url-var", "TEST_URL"];
    expect(await runNode(cli, ["status", ...options], env)).toMatchObject({ code: 0, stdout: "pending 0001_orders.sql\npending 0002_refunds.sql\n0 applied, 2 pending\n" });
    expect(await runNode(cli, ["up", ...options], env)).toMatchObject({ code: 0, stdout: "applied 0001_orders.sql\napplied 0002_refunds.sql\n2 applied, 0 pending\n" });
    const twice: Ending = await runNode(cli, ["baseline", "--through", "0001", ...options], env);
    expect(twice).toMatchObject({ code: 1, stderr: expect.stringMatching(/already says what is applied/) as string });
    expect(await runNode(cli, ["baseline", "--through", "0001", "--table", "ops.done", ...options], env)).toMatchObject({ code: 0, stdout: "recorded 1 as applied without running them\n" });
  });

  it("fails with 1 for a database or a file it cannot use, and 2 for wrong usage", async (): Promise<void> => {
    const env: Readonly<Record<string, string>> = { TEST_URL: "postgres://tester:hunter2@127.0.0.1:1/none", EMPTY: "" };
    expect(await runNode(cli, ["up", "--dir", folder, "--url-var", "TEST_URL"], env)).toMatchObject({ code: 1, stderr: expect.stringMatching(/no migration files/) as string });
    writeFiles(ORDER_FILES);
    const refused: Ending = await runNode(cli, ["up", "--dir", folder, "--url-var", "TEST_URL"], env);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/ECONNREFUSED/);
    expect(refused.stderr).not.toMatch(/hunter2/);
    expect((await runNode(cli, ["up", "--dir", folder, "--url-var", "EMPTY"], env)).code).toBe(2);
    expect((await runNode(cli, ["down"], env)).code).toBe(2);
    expect((await runNode(cli, ["up", "--through", "0001"], env)).code).toBe(2);
    expect((await runNode(cli, ["baseline"], env)).code).toBe(2);
    expect((await runNode(cli, ["up", "--colour"], env)).code).toBe(2);
  });
});
