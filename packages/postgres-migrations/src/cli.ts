#!/usr/bin/env node
import { parseArgs } from "node:util";
import { loadMigrations } from "./folder.js";
import { baseline, migrate, migrationStatus } from "./migrate.js";
import type { MigrateResult, MigrationStatus } from "./migrate.js";
import type { Migration } from "./migration.js";
import { fromPg } from "./sql-client.js";
import type { PgClientLike, SqlClient } from "./sql-client.js";

const USAGE: string = `usage: postgres-migrations up       [options]
       postgres-migrations status   [options]
       postgres-migrations baseline --through <file, number or none> [options]

  --dir <folder>      the folder of .sql files (migrations)
  --url-var <name>    the environment variable with the connection string (DATABASE_URL)
  --table <name>      the record table, as name or schema.name (schema_migrations)
  --ignore <file>     a .sql file in the folder that is not a migration; can be repeated
  --help              show this text

exit codes: 0 done, 1 refused or failed, 2 wrong usage`;

type Command = "up" | "status" | "baseline";

type Arguments = {
  readonly command: Command;
  readonly folder: string;
  readonly urlVariable: string;
  readonly table: string;
  readonly ignore: readonly string[];
  readonly through: string | undefined;
};

/** What this file uses of the `pg` package, which the project brings. */
interface PgConnection extends PgClientLike {
  connect(): Promise<unknown>;
  end(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): unknown;
}

class UsageError extends Error {}

function isCommand(value: string | undefined): value is Command {
  return value === "up" || value === "status" || value === "baseline";
}

function readArguments(argv: readonly string[]): Arguments {
  let parsed: { readonly values: Readonly<Record<string, string | boolean | readonly (string | boolean)[] | undefined>>; readonly positionals: readonly string[] };
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        dir: { type: "string", default: "migrations" },
        "url-var": { type: "string", default: "DATABASE_URL" },
        table: { type: "string", default: "schema_migrations" },
        ignore: { type: "string", multiple: true, default: [] },
        through: { type: "string" },
      },
    });
  } catch (error: unknown) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const command: string | undefined = parsed.positionals[0];
  const through: unknown = parsed.values["through"];
  const ignore: unknown = parsed.values["ignore"];
  if (!isCommand(command) || parsed.positionals.length > 1) throw new UsageError("Say up, status or baseline");
  if ((command === "baseline") !== (typeof through === "string")) throw new UsageError("--through goes with baseline, and baseline needs it");
  return {
    command,
    folder: String(parsed.values["dir"]),
    urlVariable: String(parsed.values["url-var"]),
    table: String(parsed.values["table"]),
    ignore: Array.isArray(ignore) ? ignore.map(String) : [],
    through: typeof through === "string" ? through : undefined,
  };
}

async function connect(urlVariable: string): Promise<PgConnection> {
  const connectionString: string | undefined = process.env[urlVariable];
  if (connectionString === undefined || connectionString === "") throw new UsageError(`${urlVariable} is not set`);
  let driver: typeof import("pg");
  try {
    driver = await import("pg");
  } catch (error: unknown) {
    throw new Error("Install pg in this project to use the command", { cause: error });
  }
  let connection: PgConnection = new driver.default.Client({ connectionString, application_name: "postgres-migrations" });
  // The query that was running reports a lost connection. Without a listener the same news would end the process first.
  connection.on("error", (): void => undefined);
  await connection.connect();
  return connection;
}

async function run(client: SqlClient, given: Arguments, migrations: readonly Migration[]): Promise<void> {
  if (given.command === "baseline") {
    const result: MigrateResult = await baseline(client, migrations, { table: given.table, through: given.through ?? "none" });
    console.log(`recorded ${String(result.applied.length)} as applied without running them`);
    return;
  }
  if (given.command === "up") {
    await migrate(client, migrations, { table: given.table, onApplied: (fileName: string): void => console.log(`applied ${fileName}`) });
  }
  const status: MigrationStatus = await migrationStatus(client, migrations, { table: given.table });
  for (const fileName of status.pending) console.log(`pending ${fileName}`);
  for (const fileName of status.withoutChecksum) console.log(`no checksum ${fileName}`);
  console.log(`${String(status.applied.length)} applied, ${String(status.pending.length)} pending`);
}

async function main(argv: readonly string[]): Promise<void> {
  if (argv.includes("--help")) {
    console.log(USAGE);
    return;
  }
  const given: Arguments = readArguments(argv);
  const migrations: readonly Migration[] = await loadMigrations(given.folder, { ignore: given.ignore });
  let connection: PgConnection = await connect(given.urlVariable);
  try {
    await run(fromPg(connection), given, migrations);
  } finally {
    await connection.end();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  if (error instanceof UsageError) console.error(USAGE);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
