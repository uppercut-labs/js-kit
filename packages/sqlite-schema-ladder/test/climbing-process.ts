// Climbs one file and says "in step 2" when it is there. "stay" holds that step for two seconds, and "stop" waits in it to be killed.
// usage: node climbing-process.ts <file> <climb, stay or stop>
import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { climbSchema } from "../dist/index.js";
import type { Climb } from "../dist/index.js";

const [file, action]: readonly string[] = process.argv.slice(2);
if (file === undefined) throw new Error("usage: climbing-process.ts <file> <climb, stay or stop>");
let database: DatabaseSync = new DatabaseSync(file, { timeout: 20_000 });
const climb: Climb = climbSchema(database, {
  steps: [
    "create table notes (id integer primary key)",
    (inStep: DatabaseSync): void => {
      inStep.exec("alter table notes add column title text; insert into notes (title) values ('added')");
      if (action === "climb") return;
      // A page cache this small makes SQLite write the unfinished change to the file.
      if (action === "stop") inStep.exec("pragma cache_size = 1; create table big (x); insert into big with recursive n(i) as (select 1 union all select i + 1 from n where i < 20000) select hex(randomblob(20)) from n");
      writeSync(1, "in step 2\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, action === "stay" ? 2000 : undefined);
    },
  ],
});
console.log(JSON.stringify(climb));
database.close();
