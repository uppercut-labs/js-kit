// Applies a folder and kills its own process just before the record of one file is written.
// usage: node killed-runner.ts <url> <folder> <file name>
import pg from "pg";
import { loadMigrations } from "../dist/folder.js";
import { migrate } from "../dist/index.js";
import type { SqlClient, SqlRows } from "../dist/index.js";

const [url, folder, fileName]: readonly string[] = process.argv.slice(2);
if (url === undefined || folder === undefined || fileName === undefined) throw new Error("usage: killed-runner.ts <url> <folder> <file name>");
let connection: pg.Client = new pg.Client({ connectionString: url });
await connection.connect();
const client: SqlClient = {
  async query(text: string, parameters: readonly unknown[]): Promise<SqlRows> {
    if (text.startsWith("insert into") && parameters.includes(fileName)) process.kill(process.pid, "SIGKILL");
    return connection.query(text, [...parameters]);
  },
  async exec(text: string): Promise<void> {
    await connection.query(text);
  },
};
await migrate(client, await loadMigrations(folder));
await connection.end();
