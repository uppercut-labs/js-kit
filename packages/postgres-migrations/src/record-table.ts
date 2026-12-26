import { MigrationError } from "./migration-error.js";
import type { Migration } from "./migration.js";
import type { SqlClient, SqlRow } from "./sql-client.js";

const DEFAULT_TABLE: string = "schema_migrations";
const TABLE_NAME: RegExp = /^(?:([a-z_][a-z0-9_]*)\.)?([a-z_][a-z0-9_]*)$/;

/** Where the record is kept, fixed for a whole run whatever a migration does to `search_path`. */
export type TableAddress = {
  readonly schema: string;
  readonly table: string;
  /** Quoted and ready to put into SQL. */
  readonly sql: string;
};

/** The columns a record table has, in any of the shapes earlier runners made. */
type TableLayout = {
  /** The column that says which file a row is about. */
  readonly keyColumn: "version" | "name" | "id";
  readonly isKeyNumeric: boolean;
  /** A second column with the name without its number, next to a `version` key. */
  readonly hasNameColumn: boolean;
  readonly checksumColumn: "checksum" | "sha256" | undefined;
};

/** How a text key names its file: `0001_first.sql`, `0001_first` or `0001`. */
export type KeyForm = "file" | "label" | "version";

type RecordRow = {
  readonly key: string;
  readonly name: string | undefined;
  readonly checksum: string | undefined;
};

/** What the database says about a folder of migrations. */
export type RecordState = {
  /** Undefined when there is no record table yet. */
  readonly layout: TableLayout | undefined;
  /** Undefined when no row shows it yet. */
  readonly keyForm: KeyForm | undefined;
  readonly applied: readonly Migration[];
  readonly pending: readonly Migration[];
  /** Applied before their checksum was kept, so an edit to one of these cannot be seen. */
  readonly withoutChecksum: readonly Migration[];
};

function quoted(name: string): string {
  return `"${name}"`;
}

export function labelOf(migration: Migration): string {
  return migration.fileName.slice(0, -".sql".length);
}

export async function findTable(client: SqlClient, table: string = DEFAULT_TABLE): Promise<TableAddress> {
  const match: RegExpExecArray | null = TABLE_NAME.exec(table);
  const tableName: string | undefined = match?.[2];
  if (tableName === undefined) {
    throw new MigrationError("unknown-table", `"${table}" is not a table name of the form name or schema.name in lower case`);
  }
  let schema: string | undefined = match?.[1];
  if (schema === undefined) {
    const { rows }: { readonly rows: readonly SqlRow[] } = await client.query(
      `select coalesce((select n.nspname from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where c.oid = to_regclass($1)), current_schema())::text as schema`,
      [quoted(tableName)],
    );
    const found: unknown = rows[0]?.["schema"];
    if (typeof found !== "string") throw new MigrationError("unknown-table", "The connection's search_path names no schema that exists");
    schema = found;
  }
  return { schema, table: tableName, sql: `${quoted(schema.replaceAll('"', '""'))}.${quoted(tableName)}` };
}

async function readLayout(client: SqlClient, address: TableAddress): Promise<TableLayout | undefined> {
  const { rows }: { readonly rows: readonly SqlRow[] } = await client.query(
    `select a.attname::text as name, format_type(a.atttypid, null) as type, a.attnotnull and not a.atthasdef and a.attidentity = '' as required
     from pg_catalog.pg_attribute a where a.attrelid = to_regclass($1) and a.attnum > 0 and not a.attisdropped`,
    [address.sql],
  );
  if (rows.length === 0) return undefined;
  const types: ReadonlyMap<string, string> = new Map(rows.map((row: SqlRow): [string, string] => [String(row["name"]), String(row["type"])]));
  const keyColumn: "version" | "name" | "id" | undefined = (["version", "name", "id"] as const).find((name: string): boolean => types.has(name));
  const keyType: string = keyColumn === undefined ? "" : (types.get(keyColumn) ?? "");
  const isKeyNumeric: boolean = ["integer", "bigint", "smallint"].includes(keyType);
  const isKeyText: boolean = ["text", "character varying"].includes(keyType);
  if (keyColumn === undefined || !(isKeyNumeric || isKeyText)) {
    throw new MigrationError("unknown-table", `${address.sql} has no version, name or id column that could name a file`);
  }
  const checksumColumn: "checksum" | "sha256" | undefined = (["checksum", "sha256"] as const).find((name: string): boolean => types.has(name));
  const hasNameColumn: boolean = keyColumn === "version" && types.has("name");
  const written: readonly string[] = [keyColumn, checksumColumn ?? "", hasNameColumn ? "name" : ""];
  const unknown: SqlRow | undefined = rows.find((row: SqlRow): boolean => row["required"] === true && !written.includes(String(row["name"])));
  if (unknown !== undefined) {
    throw new MigrationError("unknown-table", `${address.sql} needs a value for ${String(unknown["name"])}, which this package does not know how to fill`);
  }
  return { keyColumn, isKeyNumeric, hasNameColumn, checksumColumn };
}

async function readRows(client: SqlClient, address: TableAddress, layout: TableLayout): Promise<readonly RecordRow[]> {
  const nameColumn: string = layout.hasNameColumn ? "name" : "null";
  const { rows }: { readonly rows: readonly SqlRow[] } = await client.query(
    `select ${layout.keyColumn}::text as key, ${nameColumn}::text as name, ${layout.checksumColumn ?? "null"}::text as checksum from ${address.sql} order by 1`,
    [],
  );
  return rows.map(
    (row: SqlRow): RecordRow => ({
      key: String(row["key"]),
      name: typeof row["name"] === "string" ? row["name"] : undefined,
      checksum: typeof row["checksum"] === "string" ? row["checksum"] : undefined,
    }),
  );
}

function keyOf(migration: Migration, form: KeyForm): string {
  switch (form) {
    case "file":
      return migration.fileName;
    case "label":
      return labelOf(migration);
    case "version":
      return migration.version;
    default:
      return assertNever(form);
  }
}

function assertNever(value: never): never {
  throw new Error("Unexpected key form");
}

const KEY_FORMS: readonly KeyForm[] = ["file", "label", "version"];

/** The form the newest row uses. */
function keyFormOf(rows: readonly RecordRow[], migrations: readonly Migration[]): KeyForm | undefined {
  const last: RecordRow | undefined = rows.at(-1);
  return KEY_FORMS.find((form: KeyForm): boolean => migrations.some((migration: Migration): boolean => keyOf(migration, form) === last?.key));
}

function isRowFor(row: RecordRow, layout: TableLayout, migration: Migration): boolean {
  if (layout.isKeyNumeric) return BigInt(row.key) === BigInt(migration.version);
  return KEY_FORMS.some((form: KeyForm): boolean => keyOf(migration, form) === row.key);
}

/** Matches every row to its file. Throws when a row has no file, or when a file is not the one that ran. */
export async function readRecord(client: SqlClient, address: TableAddress, migrations: readonly Migration[]): Promise<RecordState> {
  const layout: TableLayout | undefined = await readLayout(client, address);
  const rows: readonly RecordRow[] = layout === undefined ? [] : await readRows(client, address, layout);
  let applied: Set<Migration> = new Set();
  let withoutChecksum: Set<Migration> = new Set();
  for (const row of rows) {
    const migration: Migration | undefined = migrations.find(
      (candidate: Migration): boolean => layout !== undefined && isRowFor(row, layout, candidate),
    );
    if (migration === undefined) {
      throw new MigrationError("missing-file", `The database has migration ${row.key}, which is not in the folder. Use the source that holds it`);
    }
    const isRenamed: boolean = row.name !== undefined && ![migration.name, labelOf(migration), migration.fileName].includes(row.name);
    if (isRenamed || (row.checksum !== undefined && !migration.knownChecksums.includes(row.checksum))) {
      throw new MigrationError(
        "changed",
        `${migration.fileName} is not the file that was applied${isRenamed ? ` as ${row.key}_${row.name ?? ""}` : ""}. Put it back as it was and add a new migration for the change`,
        migration.fileName,
      );
    }
    applied.add(migration);
    if (row.checksum === undefined) withoutChecksum.add(migration);
  }
  return {
    layout,
    keyForm: keyFormOf(rows, migrations),
    applied: migrations.filter((migration: Migration): boolean => applied.has(migration)),
    pending: migrations.filter((migration: Migration): boolean => !applied.has(migration)),
    withoutChecksum: migrations.filter((migration: Migration): boolean => withoutChecksum.has(migration)),
  };
}

/** The tables already in the record's schema, extension tables left out. */
export async function tablesBeside(client: SqlClient, address: TableAddress): Promise<readonly string[]> {
  const { rows }: { readonly rows: readonly SqlRow[] } = await client.query(
    `select c.relname::text as name from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relkind in ('r', 'p')
       and not exists (select 1 from pg_catalog.pg_depend d where d.classid = 'pg_catalog.pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
     order by 1`,
    [address.schema],
  );
  return rows.map((row: SqlRow): string => String(row["name"]));
}

function valuesFor(migration: Migration, layout: TableLayout, form: KeyForm): Readonly<Record<string, string>> {
  return {
    [layout.keyColumn]: layout.isKeyNumeric ? BigInt(migration.version).toString() : keyOf(migration, form),
    ...(layout.hasNameColumn ? { name: migration.name } : {}),
    ...(layout.checksumColumn === undefined ? {} : { [layout.checksumColumn]: migration.checksum }),
  };
}

export async function createTable(client: SqlClient, address: TableAddress): Promise<void> {
  const { rows }: { readonly rows: readonly SqlRow[] } = await client.query("select 1 as present from pg_catalog.pg_namespace where nspname = $1", [address.schema]);
  if (rows.length === 0) await client.exec(`create schema ${quoted(address.schema)}`);
  await client.exec(`create table ${address.sql} (name text primary key, checksum text not null, applied_at timestamptz not null default now())`);
}

/** Writes one row in the shape the table has. Makes the table first when the migrations did not. */
export async function recordMigration(client: SqlClient, address: TableAddress, migration: Migration, usedForm: KeyForm | undefined): Promise<void> {
  let layout: TableLayout | undefined = await readLayout(client, address);
  if (layout === undefined) {
    await createTable(client, address);
    layout = await readLayout(client, address);
  }
  if (layout === undefined) throw new MigrationError("unknown-table", `${address.sql} could not be made`);
  if (layout.checksumColumn === undefined) {
    await client.exec(`alter table ${address.sql} add column checksum text`);
    layout = { ...layout, checksumColumn: "checksum" };
  }
  const keyForm: KeyForm = usedForm ?? (layout.hasNameColumn ? "version" : "file");
  const values: Readonly<Record<string, string>> = valuesFor(migration, layout, keyForm);
  const columns: readonly string[] = Object.keys(values);
  await client.query(
    `insert into ${address.sql} (${columns.join(", ")}) values (${columns.map((_: string, index: number): string => `$${String(index + 1)}`).join(", ")})`,
    Object.values(values),
  );
}

/** Gives the rows of an older runner the checksums it did not keep, from the files as they are now. */
export async function keepChecksums(client: SqlClient, address: TableAddress, state: RecordState): Promise<void> {
  const layout: TableLayout | undefined = state.layout;
  if (layout === undefined || state.withoutChecksum.length === 0) return;
  if (layout.checksumColumn === undefined) await client.exec(`alter table ${address.sql} add column checksum text`);
  for (const migration of state.withoutChecksum) {
    const keys: readonly string[] = layout.isKeyNumeric
      ? [BigInt(migration.version).toString()]
      : KEY_FORMS.map((form: KeyForm): string => keyOf(migration, form));
    await client.query(`update ${address.sql} set ${layout.checksumColumn ?? "checksum"} = $1 where ${layout.keyColumn}::text = any($2::text[])`, [
      migration.checksum,
      keys,
    ]);
  }
}
