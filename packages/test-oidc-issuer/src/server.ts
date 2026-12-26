// The same issuer on a real port of this machine, for a browser or a program in another process.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createTestIssuer, type TestIssuer, type TestIssuerOptions } from "./index.js";

export type ServeOptions = Omit<TestIssuerOptions, "issuer"> & {
  /** A free port is taken when this is left out. */
  readonly port?: number;
  /** A path for the issuer URL, such as `/api/auth`. */
  readonly path?: string;
};

export type ServedIssuer = {
  readonly issuer: TestIssuer;
  readonly close: () => Promise<void>;
};

const HOST: string = "127.0.0.1";

async function readRequest(incoming: IncomingMessage, origin: string): Promise<Request> {
  let chunks: Uint8Array[] = [];
  for await (const chunk of incoming) {
    chunks.push(Buffer.from(chunk));
  }
  let headers: Headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headersDistinct)) {
    for (const entry of value ?? []) {
      headers.append(name, entry);
    }
  }
  const method: string = incoming.method ?? "GET";
  const hasBody: boolean = method !== "GET" && method !== "HEAD";
  return new Request(new URL(incoming.url ?? "/", origin), {
    method,
    headers,
    ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
  });
}

async function answer(
  issuer: TestIssuer,
  origin: string,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> {
  try {
    const response: Response = await issuer.fetch(await readRequest(incoming, origin));
    outgoing.statusCode = response.status;
    response.headers.forEach((value: string, name: string): void => {
      outgoing.setHeader(name, value);
    });
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    // A test's own answer threw to act like a dead network, so the connection just breaks.
    outgoing.destroy();
  }
}

/** Listens on 127.0.0.1 only. Its address is `issuer.issuer`. */
export async function serveTestIssuer(options: ServeOptions = {}): Promise<ServedIssuer> {
  const { port, path, ...issuerOptions }: ServeOptions = options;
  let server: Server = createServer();
  await new Promise<void>((resolve: () => void, reject: (error: Error) => void): void => {
    server.once("error", reject);
    server.listen(port ?? 0, HOST, resolve);
  });
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The server has no port");
  }
  const origin: string = `http://${HOST}:${address.port}`;
  const issuer: TestIssuer = await createTestIssuer({ ...issuerOptions, issuer: origin + (path ?? "") });
  server.on("request", (incoming: IncomingMessage, outgoing: ServerResponse): void => {
    void answer(issuer, origin, incoming, outgoing);
  });
  return {
    issuer,
    close: async (): Promise<void> =>
      new Promise((resolve: () => void, reject: (error: Error) => void): void => {
        server.close((error?: Error): void => (error === undefined ? resolve() : reject(error)));
        server.closeAllConnections();
      }),
  };
}
