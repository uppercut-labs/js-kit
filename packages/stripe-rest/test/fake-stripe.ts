import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const SECRET_KEY: string = "sk_test_made_up_for_these_tests";
export const API_VERSION: string = "2026-12-16.endive";

export type SeenRequest = {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
};

type SavedAnswer = { readonly request: string; readonly status: number; readonly body: string };

export type FakeStripe = {
  readonly baseUrl: string;
  readonly seen: SeenRequest[];
  /** Customers made so far, newest first, as Stripe lists them. */
  readonly customers: { readonly id: string; readonly object: "customer"; readonly name: string }[];
  close(): Promise<void>;
};

async function readBody(request: IncomingMessage): Promise<string> {
  let chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function errorBody(type: string, code: string | undefined, message: string, extra: object = {}): string {
  return JSON.stringify({ error: { type, code, message, ...extra } });
}

/**
 * A server on this machine that keeps the parts of Stripe's v1 rules the client leans on: bearer auth,
 * the version header, saved answers per idempotency key, cursors, and one path for each way to fail.
 */
export async function startFakeStripe(): Promise<FakeStripe> {
  let seen: SeenRequest[] = [];
  let customers: { id: string; object: "customer"; name: string }[] = [];
  let saved: Map<string, SavedAnswer> = new Map<string, SavedAnswer>();
  let requestCount: number = 0;

  function listCustomers(query: URLSearchParams): string {
    const limit: number = Number(query.get("limit") ?? "10");
    const after: string | null = query.get("starting_after");
    const start: number = after === null ? 0 : customers.findIndex((row: { id: string }): boolean => row.id === after) + 1;
    const data: readonly object[] = customers.slice(start, start + limit);
    return JSON.stringify({ object: "list", url: "/v1/customers", data, has_more: start + limit < customers.length });
  }

  function answer(request: SeenRequest, response: ServerResponse): void {
    requestCount += 1;
    response.setHeader("request-id", `req_${requestCount}`);
    response.setHeader("content-type", "application/json");
    const send = (status: number, body: string): void => {
      response.statusCode = status;
      response.end(body);
    };
    if (request.headers["authorization"] !== `Bearer ${SECRET_KEY}`) {
      send(401, errorBody("invalid_request_error", undefined, `Invalid API Key provided: ${request.headers["authorization"]}`));
      return;
    }
    const url: URL = new URL(request.url, "http://stripe.test");
    const key: string | string[] | undefined = request.headers["idempotency-key"];
    const fingerprint: string = `${request.url} ${request.body}`;
    if (typeof key === "string") {
      const prior: SavedAnswer | undefined = saved.get(key);
      if (prior !== undefined && prior.request !== fingerprint) {
        send(400, errorBody("idempotency_error", undefined, "Keys for idempotent requests can only be used with the same parameters"));
        return;
      }
      if (prior !== undefined) {
        response.setHeader("idempotent-replayed", "true");
        send(prior.status, prior.body);
        return;
      }
    }
    if (url.pathname === "/v1/customers" && request.method === "GET") {
      send(200, listCustomers(url.searchParams));
      return;
    }
    if (url.pathname === "/v1/customers" && request.method === "POST") {
      const customer: { id: string; object: "customer"; name: string } = {
        id: `cus_${customers.length + 1}`,
        object: "customer",
        name: new URLSearchParams(request.body).get("name") ?? "",
      };
      customers.unshift(customer);
      const body: string = JSON.stringify(customer);
      if (typeof key === "string") saved.set(key, { request: fingerprint, status: 200, body });
      send(200, body);
      return;
    }
    if (url.pathname.startsWith("/v1/customers/") && request.method === "DELETE") {
      send(200, JSON.stringify({ id: url.pathname.split("/").at(-1), object: "customer", deleted: true }));
      return;
    }
    switch (url.pathname) {
      case "/v1/payment_intents":
      case "/v1/fail/card":
        send(402, errorBody("card_error", "card_declined", "Your card was declined, Jenny.", { decline_code: "insufficient_funds" }));
        return;
      case "/v1/fail/param":
        send(400, errorBody("invalid_request_error", "parameter_missing", "Missing required param: mode.", { param: "mode" }));
        return;
      case "/v1/fail/permission":
        send(403, errorBody("invalid_request_error", undefined, "The provided key does not have the required permissions"));
        return;
      case "/v1/fail/conflict":
        send(409, errorBody("invalid_request_error", "idempotency_key_in_use", "There is currently another in-progress request"));
        return;
      case "/v1/fail/busy":
        send(429, errorBody("invalid_request_error", "rate_limit", "Too many requests"));
        return;
      case "/v1/fail/final":
        response.setHeader("stripe-should-retry", "false");
        send(500, errorBody("api_error", undefined, "An unknown error occurred"));
        return;
      case "/v1/fail/gateway":
        response.setHeader("content-type", "text/html");
        send(502, "<html>Bad gateway</html>");
        return;
      case "/v1/fail/moved":
        response.setHeader("location", "/v1/customers");
        send(302, "");
        return;
      case "/v1/fail/html":
        send(200, "<html>ok</html>");
        return;
      case "/v1/fail/array":
        send(200, "[]");
        return;
      case "/v1/fail/silent":
        return;
      case "/v1/fail/halfway":
        response.writeHead(200, { "content-length": "500" });
        response.write('{"object":');
        return;
      case "/v1/fail/hangup":
        response.destroy();
        return;
      case "/v1/fail/cut":
        response.writeHead(200, { "content-length": "500" });
        response.write('{"object":', (): void => { response.destroy(); });
        return;
      case "/v1/balance":
        send(200, JSON.stringify({ object: "balance", available: [] }));
        return;
      case "/v1/lists/stuck":
        send(200, JSON.stringify({ object: "list", data: [{ id: "x_1" }], has_more: true }));
        return;
      case "/v1/lists/empty_but_more":
        send(200, JSON.stringify({ object: "list", data: [], has_more: true }));
        return;
      default:
        send(404, errorBody("invalid_request_error", "resource_missing", `No such object: ${url.pathname}`, { param: "id" }));
    }
  }

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse): void => {
    readBody(request).then((body: string): void => {
      const entry: SeenRequest = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body };
      seen.push(entry);
      answer(entry, response);
    }).catch((): void => { response.destroy(); });
  });
  await new Promise<void>((resolve: () => void): void => { server.listen(0, "127.0.0.1", resolve); });
  const { port }: AddressInfo = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    customers,
    close: (): Promise<void> => new Promise<void>((resolve: () => void): void => {
      server.close((): void => { resolve(); });
      server.closeAllConnections();
    }),
  };
}
