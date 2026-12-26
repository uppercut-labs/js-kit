import { parseMigrations } from "../src/index.js";
import type { Migration, MigrationFile } from "../src/index.js";

/** A plpgsql body, a string and a comment that all hold semicolons, then a table that cannot be made twice. */
export const ORDERS: string = `-- Orders; and their totals.
create table orders (id integer primary key, cents integer not null, note text not null default 'x;y');
create function add_order(new_id integer, new_cents integer) returns integer language plpgsql as $body$
begin
  insert into orders (id, cents) values (new_id, new_cents);
  if new_cents < 0 then raise exception 'negative; not allowed'; end if;
  return new_id;
end;
$body$;
`;
export const REFUNDS: string = "create table refunds (id integer primary key, order_id integer not null references orders (id));\ninsert into orders (id, cents) values (1, 500);\n";
export const NOTES: string = "alter table refunds add column reason text;\n";

export const ORDER_FILES: readonly MigrationFile[] = [
  { fileName: "0001_orders.sql", contents: ORDERS },
  { fileName: "0002_refunds.sql", contents: REFUNDS },
];

export const THREE_FILES: readonly MigrationFile[] = [...ORDER_FILES, { fileName: "0003_notes.sql", contents: NOTES }];

export async function oneMigration(fileName: string, contents: string): Promise<readonly Migration[]> {
  return parseMigrations([{ fileName, contents }]);
}

export function withCrlf(files: readonly MigrationFile[]): readonly MigrationFile[] {
  return files.map((file: MigrationFile): MigrationFile => ({ ...file, contents: file.contents.replaceAll("\n", "\r\n") }));
}
