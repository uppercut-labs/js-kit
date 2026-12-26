import type { Extensions, PGlite } from "@electric-sql/pglite";
import type { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { Engine } from "./engine.js";

type PgliteModules = {
  readonly PGlite: typeof PGlite;
  readonly PGLiteSocketServer: typeof PGLiteSocketServer;
};

type ServedDatabase = {
  readonly database: PGlite;
  readonly server: PGLiteSocketServer;
};

/** Undefined when the project has not installed both packages. */
export async function loadPglite(): Promise<PgliteModules | undefined> {
  try {
    const [pglite, socket]: readonly [typeof import("@electric-sql/pglite"), typeof import("@electric-sql/pglite-socket")] = await Promise.all([
      import("@electric-sql/pglite"),
      import("@electric-sql/pglite-socket"),
    ]);
    return { PGlite: pglite.PGlite, PGLiteSocketServer: socket.PGLiteSocketServer };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ERR_MODULE_NOT_FOUND") return undefined;
    throw error;
  }
}

/** Runs Postgres inside this process, one PGlite for each database, each on a local port of its own. */
export function startPglite(modules: PgliteModules, extensions: Extensions): Engine {
  let served: Map<string, ServedDatabase> = new Map();

  async function drop(name: string): Promise<void> {
    const entry: ServedDatabase | undefined = served.get(name);
    if (entry === undefined) return;
    served.delete(name);
    await entry.server.stop();
    await entry.database.close();
  }

  return {
    kind: "pglite",
    async create(name: string, template: string | undefined): Promise<string> {
      const source: ServedDatabase | undefined = template === undefined ? undefined : served.get(template);
      // clone() is declared to answer the interface, and answers another PGlite.
      let database: PGlite = source === undefined ? await modules.PGlite.create({ extensions }) : ((await source.database.clone()) as PGlite);
      let server: PGLiteSocketServer = new modules.PGLiteSocketServer({ db: database, host: "127.0.0.1", port: 0, maxConnections: 100 });
      await server.start();
      served.set(name, { database, server });
      return `postgres://postgres@${server.getServerConn()}/postgres`;
    },
    drop,
    async stop(): Promise<void> {
      for (const name of [...served.keys()]) await drop(name);
    },
  };
}
