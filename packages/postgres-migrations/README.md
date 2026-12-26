# @uppercut-labs/postgres-migrations

Applies a folder of numbered `.sql` files to Postgres, each file once. It holds a lock, gives each file its own transaction, and stops when a file that was already applied has changed or is gone.

It runs over node-postgres, Neon's serverless driver and PGlite. If the database already has a `schema_migrations` table from another runner, it keeps using that table and runs none of those files again.

## Install

```sh
npm install @uppercut-labs/postgres-migrations
```

It has no dependencies. The command needs `pg` in the project. The library takes whichever client the project has.

## Use

```
migrations/
  0001_orders.sql
  0002_orders_index.sql
```

```sql
-- 0002_orders_index.sql
-- migrate: no-transaction
create index concurrently if not exists orders_cents on orders (cents);
```

```
$ npx postgres-migrations status
pending 0001_orders.sql
pending 0002_orders_index.sql
0 applied, 2 pending

$ npx postgres-migrations up
applied 0001_orders.sql
applied 0002_orders_index.sql
2 applied, 0 pending
```

After someone edits `0001_orders.sql`:

```
$ npx postgres-migrations up
0001_orders.sql is not the file that was applied. Put it back as it was and add a new migration for the change
```

From code:

```ts
import { Pool } from "@neondatabase/serverless";
import { migrate, withPoolClient } from "@uppercut-labs/postgres-migrations";
import { loadMigrations } from "@uppercut-labs/postgres-migrations/folder";

const migrations = await loadMigrations("migrations");
const { applied } = await withPoolClient(new Pool({ connectionString }), (client) => migrate(client, migrations));
```

## Command

| Command | What it does |
| --- | --- |
| `up` | Applies what is pending, then prints the state |
| `status` | Prints the state. Changes nothing |
| `baseline --through <file, number or none>` | Records files as applied without running them |

| Option | Default | What it is |
| --- | --- | --- |
| `--dir` | `migrations` | The folder |
| `--url-var` | `DATABASE_URL` | The environment variable with the connection string. The string is never printed |
| `--table` | `schema_migrations` | The record table, as `name` or `schema.name` |
| `--ignore` | | A `.sql` file in the folder that is not a migration. Can be repeated |

Exit codes: 0 done, 1 refused or failed, 2 wrong usage.

## Exports

| Export | What it is |
| --- | --- |
| `migrate(client, migrations, { table, waitMs, onApplied })` | Applies what is pending. Answers `{ applied }`, the files this run applied |
| `migrationStatus(client, migrations, { table })` | `{ applied, pending, withoutChecksum }`. Changes nothing |
| `baseline(client, migrations, { through, table })` | Records files without running them |
| `fromPg(client)` | A connected `pg` or Neon client. Refuses a pool, which could switch connections between statements |
| `withPoolClient(pool, work)` | One client from a `pg` or Neon pool for the whole run |
| `fromPglite(database)` | A PGlite database |
| `parseMigrations(files)` | The same checks for `{ fileName, contents }` pairs built into a bundle, where there is no folder |
| `loadMigrations(folder, { ignore })` | From `/folder`. Reads a folder, so it needs Node |
| `MigrationError` | Has a `code` and, when it is about one file, a `fileName` |

`MigrationError.code` is `bad-file`, `changed`, `missing-file`, `failed`, `locked`, `no-record`, `unknown-table` or `pooled`. The main entry uses nothing from Node, so it can run in a Cloudflare Worker.

## Record tables it takes over

It looks at the columns and at the rows, and writes new rows the same way.

| Key column | Holds | Checksum column |
| --- | --- | --- |
| `name`, `id` or `version`, text | `0001_orders.sql` or `0001_orders` | `checksum`, `sha256` or none |
| `version`, text, beside a `name` column | `0001` and `orders` | `checksum`, `sha256` or none |
| `version`, integer | `1` | `checksum`, `sha256` or none |

- When the table has no checksum column, `up` adds one named `checksum` that may be empty, and fills it from the files as they are now. An older runner can still write to the table. `status` lists these files as `no checksum` before that.
- When the first migration makes the table itself, that table is used.
- When there is no such table, it makes `(name, checksum, applied_at)`.

A database that has tables but no record table is refused, because its files ran some other way. Look at which files it already has, then:

```sh
npx postgres-migrations baseline --through 0002_orders_index.sql
```

Use `--through none` to start beside tables that belong to something else.

## Rules it keeps

- A file and its row commit together. A run that is killed between the two leaves neither.
- Two runners may start together. Each file is looked up again after the lock is taken. The second runner waits up to 60 seconds (`waitMs`).
- The lock is asked for again and again rather than waited on inside Postgres. A waiting statement would block `CREATE INDEX CONCURRENTLY` in the other runner, and that index build would block the waiter.
- The checksum is SHA-256 of the text with LF line endings and no byte order mark. A checksum that another runner took from the raw bytes, or from a CRLF checkout, still matches.
- A file goes to Postgres whole, so function bodies, strings and comments may hold semicolons.
- One `BEGIN;` and `COMMIT;` around a whole file is taken off. Any other transaction statement is refused before anything runs.
- A `-- migrate: no-transaction` file runs one statement at a time. After a crash it starts again from its first statement, so every statement must be safe to repeat. For concurrent indexes that is checked: `IF NOT EXISTS` and `IF EXISTS` are required, and a half-built index left by an earlier try is dropped and built again.
- A migration that changes `search_path` changes it for itself only.
- Two files with one number, a `.sql` file with no number, an empty file and an empty folder are refused.

## Limits

- Forward only. There are no down files.
- A pending file with a lower number than an applied one still runs, which is what happens when two branches merge.
- Behind a transaction pooler (Neon's `-pooler` host) ordinary files work. A no-transaction file needs the direct host, and is refused when the connection is seen to change.
- Postgres 11 or later.
- Two runs over one connection take turns. Other queries on that same connection during a run are not kept apart.

## Tests

```sh
npm install && npm test
```

The tests start their own Postgres server from `/usr/lib/postgresql`, Homebrew or `PG_BIN`, and stop it afterwards. They need Node 22.18 or later.

## License

MIT
