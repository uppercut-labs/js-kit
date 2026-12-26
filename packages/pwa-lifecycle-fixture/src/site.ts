import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createStaticHandler } from "@uppercut-labs/static-file-server";
import type { StaticHandler } from "@uppercut-labs/static-file-server";

/** One published version of the app. */
export type PwaRelease = {
  /** The built app's folder. */
  readonly root: string;
  /** Serve this file as the worker instead of the one in `root`: a recovery worker, or the one users still have. */
  readonly workerFile?: string;
  /** Changes the worker's source on the way out, for one build that has to play two versions. */
  readonly editWorker?: (source: string) => string;
};

export type PwaSiteOptions<Name extends string> = {
  /** The versions by name, for example `{ a: { root: "dist-a" }, b: { root: "dist-b" } }`. */
  readonly releases: Readonly<Record<Name, PwaRelease>>;
  /** The version served at the start. */
  readonly first: NoInfer<Name>;
  /** Default `/sw.js`. */
  readonly workerPath?: string;
  /** Answer an unknown path that has no file extension with the app's index page. Default false. */
  readonly spaFallback?: boolean;
  /** The `Cache-Control` header for a path. Default `no-cache` for everything. The worker is always `no-cache`. */
  readonly cacheControl?: (urlPath: string) => string;
  /** Answers a request itself and returns true, for an API the app calls. Runs only while connected. */
  readonly before?: (request: IncomingMessage, response: ServerResponse) => boolean | Promise<boolean>;
};

/** What to answer for one path in place of the file. */
export type PlannedAnswer = {
  readonly status: number;
  readonly body?: string;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
};

export type SeenRequest = {
  readonly method: string;
  /** The path without its query. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  /** True when the connection was cut instead of answered. */
  readonly wasRefused: boolean;
};

export type PublishOptions = {
  /** Allow a version whose worker is byte for byte the one already served, which no browser takes as an update. */
  readonly allowSameWorker?: boolean;
};

export interface PwaSite<Name extends string> {
  readonly origin: string;
  /** The version being served. */
  release(): Name;
  /** Serves another version from now on. */
  publish(name: Name, options?: PublishOptions): Promise<void>;
  /** Answers one path with this until `restore`. */
  answer(urlPath: string, answer: PlannedAnswer): void;
  /** Serves the real file again for one path, or for every path. */
  restore(urlPath?: string): void;
  /** Cuts every connection, open and new, as a phone with no signal sees it. */
  disconnect(): void;
  reconnect(): void;
  /** What browsers asked for, oldest first. */
  requests(urlPath?: string): readonly SeenRequest[];
  close(): Promise<void>;
}

const DEFAULT_WORKER_PATH: string = "/sw.js";

async function workerSource(release: PwaRelease, workerPath: string): Promise<string> {
  const file: string = release.workerFile ?? path.join(release.root, workerPath);
  const source: string = await readFile(file, "utf8");
  return release.editWorker ? release.editWorker(source) : source;
}

function plainHeaders(request: IncomingMessage): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(request.headers).map(([name, value]: readonly [string, string | string[] | undefined]): readonly [string, string] => [name, String(value ?? "")]));
}

/**
 * Starts a site on 127.0.0.1, where browsers allow a service worker without HTTPS, that can publish a
 * new version, break one file, or lose its connection while a test is running.
 */
export async function startPwaSite<Name extends string>(options: PwaSiteOptions<Name>): Promise<PwaSite<Name>> {
  const workerPath: string = options.workerPath ?? DEFAULT_WORKER_PATH;
  const names: readonly Name[] = Object.keys(options.releases) as Name[];
  let workers: Map<Name, string> = new Map();
  let handlers: Map<Name, StaticHandler> = new Map();
  for (const name of names) {
    const release: PwaRelease = options.releases[name];
    if (!(await stat(path.join(release.root, "index.html")).then((): boolean => true, (): boolean => false))) throw new Error(`pwa-lifecycle-fixture: version ${name} has no index.html in ${release.root}`);
    workers.set(name, await workerSource(release, workerPath));
    handlers.set(name, createStaticHandler({
      root: release.root,
      spaFallback: options.spaFallback ?? false,
      cacheControl: options.cacheControl ?? "no-cache",
    }));
  }
  let current: Name = options.first;
  let isConnected: boolean = true;
  let answers: Map<string, PlannedAnswer> = new Map();
  let seen: SeenRequest[] = [];

  async function reply(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const urlPath: string = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    seen.push({ method: request.method ?? "GET", path: urlPath, headers: plainHeaders(request), wasRefused: !isConnected });
    if (!isConnected) {
      request.socket.destroy();
      return;
    }
    const planned: PlannedAnswer | undefined = answers.get(urlPath);
    if (planned) {
      response.writeHead(planned.status, { "content-type": planned.contentType ?? "text/plain; charset=utf-8", "cache-control": "no-store", ...planned.headers });
      response.end(planned.body ?? "");
      return;
    }
    if (urlPath === workerPath) {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" });
      response.end(workers.get(current));
      return;
    }
    if (options.before && await options.before(request, response)) return;
    await handlers.get(current)?.(request, response);
  }

  let server: Server = createServer((request: IncomingMessage, response: ServerResponse): void => {
    reply(request, response).catch((error: unknown): void => {
      // The test's own `before` threw; the browser sees a plain server error that names it.
      if (response.headersSent) response.destroy();
      else response.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end(String(error));
    });
  });
  await new Promise<void>((resolve: () => void, reject: (error: Error) => void): void => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    release: (): Name => current,
    publish: async (name: Name, { allowSameWorker = false }: PublishOptions = {}): Promise<void> => {
      const release: PwaRelease | undefined = options.releases[name];
      if (release === undefined) throw new Error(`pwa-lifecycle-fixture: there is no version called ${name}`);
      // Read again, so a test may rebuild the folder before it publishes.
      const next: string = await workerSource(release, workerPath);
      if (!allowSameWorker && next === workers.get(current)) {
        throw new Error(`pwa-lifecycle-fixture: version ${name} serves the same worker as ${current}, byte for byte, so no browser will see an update. Change the worker, or pass allowSameWorker to test exactly that`);
      }
      workers.set(name, next);
      current = name;
    },
    answer: (urlPath: string, answer: PlannedAnswer): void => { answers.set(urlPath, answer); },
    restore: (urlPath?: string): void => {
      if (urlPath === undefined) answers.clear();
      else answers.delete(urlPath);
    },
    disconnect: (): void => {
      isConnected = false;
      server.closeAllConnections();
    },
    reconnect: (): void => { isConnected = true; },
    requests: (urlPath?: string): readonly SeenRequest[] => seen.filter((request: SeenRequest): boolean => urlPath === undefined || request.path === urlPath),
    close: (): Promise<void> => new Promise<void>((resolve: () => void): void => {
      server.close((): void => resolve());
      server.closeAllConnections();
    }),
  };
}
