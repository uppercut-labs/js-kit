import { execFileSync } from "node:child_process";
import { chownSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

/** A Postgres server started for one test file. */
export type RealPostgres = {
  readonly port: number;
  /** Makes an empty database and answers its address. */
  newDatabase(): Promise<string>;
  stop(): void;
};

type Account = {
  readonly uid: number;
  readonly gid: number;
};

function binaryFolder(): string {
  const root: string = "/usr/lib/postgresql";
  const installed: readonly string[] = existsSync(root) ? readdirSync(root).sort((a: string, b: string): number => Number(b) - Number(a)) : [];
  const folders: readonly string[] = [process.env["PG_BIN"] ?? "", ...installed.map((version: string): string => join(root, version, "bin")), "/opt/homebrew/bin", "/usr/local/bin"];
  const folder: string | undefined = folders.find((candidate: string): boolean => candidate !== "" && existsSync(join(candidate, "initdb")));
  if (folder === undefined) throw new Error("These tests start a Postgres server. Install Postgres, or name its folder in PG_BIN");
  return folder;
}

/** Postgres does not run as root, so a root shell (a container) uses the postgres account. */
function serverAccount(): Account | undefined {
  if (process.getuid?.() !== 0) return undefined;
  return { uid: Number(execFileSync("id", ["-u", "postgres"], { encoding: "utf8" })), gid: Number(execFileSync("id", ["-g", "postgres"], { encoding: "utf8" })) };
}

async function freePort(): Promise<number> {
  let server: Server = createServer();
  await new Promise<void>((resolve: () => void): unknown => server.listen(0, "127.0.0.1", resolve));
  const address: AddressInfo = server.address() as AddressInfo;
  await new Promise<void>((resolve: () => void): unknown => server.close((): void => resolve()));
  return address.port;
}

export async function startPostgres(): Promise<RealPostgres> {
  const bin: string = binaryFolder();
  const account: Account | undefined = serverAccount();
  const folder: string = mkdtempSync(join(tmpdir(), "pg-"));
  if (account !== undefined) chownSync(folder, account.uid, account.gid);
  const data: string = join(folder, "data");
  const port: number = await freePort();

  function run(program: string, args: readonly string[]): void {
    execFileSync(join(bin, program), [...args], { cwd: folder, stdio: "ignore", env: { ...process.env, LC_ALL: "C" }, ...account });
  }

  run("initdb", ["-D", data, "-U", "tester", "-A", "trust", "-E", "UTF8", "--no-sync"]);
  run("pg_ctl", ["-D", data, "-w", "-l", join(folder, "log"), "-o", `-p ${String(port)} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off`, "start"]);
  let databases: number = 0;
  return {
    port,
    async newDatabase(): Promise<string> {
      databases += 1;
      const name: string = `test_${String(databases)}`;
      let admin: pg.Client = new pg.Client({ connectionString: `postgres://tester@127.0.0.1:${String(port)}/postgres` });
      await admin.connect();
      await admin.query(`create database ${name}`);
      await admin.end();
      return `postgres://tester@127.0.0.1:${String(port)}/${name}`;
    },
    stop(): void {
      run("pg_ctl", ["-D", data, "-w", "-m", "immediate", "stop"]);
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
