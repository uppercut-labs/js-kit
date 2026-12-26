import { createVerify, generateKeyPairSync } from "node:crypto";
import type { KeyPairSyncResult } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const PAIR: KeyPairSyncResult<string, string> = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  // The form GitHub's own key files have.
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

export const APP_ID: string = "Iv23madeUpClientId";
export const PKCS1_KEY: string = PAIR.privateKey;
export const PUBLIC_KEY: string = PAIR.publicKey;

type Repository = { readonly id: number; readonly name: string; readonly full_name: string };

const REPOSITORIES: readonly Repository[] = Array.from({ length: 5 }, (_: unknown, index: number): Repository => {
  const name: string = `Repo-${index + 1}`;
  return { id: index + 1, name, full_name: `octo/${name}` };
});

export type SeenRequest = {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
};

export type FakeGitHub = {
  readonly baseUrl: string;
  readonly seen: SeenRequest[];
  /** What the next token answer says instead, to play a server that grants something else. */
  grant: { readonly [field: string]: unknown };
  /** Reported by the second page of repositories. */
  secondTotal: number;
  /** How far the server's clock runs ahead, for tests that wait. */
  clockShiftMs: number;
  /** Seconds a token lives. */
  tokenLife: number;
  readonly revoked: Set<string>;
  mints(): number;
  close(): Promise<void>;
};

function decodeObject(text: string): { readonly [field: string]: unknown } {
  const value: unknown = JSON.parse(text === "" ? "{}" : text);
  return typeof value === "object" && value !== null ? { ...value } : {};
}

function decodeList(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

async function readBody(request: IncomingMessage): Promise<string> {
  let chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** The checks GitHub documents for an App's token, made with Node's own crypto. Returns why it is refused. */
export function jwtProblem(jwt: string, nowSeconds: number = Date.now() / 1000): string | undefined {
  const [header, claims, signature]: readonly string[] = jwt.split(".");
  if (header === undefined || claims === undefined || signature === undefined) return "not a JWT";
  if (!createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(PUBLIC_KEY, signature, "base64url")) return "bad signature";
  const { iat, exp, iss }: { readonly [claim: string]: unknown } = decodeObject(Buffer.from(claims, "base64url").toString("utf8"));
  if (decodeObject(Buffer.from(header, "base64url").toString("utf8"))["alg"] !== "RS256") return "wrong algorithm";
  if (typeof iat !== "number" || typeof exp !== "number") return "no dates";
  if (iat > nowSeconds) return "issued in the future";
  if (exp > nowSeconds + 600) return "'Expiration time' claim ('exp') is too far in the future";
  if (exp <= nowSeconds) return "expired";
  return iss === APP_ID ? undefined : "wrong issuer";
}

/** A server on this machine that checks App tokens as GitHub does, hands out scoped installation tokens, and has a path for each way to fail. */
export async function startFakeGitHub(): Promise<FakeGitHub> {
  let live: Map<string, number> = new Map<string, number>();
  let state: Omit<FakeGitHub, "baseUrl" | "mints" | "close"> = {
    seen: [], grant: {}, secondTotal: REPOSITORIES.length, tokenLife: 3600, clockShiftMs: 0, revoked: new Set<string>(),
  };

  function serverNow(): number {
    return Date.now() + state.clockShiftMs;
  }

  function mint(body: string): string {
    const asked: { readonly [field: string]: unknown } = decodeObject(body);
    const wantedNames: readonly unknown[] = decodeList(asked["repositories"]).map((name: unknown): string => String(name).toLowerCase());
    const wantedIds: readonly unknown[] = decodeList(asked["repository_ids"]);
    const permissions: object = typeof asked["permissions"] === "object" ? { ...asked["permissions"] } : { contents: "write" };
    const token: string = `ghs_123456_${"x".repeat(300)}.${live.size + 1}`;
    live.set(token, serverNow() + state.tokenLife * 1000);
    const isLimited: boolean = wantedNames.length + wantedIds.length > 0;
    const repositories: readonly Repository[] = REPOSITORIES.filter(({ id, name }: Repository): boolean =>
      wantedIds.includes(id) || wantedNames.includes(name.toLowerCase()));
    return JSON.stringify({
      token,
      expires_at: new Date(serverNow() + state.tokenLife * 1000).toISOString().replace(/\.\d+Z$/, "Z"),
      permissions: { metadata: "read", ...permissions },
      repository_selection: isLimited ? "selected" : "all",
      ...(isLimited ? { repositories } : {}),
      ...state.grant,
    });
  }

  function answer(request: SeenRequest, response: ServerResponse, baseUrl: string): void {
    const url: URL = new URL(request.url, baseUrl);
    const bearer: string = (request.headers.authorization ?? "").replace("Bearer ", "");
    response.setHeader("x-github-request-id", "ABCD:1234");
    const send = (status: number, body: unknown, headers: { readonly [name: string]: string } = {}): void => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (request.headers["user-agent"] === undefined || request.headers["user-agent"] === "node") return send(403, { message: "Request forbidden by administrative rules." });
    if (url.pathname.startsWith("/app")) {
      const problem: string | undefined = jwtProblem(bearer, serverNow() / 1000);
      if (problem !== undefined) return send(401, { message: problem });
      if (url.pathname === "/app") return send(200, { slug: "made-up-app" });
      if (url.pathname === "/app/installations/7/access_tokens" && request.method === "POST") return send(201, mint(request.body));
      return send(404, { message: "Not Found" });
    }
    const ends: number | undefined = live.get(bearer);
    if (ends === undefined || ends <= serverNow() || state.revoked.has(bearer)) return send(401, { message: "Bad credentials" });
    const resetInAnHour: string = String(Math.floor(serverNow() / 1000) + 3600);
    switch (url.pathname) {
      case "/installation/repositories": {
        const size: number = Math.min(Number(url.searchParams.get("per_page") ?? "30"), 2);
        const page: number = Number(url.searchParams.get("page") ?? "1");
        const link = (target: number, rel: string): string => `<${baseUrl}/installation/repositories?per_page=${size}&q=a,b&page=${target}>; rel="${rel}"`;
        const links: readonly string[] = [
          ...(page > 1 ? [link(page - 1, "prev")] : []),
          ...(page * size < REPOSITORIES.length ? [link(page + 1, "next")] : []),
          link(3, "last"),
        ];
        return send(200, {
          total_count: page === 2 ? state.secondTotal : REPOSITORIES.length,
          repositories: REPOSITORIES.slice((page - 1) * size, page * size),
        }, { link: links.join(", ") });
      }
      case "/repos/octo/Repo-1/contents/notes.json":
        return send(200, request.headers.accept?.includes("raw") === true ? '{"kept": "as text"}\n' : { type: "file", encoding: "base64" });
      case "/repos/octo/old-name":
        return send(301, { message: "Moved Permanently" }, { location: `${baseUrl}/repositories/1` });
      case "/repos/octo/old-name/issues":
        return send(307, { message: "Temporary Redirect" }, { location: "/repositories/1/issues" });
      case "/repositories/1":
        return send(200, REPOSITORIES[0]);
      case "/repositories/1/issues":
        return send(201, { number: 1, sent: decodeObject(request.body) });
      case "/repos/octo/gone-elsewhere":
        return send(302, {}, { location: baseUrl.replace("127.0.0.1", "localhost") });
      case "/loop":
        return send(302, {}, { location: "/loop" });
      case "/empty":
        response.writeHead(204);
        response.end();
        return;
      case "/graphql": {
        if (request.body.includes("tooMuch")) return send(200, { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetInAnHour });
        return send(200, { data: { node: null }, errors: [{ type: "NOT_FOUND", path: ["node"], message: "Could not resolve octo/secret-name" }] });
      }
      case "/lists/loop":
        return send(200, [1], { link: `<${baseUrl}/lists/loop?per_page=100>; rel="next"` });
      case "/lists/elsewhere":
        return send(200, [1], { link: '<https://elsewhere.example/steal>; rel="next"' });
      case "/fail/permission":
        return send(403, { message: "Resource not accessible by integration: octo/secret-name" }, { "x-ratelimit-remaining": "4999", "x-ratelimit-reset": resetInAnHour });
      case "/fail/primary":
        return send(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetInAnHour });
      case "/fail/wait":
        return send(403, { message: "You have exceeded a secondary rate limit" }, { "retry-after": "30", "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetInAnHour });
      case "/fail/secondary":
        return send(403, { message: "You have exceeded a secondary rate limit" }, { "x-ratelimit-remaining": "4000", "x-ratelimit-reset": resetInAnHour });
      case "/fail/busy":
        return send(429, "");
      case "/fail/invalid":
        return send(422, { message: "Validation Failed" });
      case "/fail/conflict":
        return send(409, { message: "Git Repository is empty." });
      case "/fail/server":
        return send(502, "<html>Unicorn</html>");
      case "/fail/html":
        return send(200, "<html>ok</html>");
      case "/fail/silent":
        return;
      case "/fail/hangup":
        response.destroy();
        return;
      default:
        return send(404, { message: "Not Found" });
    }
  }

  let baseUrl: string = "";
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse): void => {
    readBody(request).then((body: string): void => {
      const entry: SeenRequest = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body };
      state.seen.push(entry);
      answer(entry, response, baseUrl);
    }).catch((): void => { response.destroy(); });
  });
  await new Promise<void>((resolve: () => void): void => { server.listen(0, "127.0.0.1", resolve); });
  const { port }: AddressInfo = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
  return Object.assign(state, {
    baseUrl,
    mints: (): number => state.seen.filter((request: SeenRequest): boolean => request.url.endsWith("/access_tokens")).length,
    close: (): Promise<void> => new Promise<void>((resolve: () => void): void => {
      server.close((): void => { resolve(); });
      server.closeAllConnections();
    }),
  });
}
