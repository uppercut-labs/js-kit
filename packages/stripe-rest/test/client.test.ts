import { inspect } from "node:util";
import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStripe, encodeForm, StripeError } from "../src/index.js";
import type { StripeClient, StripeObject, StripeOptions, StripeParams } from "../src/index.js";
import { API_VERSION, SECRET_KEY, startFakeStripe } from "./fake-stripe.js";
import type { FakeStripe, SeenRequest } from "./fake-stripe.js";

let server: FakeStripe;
let stripe: StripeClient;

function client(options: Partial<StripeOptions> = {}): StripeClient {
  return createStripe({ secretKey: SECRET_KEY, apiVersion: API_VERSION, baseUrl: server.baseUrl, ...options });
}

async function failure(call: Promise<unknown>): Promise<StripeError> {
  const outcome: unknown = await call.then((): string => "no error", (error: unknown): unknown => error);
  if (!(outcome instanceof StripeError)) throw new Error(`Expected a StripeError, got ${String(outcome)}`);
  return outcome;
}

async function names(rows: AsyncIterable<StripeObject>): Promise<readonly unknown[]> {
  let found: unknown[] = [];
  for await (const row of rows) found.push(row["name"]);
  return found;
}

function lastRequest(): SeenRequest {
  const request: SeenRequest | undefined = server.seen.at(-1);
  if (request === undefined) throw new Error("Nothing was sent");
  return request;
}

beforeEach(async (): Promise<void> => {
  server = await startFakeStripe();
  stripe = client();
});
afterEach((): Promise<void> => server.close());

describe("the form encoding", (): void => {
  it("matches what the official library sends for a real Checkout Session", async (): Promise<void> => {
    const session: Stripe.Checkout.SessionCreateParams = {
      mode: "payment",
      success_url: "https://shop.example/thanks?session_id={CHECKOUT_SESSION_ID}",
      line_items: [
        { quantity: 1, price_data: { currency: "usd", unit_amount: 2900, product_data: { name: "Café & más = 100%" } } },
        { quantity: 2, price: "price_1" },
      ],
      automatic_tax: { enabled: true },
      metadata: { order: "a b+c", cleared: null },
      expand: ["payment_intent", "line_items"],
    };
    const official: Stripe = new Stripe(SECRET_KEY, {
      host: "127.0.0.1", port: Number(new URL(server.baseUrl).port), protocol: "http", maxNetworkRetries: 0,
      httpClient: Stripe.createFetchHttpClient(),
    });
    await official.checkout.sessions.create(session).catch((): undefined => undefined);
    const wanted: string = lastRequest().body;
    await failure(stripe.post("checkout/sessions", session as StripeParams, { idempotencyKey: "same" }));
    const pairs = (body: string): readonly (readonly [string, string])[] => [...new URLSearchParams(body)];
    expect(pairs(lastRequest().body)).toEqual(pairs(wanted));
    expect(pairs(wanted)).toHaveLength(13);
  });

  it("writes nested lists and objects with brackets, and percent-encodes them", (): void => {
    expect(decodeURIComponent(encodeForm({ a: { b: [{ c: 1 }, { c: 2 }] }, d: true }))).toBe("a[b][0][c]=1&a[b][1][c]=2&d=true");
    expect(encodeForm({ "a&b": "c=d e" })).toBe("a%26b=c%3Dd%20e");
  });

  it("leaves out undefined, clears with null, and sends nothing for an empty list", (): void => {
    expect(encodeForm({ email: undefined, name: null, items: [], metadata: {} })).toBe("name=");
  });

  it("refuses values that would be sent as nonsense", (): void => {
    expect((): string => encodeForm({ amount: Number.NaN })).toThrow("amount is not a finite number");
    const dated: StripeParams = { expires: new Date(0) as unknown as StripeParams }; // A caller without types.
    expect((): string => encodeForm(dated)).toThrow("expires is not a plain object");
  });
});

describe("a request", (): void => {
  it("sends the key, the pinned version, the account and the form", async (): Promise<void> => {
    const customer: StripeObject = await client({ account: "acct_1Connected" }).post("customers", { name: "Jenny" }, { idempotencyKey: "signup-1" });
    expect(customer).toEqual({ id: "cus_1", object: "customer", name: "Jenny" });
    const { method, url, headers, body }: SeenRequest = lastRequest();
    expect([method, url, body]).toEqual(["POST", "/v1/customers", "name=Jenny"]);
    expect(headers).toMatchObject({
      authorization: `Bearer ${SECRET_KEY}`,
      "stripe-version": API_VERSION,
      "stripe-account": "acct_1Connected",
      "content-type": "application/x-www-form-urlencoded",
      "idempotency-key": "signup-1",
    });
  });

  it("puts parameters in the address for get and delete, and sends no idempotency key there", async (): Promise<void> => {
    await stripe.get("/v1/customers", { limit: 3, expand: ["data.subscriptions"] });
    expect(lastRequest().url).toBe("/v1/customers?limit=3&expand%5B0%5D=data.subscriptions");
    await stripe.delete("customers/cus_9", { reason: "asked" });
    const { method, url, headers, body }: SeenRequest = lastRequest();
    expect([method, url, body]).toEqual(["DELETE", "/v1/customers/cus_9?reason=asked", ""]);
    expect(headers).not.toHaveProperty("idempotency-key");
  });

  it("makes one customer when the same operation is sent twice, and two without a key", async (): Promise<void> => {
    const first: StripeObject = await stripe.post("customers", { name: "Jenny" }, { idempotencyKey: "signup-1" });
    expect(await stripe.post("customers", { name: "Jenny" }, { idempotencyKey: "signup-1" })).toEqual(first);
    expect(server.customers).toHaveLength(1);
    await stripe.post("customers", { name: "Jenny" }, { idempotencyKey: null });
    expect(server.customers).toHaveLength(2);
  });

  it("refuses a key that is empty, too long or holds a space", async (): Promise<void> => {
    for (const idempotencyKey of ["", "x".repeat(256), "two words"]) {
      await expect(stripe.post("customers", {}, { idempotencyKey })).rejects.toThrow("idempotencyKey must be 1 to 255");
    }
    expect(server.seen).toHaveLength(0);
  });

  it("refuses a path that would reach something else", async (): Promise<void> => {
    const paths: readonly string[] = [
      "customers/", "", "customers/../charges", "customers/%2e%2e/charges", "customers/a?limit=1", "customers/a#b",
      "/v2/core/events", "https://elsewhere.example/v1/customers", "customers//x", "customers\\x",
    ];
    for (const path of paths) await expect(stripe.get(path)).rejects.toThrow("Not a Stripe v1 path");
    expect(server.seen).toHaveLength(0);
  });
});

describe("the settings", (): void => {
  it("refuses a key from the other mode, without repeating the key", (): void => {
    expect((): StripeClient => client({ mode: "live" })).toThrow(/^secretKey is not a live-mode key$/);
    expect((): StripeClient => client({ mode: "test" })).not.toThrow();
    expect((): StripeClient => client({ mode: "live", secretKey: "rk_live_madeup" })).not.toThrow();
  });

  it.each([
    [{ secretKey: "" }, "secretKey"],
    [{ secretKey: "sk_test_x\n" }, "secretKey"],
    [{ apiVersion: "latest" }, "apiVersion"],
    [{ account: "cus_1" }, "account"],
    [{ timeoutMs: 0 }, "timeoutMs"],
    [{ baseUrl: "http://stripe.example" }, "baseUrl"],
  ])("refuses %j", (options: Partial<StripeOptions>, field: string): void => {
    expect((): StripeClient => client(options)).toThrow(field);
  });
});

describe("a list", (): void => {
  beforeEach(async (): Promise<void> => {
    for (let index: number = 1; index <= 7; index += 1) await stripe.post("customers", { name: `n${index}` }, { idempotencyKey: null });
    server.seen.length = 0;
  });

  it("reads every page in order and no page twice", async (): Promise<void> => {
    expect(await names(stripe.list("customers", { limit: 3 }))).toEqual(["n7", "n6", "n5", "n4", "n3", "n2", "n1"]);
    expect(server.seen.map((request: SeenRequest): string => request.url)).toEqual([
      "/v1/customers?limit=3", "/v1/customers?limit=3&starting_after=cus_5", "/v1/customers?limit=3&starting_after=cus_2",
    ]);
  });

  it("asks for 100 at a time by default, and stops asking when the reader stops", async (): Promise<void> => {
    await names(stripe.list("customers"));
    expect(lastRequest().url).toBe("/v1/customers?limit=100");
    server.seen.length = 0;
    for await (const row of stripe.list("customers", { limit: 2 })) {
      expect(row["name"]).toBe("n7");
      break;
    }
    expect(server.seen).toHaveLength(1);
  });

  it("starts after a given object", async (): Promise<void> => {
    expect(await names(stripe.list("customers", { limit: 2, starting_after: "cus_4" }))).toEqual(["n3", "n2", "n1"]);
  });

  it("fails instead of looping when the cursor does not move or the page is empty", async (): Promise<void> => {
    expect((await failure(names(stripe.list("lists/stuck")))).kind).toBe("unreadable-response");
    expect(server.seen).toHaveLength(2);
    expect((await failure(names(stripe.list("lists/empty_but_more")))).kind).toBe("unreadable-response");
  });

  it("refuses something that is not a list, and reading backwards", async (): Promise<void> => {
    await expect(names(stripe.list("customers", { ending_before: "cus_1" }))).rejects.toThrow("reads forwards");
    await expect(names(stripe.list("balance"))).rejects.toThrow("balance did not answer with a Stripe list");
  });
});

describe("a failure", (): void => {
  type Expected = readonly [path: string, kind: string, status: number | undefined, shouldRetry: boolean, isOutcomeUnknown: boolean];
  const cases: readonly Expected[] = [
    ["fail/card", "card", 402, false, false],
    ["fail/param", "invalid-request", 400, false, false],
    ["fail/permission", "permission", 403, false, false],
    ["fail/nothing", "not-found", 404, false, false],
    ["fail/conflict", "conflict", 409, true, true],
    ["fail/busy", "rate-limit", 429, true, false],
    ["fail/final", "api", 500, false, true],
    ["fail/gateway", "api", 502, true, true],
    ["fail/moved", "api", 302, false, true],
    ["fail/html", "unreadable-response", 200, true, true],
    ["fail/array", "unreadable-response", 200, true, true],
    ["fail/hangup", "network", undefined, true, true],
    ["fail/cut", "network", 200, true, true],
    ["fail/silent", "timeout", undefined, true, true],
    ["fail/halfway", "timeout", 200, true, true],
  ];
  it.each(cases)("at %s is a %s error", async (...[path, kind, status, shouldRetry, isOutcomeUnknown]: Expected): Promise<void> => {
    const error: StripeError = await failure(client({ timeoutMs: 300 }).post(path, {}, { idempotencyKey: "k" }));
    expect({ kind: error.kind, status: error.status, shouldRetry: error.shouldRetry, isOutcomeUnknown: error.isOutcomeUnknown })
      .toEqual({ kind, status, shouldRetry, isOutcomeUnknown });
  });

  it("carries Stripe's codes and request id", async (): Promise<void> => {
    const card: StripeError = await failure(stripe.post("fail/card", {}, { idempotencyKey: "k" }));
    expect([card.code, card.declineCode, card.requestId]).toEqual(["card_declined", "insufficient_funds", "req_1"]);
    expect(card.message).toBe("Stripe POST fail/card failed: card, HTTP 402, card_declined, insufficient_funds");
    expect((await failure(stripe.get("fail/param"))).param).toBe("mode");
  });

  it("keeps Stripe's sentence out of the message, the printout and the JSON", async (): Promise<void> => {
    const card: StripeError = await failure(stripe.post("fail/card", {}, { idempotencyKey: "k" }));
    for (const printed of [card.message, inspect(card), JSON.stringify(card), String(card.stack)]) expect(printed).not.toContain("Jenny");
    expect(card.readProviderMessage()).toBe("Your card was declined, Jenny.");
    const denied: StripeError = await failure(client({ secretKey: "sk_test_wrong" }).get("customers"));
    expect(denied.kind).toBe("authentication");
    expect(inspect(denied)).not.toContain("sk_test_wrong");
  });

  it("names a reused key, whose first request is settled", async (): Promise<void> => {
    await stripe.post("customers", { name: "Jenny" }, { idempotencyKey: "k" });
    const error: StripeError = await failure(stripe.post("customers", { name: "Other" }, { idempotencyKey: "k" }));
    expect([error.kind, error.isOutcomeUnknown]).toEqual(["idempotency", false]);
  });

  it("never leaves a read in doubt", async (): Promise<void> => {
    expect((await failure(stripe.get("fail/gateway"))).isOutcomeUnknown).toBe(false);
  });

  it("does not follow a redirect with the key", async (): Promise<void> => {
    await failure(stripe.get("fail/moved"));
    expect(server.seen).toHaveLength(1);
  });

  it("says a server that is not there is a network error", async (): Promise<void> => {
    await server.close();
    const error: StripeError = await failure(stripe.get("customers"));
    expect(error.kind).toBe("network");
    expect(error.cause).toBeInstanceOf(Error);
  });
});
