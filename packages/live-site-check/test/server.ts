import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const packageRoot: string = resolve(import.meta.dirname, "..");
export type Files = Readonly<Record<string, string>>;

/** An answer: its body, and a status or headers when they are not the usual ones. */
export type Answer = {
  readonly body?: string;
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
};

export type Handler = (path: string, request: IncomingMessage, response: ServerResponse) => Answer | undefined;

export type TestServer = {
  readonly url: string;
  /** Every path and query asked for, in order. */
  readonly requests: readonly string[];
};

let servers: Server[] = [];
let folders: string[] = [];

const TYPES: Readonly<Record<string, string>> = {
  css: "text/css",
  js: "text/javascript",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  woff2: "font/woff2",
};

/** Serves what the handler answers. A handler that answers undefined has used the response itself, or leaves it open. */
export async function startServer(handler: Handler): Promise<TestServer> {
  let requests: string[] = [];
  let server: Server = createServer((request: IncomingMessage, response: ServerResponse): void => {
    const address: string = request.url ?? "/";
    requests.push(address);
    const path: string = address.replace(/\?.*$/, "");
    const answer: Answer | undefined = handler(path, request, response);
    if (answer === undefined) return;
    const extension: string = /\.(\w+)$/.exec(path)?.[1] ?? "";
    response.writeHead(answer.status ?? 200, { "content-type": TYPES[extension] ?? "text/html; charset=utf-8", ...answer.headers });
    response.end(answer.body ?? "");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  // Listening on a port, so the address is not the name of a pipe.
  const { port }: AddressInfo = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests };
}

/** A handler for a site made of fixed answers, with a not-found page. */
export function siteOf(answers: Readonly<Record<string, Answer>>): Handler {
  return (path: string): Answer => answers[path] ?? { status: 404, body: "<h1>Not found</h1>" };
}

export function createFolder(files: Files): string {
  const folder: string = realpathSync(mkdtempSync(join(tmpdir(), "live-site-check-")));
  folders.push(folder);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return folder;
}

export function cleanUp(): void {
  for (let server of servers) {
    server.closeAllConnections();
    server.close();
  }
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  servers = [];
  folders = [];
}

export type CommandResult = {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export async function runCommand(command: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>> = {}): Promise<CommandResult> {
  let child: ChildProcessWithoutNullStreams = spawn(command, args, { cwd, env: { ...process.env, ...env } });
  let stdout: string = "";
  let stderr: string = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string): void => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string): void => {
    stderr += chunk;
  });
  await once(child, "close");
  return { code: child.exitCode, stdout, stderr };
}
