# @uppercut-labs/test-d1

A Cloudflare D1 binding for tests, with a folder of migrations already in it. There are two: a fast one over `node:sqlite`, and the true one that Miniflare makes in `workerd`, the runtime Cloudflare runs. One suite holds both to the same answers.

## Install

```sh
npm install --save-dev @uppercut-labs/test-d1 @cloudflare/workers-types
```

Add `miniflare` (5 or later) for `workerdD1`. The fast one needs nothing else, only Node 22.16 or later.

## Use

```ts
import { sqliteD1 } from "@uppercut-labs/test-d1";

const { d1, sqlite, close } = await sqliteD1({ migrations: "migrations" });

const { results, meta } = await d1.prepare("insert into orders (cents) values (?) returning id").bind(500).run();
console.log(results, meta.changes); // [ { id: 1 } ] 1
console.log(sqlite.prepare("select count(*) as n from orders").get().n); // 1

await close();
```

Give `d1` to the Worker as its binding: `worker.fetch(request, { DB: d1 }, context)`.

To run the same tests in `workerd`, change the function:

```ts
import { sqliteD1, workerdD1 } from "@uppercut-labs/test-d1";

const open = process.env.TRUE_D1 === "1" ? workerdD1 : sqliteD1;
```

## Exports

| Export | What it is |
| --- | --- |
| `sqliteD1(options)` | `{ d1, sqlite, close() }`. In memory, ready in milliseconds. `sqlite` is the `DatabaseSync` underneath |
| `workerdD1(options)` | `{ d1, close() }`. Takes about half a second to start |
| `bindSqlite(sqlite)` | The same binding over a `DatabaseSync` that the test already has, such as a restored backup |

| Option | What it is |
| --- | --- |
| `migrations` | A folder of `.sql` files, run in the order of their numbers |
| `sql` | SQL to run after them, such as a schema that a library exports, or rows for every test |

Migrations go in through the binding, one batch for each file. A file that D1 would refuse, such as one with `BEGIN`, is refused here too, and the error names the file. A folder with no `.sql` files and a file with no SQL are refused.

## What the fast one does like D1

Each line is tested on both.

| Behaviour | What happens |
| --- | --- |
| `run()` and `all()` | The same result. `results` has rows for a `SELECT` or `RETURNING` and is empty otherwise |
| `meta.changes` | 0 for a read. Counts rows that triggers changed |
| `meta.last_row_id`, `meta.changed_db` | As D1 gives them |
| `first()` | The row, one column of it, or null. A column that is not there is `D1_COLUMN_NOTFOUND` |
| `raw()` | Arrays, with the column names first on request. Two columns with one name both stay |
| `bind()` | Replaces earlier values and leaves the statement it was called on alone |
| Value types | A blob comes back as an array of numbers, a boolean as 0 or 1, `NaN` as null. `undefined`, a bigint, a date and an object are `D1_TYPE_ERROR` |
| Number of values | Too few or too many is an error. `node:sqlite` alone would put null in for a missing one |
| `batch()` | One transaction. Two batches that start together never mix |
| Several statements in one `prepare()` | All run, the last gives the rows, and only the last may take values. `node:sqlite` alone would run the first and skip the rest |
| `exec()` | Each line is a query of its own, so a statement over two lines is an error |
| Foreign keys | Always on. `defer_foreign_keys` works inside a batch |
| Errors | `D1_ERROR:`, SQLite's own message, then the code, as in `UNIQUE constraint failed: orders.email: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)` |
| Refused | `BEGIN` and the like, `ATTACH`, temporary tables, every pragma D1 does not list, `sqlite_version()` |
| Limits | 100 values for a statement, and 100,000 bytes of SQL |

## What it does not do like D1

Use `workerdD1`, or a real D1 database, when a test is about one of these.

- `meta.rows_read` and `meta.rows_written` are -1. SQLite does not count them the way D1 bills them. Durations are 0.
- `withSession()` and `dump()` throw.
- An error leaves out D1's "at offset 13".
- A pragma that D1 forgets after each transaction, such as `case_sensitive_like`, stays on.
- The limits on columns, on the length of a `LIKE` pattern, on the depth of an expression, and on row, result and database size are SQLite's own and not D1's.
- Nothing is slow and nothing fails by chance. A real D1 can time out, be overloaded and lose a connection.
- The SQLite version is Node's.

`workerdD1` is not Cloudflare's network either. It has no replicas, no size limits and none of the limits on queries for each request.

## Tests

```sh
npm install && npm test
```

One suite runs on both engines, so the fast one cannot drift from `workerd` unseen. The behaviour was read from `workerd` first and compared with [Cloudflare's D1 documentation](https://developers.cloudflare.com/d1/worker-api/). The two differ in one place: the documentation says a boolean is stored as `INTEGER`, and `workerd` binds it as a real number, as this package does. In an `INTEGER` column it is an integer either way.

## License

MIT
