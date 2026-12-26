import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** `lost` drops the connection and `silent` never answers. */
export type ScriptedAnswer =
  | "lost"
  | "silent"
  | { readonly status: number; readonly retryAfter?: string | undefined; readonly body?: string };

export type SeenRequest = {
  readonly method: string;
  readonly body: string;
  readonly atMs: number;
};

export interface ScriptedServer {
  readonly url: string;
  readonly seen: readonly SeenRequest[];
  /** Resolves when the client has closed a request that got no answer. */
  readonly abandoned: Promise<void>;
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<string> {
  let chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A real HTTP server on 127.0.0.1 that gives each answer once, in order, then 599. */
export async function startScriptedServer(answers: readonly ScriptedAnswer[]): Promise<ScriptedServer> {
  let left: ScriptedAnswer[] = [...answers];
  let seen: SeenRequest[] = [];
  const { promise: abandoned, resolve: abandon }: PromiseWithResolvers<void> = Promise.withResolvers<void>();

  async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body: string = await readBody(request);
    seen.push({ method: request.method ?? "", body, atMs: performance.now() });
    const next: ScriptedAnswer = left.shift() ?? { status: 599 };
    if (next === "lost") {
      request.socket.destroy();
      return;
    }
    if (next === "silent") {
      response.on("close", abandon);
      return;
    }
    response.writeHead(next.status, next.retryAfter === undefined ? {} : { "retry-after": next.retryAfter });
    response.end(next.body ?? "");
  }

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse): void => {
    answer(request, response).catch((): void => {
      request.socket.destroy();
    });
  });
  await new Promise<void>((resolve: () => void): void => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port }: AddressInfo = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    seen,
    abandoned,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve: () => void): void => {
        server.close((): void => resolve());
      });
    },
  };
}
