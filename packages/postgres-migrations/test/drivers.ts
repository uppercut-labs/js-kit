import { createConnection } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { neonConfig, Pool as NeonPool } from "@neondatabase/serverless";
import type { PoolClient } from "@neondatabase/serverless";
import pg from "pg";
import { WebSocketServer } from "ws";
import type { WebSocket as ServerSocket } from "ws";
import { fromPg, fromPglite } from "../src/index.js";
import type { SqlClient } from "../src/index.js";
import type { RealPostgres } from "./real-postgres.js";

export type Opened = {
  readonly client: SqlClient;
  close(): Promise<void>;
};

export async function openPg(url: string): Promise<Opened> {
  let connection: pg.Client = new pg.Client({ connectionString: url });
  connection.on("error", (): void => undefined);
  await connection.connect();
  return { client: fromPg(connection), close: (): Promise<void> => connection.end() };
}

export async function openPglite(): Promise<Opened> {
  let database: PGlite = await PGlite.create();
  return { client: fromPglite(database), close: (): Promise<void> => database.close() };
}

/** Carries Neon's WebSocket traffic to a plain Postgres port, as Neon's own proxy does. */
export async function startNeonProxy(postgres: RealPostgres): Promise<WebSocketServer> {
  let server: WebSocketServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve: () => void): unknown => server.once("listening", resolve));
  server.on("connection", (socket: ServerSocket): void => {
    let upstream: Socket = createConnection({ host: "127.0.0.1", port: postgres.port });
    socket.on("message", (data: Buffer): unknown => upstream.write(data));
    upstream.on("data", (data: Buffer): void => socket.send(data));
    upstream.on("error", (): void => socket.close());
    upstream.on("close", (): void => socket.close());
    socket.on("close", (): unknown => upstream.destroy());
  });
  const port: number = (server.address() as AddressInfo).port;
  neonConfig.wsProxy = (): string => `127.0.0.1:${String(port)}/`;
  neonConfig.useSecureWebSocket = false;
  neonConfig.pipelineConnect = false;
  return server;
}

export async function openNeon(url: string): Promise<Opened> {
  let pool: NeonPool = new NeonPool({ connectionString: url, max: 1 });
  let client: PoolClient = await pool.connect();
  return {
    client: fromPg(client),
    async close(): Promise<void> {
      client.release();
      await pool.end();
    },
  };
}
