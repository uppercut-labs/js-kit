import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess, SpawnSyncReturns } from "node:child_process";
import { chownSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, Socket } from "node:net";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import pg from "pg";
import type { Engine, EngineKind } from "./engine.js";

const START_TIMEOUT_MS: number = 30_000;

// The shell holds the server and waits on its own input, which only this process keeps open. When this process
// ends in any way at all, the input closes, and the shell stops the server and removes its files.
const KEEPER: string = `"$1/postgres" -D "$2/data" -p "$3" \
-c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off -c synchronous_commit=off -c full_page_writes=off \
</dev/null >"$2/log" 2>&1 &
server=$!
trap '' INT TERM HUP
read -r _
kill -QUIT "$server" 2>/dev/null
wait
rm -rf "$2"`;

type Account = {
  readonly uid: number;
  readonly gid: number;
};

function versionFolders(root: string): readonly string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort((a: string, b: string): number => Number.parseFloat(b.replace(/^\D+/, "")) - Number.parseFloat(a.replace(/^\D+/, "")))
    .map((version: string): string => join(root, version, "bin"));
}

/** The folder with `initdb` and `postgres`, newest version first, or undefined when Postgres is not installed. */
export function findPostgres(): string | undefined {
  if (process.platform === "win32") return undefined;
  const folders: readonly string[] = [
    process.env["PG_BIN"] ?? "",
    ...(process.env["PATH"] ?? "").split(delimiter),
    ...versionFolders("/usr/lib/postgresql"),
    ...versionFolders("/opt/homebrew/opt").filter((folder: string): boolean => folder.includes("/postgresql")),
    ...versionFolders("/usr/local/opt").filter((folder: string): boolean => folder.includes("/postgresql")),
    ...versionFolders("/Applications/Postgres.app/Contents/Versions"),
  ];
  return folders.find((folder: string): boolean => folder !== "" && existsSync(join(folder, "initdb")) && existsSync(join(folder, "postgres")));
}

/** Postgres does not run as root. A root shell, as in most containers, uses the postgres account. */
function serverAccount(): Account | undefined {
  if (process.getuid?.() !== 0) return undefined;
  try {
    const [uid, gid]: readonly number[] = ["-u", "-g"].map((flag: string): number => Number(execFileSync("id", [flag, "postgres"], { encoding: "utf8", stdio: "pipe" })));
    if (uid !== undefined && gid !== undefined) return { uid, gid };
  } catch {
    // Said below, where it helps.
  }
  throw new Error("Postgres does not run as root, and this machine has no postgres account to run it as");
}

async function freePort(): Promise<number> {
  let probe: Server = createServer();
  await new Promise<void>((resolve: () => void, reject: (error: Error) => void): void => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port }: AddressInfo = probe.address() as AddressInfo;
  await new Promise<void>((resolve: () => void): unknown => probe.close((): void => resolve()));
  return port;
}

async function runAsAdmin(url: string, sql: string): Promise<void> {
  let admin: pg.Client = new pg.Client({ connectionString: url });
  admin.on("error", (): void => undefined);
  await admin.connect();
  try {
    await admin.query(sql);
  } finally {
    await admin.end();
  }
}

function withDatabase(url: string, name: string): string {
  let address: URL = new URL(url);
  address.pathname = `/${name}`;
  return address.href;
}

/** Makes databases on a server that is already running. Names are this package's own, so they need no quoting. */
export function onServer(kind: EngineKind, adminUrl: string, stop: () => Promise<void>): Engine {
  return {
    kind,
    async create(name: string, template: string | undefined): Promise<string> {
      await runAsAdmin(adminUrl, `create database ${name}${template === undefined ? "" : ` template ${template}`}`);
      return withDatabase(adminUrl, name);
    },
    drop: (name: string): Promise<void> => runAsAdmin(adminUrl, `drop database if exists ${name} with (force)`),
    stop,
  };
}

async function untilReady(url: string, folder: string, keeper: ChildProcess): Promise<void> {
  const deadline: number = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    try {
      await runAsAdmin(url, "select 1");
      return;
    } catch (error: unknown) {
      const log: string = existsSync(join(folder, "log")) ? readFileSync(join(folder, "log"), "utf8") : "";
      if (Date.now() < deadline && keeper.exitCode === null && !log.includes("database system is shut down") && !log.includes("FATAL:  could not")) {
        await new Promise<void>((resolve: () => void): unknown => setTimeout(resolve, 50));
        continue;
      }
      throw new Error(`The test Postgres did not start: ${log.trim().split("\n").slice(-3).join(" ")}`, { cause: error });
    }
  }
}

/** Starts a server with an empty data folder of its own on a free local port. */
export async function startServer(bin: string): Promise<Engine> {
  const account: Account | undefined = serverAccount();
  const folder: string = mkdtempSync(join(tmpdir(), "test-postgres-"));
  if (account !== undefined) chownSync(folder, account.uid, account.gid);
  const made: SpawnSyncReturns<string> = spawnSync(
    join(bin, "initdb"),
    ["-D", join(folder, "data"), "-U", "postgres", "-A", "trust", "-E", "UTF8", "--locale=C", "--no-sync"],
    { cwd: "/", encoding: "utf8", ...account },
  );
  if (made.status !== 0) {
    rmSync(folder, { recursive: true, force: true });
    throw new Error(`initdb could not make a data folder in ${folder}: ${made.error?.message ?? made.stderr.trim()}`);
  }
  const port: number = await freePort();
  let keeper: ChildProcess = spawn("/bin/sh", ["-c", KEEPER, "test-postgres", bin, folder, String(port)], {
    cwd: "/",
    stdio: ["pipe", "ignore", "ignore"],
    // Without a locale, as over ssh, Postgres on macOS stops with "postmaster became multithreaded during startup".
    env: { ...process.env, LC_ALL: "C" },
    ...account,
  });
  const ended: Promise<void> = new Promise<void>((resolve: () => void): unknown => keeper.once("exit", (): void => resolve()));
  // A test runner that forgets to stop the server should still be able to end.
  keeper.unref();
  if (keeper.stdin instanceof Socket) keeper.stdin.unref();
  const url: string = `postgres://postgres@127.0.0.1:${String(port)}/postgres`;

  async function stop(): Promise<void> {
    keeper.ref();
    keeper.stdin?.end();
    await ended;
    rmSync(folder, { recursive: true, force: true });
  }

  try {
    await untilReady(url, folder, keeper);
  } catch (error: unknown) {
    await stop();
    throw error;
  }
  return onServer("server", url, stop);
}
