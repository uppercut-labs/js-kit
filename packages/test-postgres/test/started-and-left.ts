// Starts a server, says where it is, and waits to be killed.
import { startTestPostgres } from "../dist/index.js";
import type { TestDatabase, TestPostgres } from "../dist/index.js";

const postgres: TestPostgres = await startTestPostgres({ engine: "server" });
const database: TestDatabase = await postgres.newDatabase();
console.log(database.url);
if (process.argv[2] !== "leave") setInterval((): void => undefined, 1000);
else await database.pool.end();
