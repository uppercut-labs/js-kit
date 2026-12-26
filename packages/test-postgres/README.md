# @uppercut-labs/test-postgres

A throwaway Postgres for tests, from whatever the machine has: an installed Postgres, PGlite, or a server you name. Each test gets its own database with the migrations already in it.

It also stands in for Neon's HTTP endpoint, so code that uses the `neon()` driver runs its real queries in a test with no network.

## Install

```sh
npm install --save-dev @uppercut-labs/test-postgres pg @types/pg
```

For machines without Postgres, add PGlite:

```sh
npm install --save-dev @electric-sql/pglite @electric-sql/pglite-socket
```

## Use

```ts
import { sqlFolder, startTestPostgres } from "@uppercut-labs/test-postgres";

const postgres = await startTestPostgres({ setup: sqlFolder("migrations") });

const database = await postgres.newDatabase();
await database.pool.query("insert into orders (cents) values ($1)", [500]);
const { rows } = await database.pool.query("select count(*) from orders");
console.log(postgres.engine, rows); // server [ { count: '1' } ]

await database.close();
await postgres.stop();
```

`setup` runs once. Every `newDatabase()` is a copy of what it made, so a test that deletes everything does not disturb the next one. A project with a migration runner of its own calls it there:

```ts
const postgres = await startTestPostgres({ setup: async ({ url }) => migrate(url) });
```

With Neon's HTTP driver:

```ts
import { neonConfig } from "@neondatabase/serverless";
import { neonFetch } from "@uppercut-labs/test-postgres";

neonConfig.fetchFunction = neonFetch(database);
```

Any connection string will do after that. `neonFetch` also takes a `Request`, so a Worker under test can have its outgoing requests answered by it.

## Options

| Option | What it is |
| --- | --- |
| `engine` | `server`, `pglite` or `url`. Left out: `url` when one is given, then an installed Postgres, then PGlite |
| `url` | A server where new databases may be made. An empty string counts as not given, so `process.env.TEST_DATABASE_URL` can be passed on |
| `setup` | Fills the first database. It gets `{ url, pool }` |
| `testHosts` | Hosts that hold only test databases, such as a hosted test branch |
| `extensions` | PGlite extensions. A server has what is installed on it |

## Exports

| Export | What it is |
| --- | --- |
| `startTestPostgres(options)` | `{ engine, newDatabase(), stop() }`. A database is `{ url, pool, close() }`, and `pool` is a real node-postgres pool on every engine |
| `sqlFolder(folder, { ignore })` | A setup that runs every `.sql` file of a folder in name order. Refuses an empty folder |
| `assertTestDatabase(url, { testHosts })` | Throws unless the database's name has `test` as a word (`shop_test`, not `latest`) or its host is listed. Call it before a suite empties tables in a database it did not make |
| `neonFetch(database)` | Answers Neon's HTTP protocol. Give it a function `(host) => database` when several databases sit behind one address |

## Rules it keeps

- A given `url` must be on this machine, or have `test` as a word in the database's name, or be in `testHosts`. The refusal names the host and the database and never the password.
- On a given server it only makes and removes databases whose names it made up. It never changes the one in the address.
- A server that it started ends with the test process, even when that process is killed.
- Started as root, as in most containers, the server runs as the `postgres` account.
- Two transactions never mix, on PGlite either. There the second one waits for the first.

## Limits

- PGlite is one session behind all connections. Settings made with `set`, temporary tables and session advisory locks are shared between them. A test about two sessions, such as one about locks, needs `engine: "server"`.
- PGlite may be a newer Postgres than the one in production. 0.6.4 says Postgres 19.
- `neonFetch` covers single queries and `transaction()`, with their isolation options. It does not check the password or a token, and it does not cover Neon's WebSocket `Pool` and `Client`.
- Installed Postgres is looked for in `PG_BIN`, `PATH`, `/usr/lib/postgresql`, Homebrew and Postgres.app. On Windows it is not looked for, so PGlite or a `url` is used.
- A test process that is killed while it uses a given `url` leaves its databases there. Their names start with `test_` and twelve hex digits. Postgres 13 or later is needed there.

## Tests

```sh
npm install && npm test
```

They need an installed Postgres. They run every engine, and the unmodified Neon driver 1.2 against `neonFetch`.

## License

MIT
