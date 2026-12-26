# @uppercut-labs/sqlite-schema-ladder

Brings an app's own SQLite file up to the newest schema when the app opens it. The version is SQLite's `PRAGMA user_version`. All pending steps run in one transaction, so the file ends up at the newest version or exactly as it was. A file from a newer build, or from another app, is refused and not changed.

The Python package `uppercut-sqlite-schema-ladder` and the Swift library in swift-kits keep the same rule and pass the same cases, `cases/ladder.json`.

## Install

```sh
npm install @uppercut-labs/sqlite-schema-ladder
```

For `node:sqlite` or better-sqlite3. No dependencies.

## Use

```ts
import { DatabaseSync } from "node:sqlite";
import { climbSchema } from "@uppercut-labs/sqlite-schema-ladder";

const database = new DatabaseSync("notes.sqlite", { timeout: 5000 });
const climb = climbSchema(database, {
  applicationId: 1195724359,
  steps: [
    "create table notes (id integer primary key, title text not null)",
    "alter table notes add column body text not null default ''",
  ],
});
console.log(climb); // { from: 0, to: 2 }
```

To make a backup before a file changes, ask first:

```ts
if (inspectSchema(database, ladder).kind === "behind") database.exec("vacuum into 'notes.before.sqlite'");
climbSchema(database, ladder);
```

## Exports

| Name | What it is |
| --- | --- |
| `climbSchema(database, ladder)` | Runs the pending steps. Answers the version before and after |
| `inspectSchema(database, ladder)` | `fresh`, `current` or `behind`, with the version. Changes nothing |
| `SchemaError` | Has a code: see below |
| `stepsFromFolder(folder)`, from `/folder` | Reads `0001_first.sql`, `0002_next.sql` as steps, and refuses a gap in the numbers |

A ladder has:

| Field | What it is |
| --- | --- |
| `steps` | The changes in order. Each is SQL, or a function that gets the connection. A step's place is its version. Only add at the end: a released step is never edited, moved or taken out |
| `applicationId` | Optional. A number that marks the file as this app's, kept in `PRAGMA application_id` |
| `recognize` | Optional. A function for files from before this package. It is asked about a file that has tables and no mark, and answers the version its schema really is at, or nothing when it is not this app's file |

| Code | When | The file |
| --- | --- | --- |
| `newer` | Its version is higher than the ladder | Not touched |
| `not-ours` | It has another app's mark, or tables that nothing accounts for | Not touched |
| `step-failed` | A step gave an error, or ended the transaction, or was async | As it was, unless the step itself committed |
| `broken-references` | The steps left a row pointing at a row that is not there | As it was |
| `bad-ladder` | The ladder has no steps or a mark SQLite cannot keep | Not touched |

## Rules it keeps

- The version is read again after the write lock is taken. When two processes open the same old file, one climbs and the other finds it done.
- A process that is killed in a step leaves the old file, and the next start climbs it.
- Foreign keys are off while the steps run, because `drop table` would otherwise fail, or delete the rows that point at the table with `on delete cascade`. All references are checked before the commit, and the connection gets its setting back.
- A file with an `application_id` of its own is never taken over, whatever `recognize` answers.
- An app with no `applicationId` trusts any version above 0 that it knows. Set one in a new app.
- An app that adds an `applicationId` later needs `recognize` for its older files, or it will refuse them.

## Limits

- It cannot see that a released step was edited. Test each older version as below, and keep released steps as they are.
- It does not wait for a lock by itself. Set a busy timeout on the connection when two processes may open the file.
- Set `journal_mode` after climbing, so that a refused file keeps its own.
- It does not go down again. An older build refuses the file.
- A `delete` in a step does not cascade, because foreign keys are off. The step deletes the rows that point there itself.
- The connection must have no transaction open.

## Test your own ladder

A file at version 2 is what the first two steps make, so every older version can be tested without keeping old files:

```ts
for (let version = 1; version < ladder.steps.length; version += 1) {
  const old = new DatabaseSync(":memory:");
  climbSchema(old, { ...ladder, steps: ladder.steps.slice(0, version) });
  old.exec("insert into notes (title) values ('kept')");
  climbSchema(old, ladder);
}
```

## Tests

```sh
npm install && npm test
```

## License

MIT
