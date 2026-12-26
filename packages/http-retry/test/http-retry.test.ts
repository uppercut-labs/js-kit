import { afterEach, describe, expect, it } from "vitest";
import cases from "../cases/http-retry.json" with { type: "json" };
import {
  retryAfterMs,
  retryDelayMs,
  retryFetch,
  type RetryNotice,
  type RetryOutcome,
  type RetryPolicy,
} from "../src/index.js";
import { startScriptedServer, type ScriptedAnswer, type ScriptedServer, type SeenRequest } from "./scripted-server.js";

type RetryAfterCase = { readonly value: string; readonly now: string; readonly ms: number | null };

type DelayCase = {
  readonly name: string;
  readonly policy: unknown;
  readonly retry: number;
  readonly retryAfter: string | null;
  readonly random: number;
  readonly ms: number;
};

type CallCase = {
  readonly name: string;
  readonly policy: unknown;
  readonly answers: readonly unknown[];
  readonly waits: readonly number[];
  readonly ends: number | string;
};

let servers: ScriptedServer[] = [];

async function serverWith(...answers: readonly ScriptedAnswer[]): Promise<ScriptedServer> {
  const server: ScriptedServer = await startScriptedServer(answers);
  servers.push(server);
  return server;
}

afterEach(async (): Promise<void> => {
  await Promise.all(servers.map((server: ScriptedServer): Promise<void> => server.close()));
  servers = [];
});

const OK: ScriptedAnswer = { status: 200, body: "ok" };
const FAST: RetryPolicy = { baseDelayMs: 1 };

describe("the cases shared with the Python package", (): void => {
  it("has cases of every kind", (): void => {
    for (const list of [cases.retryAfter, cases.delay, cases.badPolicy, cases.calls]) {
      expect(list.length).toBeGreaterThan(0);
    }
  });

  it.each(cases.retryAfter)("reads Retry-After $value", (one: RetryAfterCase): void => {
    expect(retryAfterMs(one.value, Date.parse(one.now))).toBe(one.ms);
  });

  it.each(cases.delay)("waits: $name", (one: DelayCase): void => {
    expect(retryDelayMs(one.retry, one.retryAfter, one.policy as RetryPolicy, (): number => one.random)).toBe(one.ms);
  });

  it.each(cases.badPolicy)("refuses the policy %j", async (policy: unknown): Promise<void> => {
    await expect(retryFetch("http://127.0.0.1:1/", {}, policy as RetryPolicy)).rejects.toThrow(RangeError);
  });

  it.each(cases.calls)("calls a real server: $name", async (one: CallCase): Promise<void> => {
    const server: ScriptedServer = await serverWith(...(one.answers as readonly ScriptedAnswer[]));
    let waits: number[] = [];
    const call: Promise<Response> = retryFetch(server.url, {}, {
      ...(one.policy as RetryPolicy),
      sleep: async (ms: number): Promise<void> => {
        waits.push(ms);
      },
    });
    if (one.ends === "lost") {
      await expect(call).rejects.toThrow("fetch failed");
    } else {
      expect((await call).status).toBe(one.ends);
    }
    expect(waits).toEqual(one.waits);
    expect(server.seen).toHaveLength(one.answers.length);
  });
});

describe("which requests may be sent twice", (): void => {
  it.each(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"])("sends %s again after a 503", async (method: string): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 503 }, OK);
    expect((await retryFetch(server.url, { method }, FAST)).status).toBe(200);
  });

  it.each(["POST", "PATCH"])("does not send %s again after a 503 or a lost connection", async (method: string): Promise<void> => {
    const busy: ScriptedServer = await serverWith({ status: 503 }, OK);
    expect((await retryFetch(busy.url, { method, body: "x" }, FAST)).status).toBe(503);
    const lost: ScriptedServer = await serverWith("lost", OK);
    await expect(retryFetch(lost.url, { method, body: "x" }, FAST)).rejects.toThrow("fetch failed");
    expect([busy.seen.length, lost.seen.length]).toEqual([1, 1]);
  });

  it("sends a POST again after a 429, with the same body", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 429, retryAfter: "0" }, OK);
    expect((await retryFetch(server.url, { method: "POST", body: "order 7" }, FAST)).status).toBe(200);
    expect(server.seen.map((request: SeenRequest): string => request.body)).toEqual(["order 7", "order 7"]);
  });

  it("takes an Idempotency-Key, or the caller's word, as leave to send a POST again", async (): Promise<void> => {
    const keyed: ScriptedServer = await serverWith("lost", { status: 503 }, OK);
    const headers: Record<string, string> = { "Idempotency-Key": "7f3c" };
    expect((await retryFetch(keyed.url, { method: "POST", body: "x", headers }, FAST)).status).toBe(200);
    const told: ScriptedServer = await serverWith({ status: 502 }, OK);
    const post: RequestInit = { method: "POST", body: "x" };
    expect((await retryFetch(told.url, post, { ...FAST, isIdempotent: true })).status).toBe(200);
  });

  it("does not send a GET twice when told it does harm", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 503 }, OK);
    expect((await retryFetch(server.url, {}, { ...FAST, isIdempotent: false })).status).toBe(503);
  });

  it("sends a Request's body on every try, and reads its method", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 429 }, { status: 429 }, OK, { status: 503 });
    const request: Request = new Request(server.url, { method: "POST", body: "again" });
    expect((await retryFetch(request, {}, FAST)).status).toBe(200);
    expect(server.seen.map((seen: SeenRequest): string => seen.body)).toEqual(["again", "again", "again"]);
    const second: Request = new Request(server.url, { method: "POST", body: "once" });
    expect((await retryFetch(second, {}, FAST)).status).toBe(503);
  });

  it("sends a stream once, since it cannot be read again", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 429 }, OK);
    const init: RequestInit & { readonly duplex: "half" } = { method: "PUT", body: new Blob(["x"]).stream(), duplex: "half" };
    expect((await retryFetch(server.url, init, FAST)).status).toBe(429);
    expect(server.seen).toHaveLength(1);
  });

  it("never retries a bad URL or a bad header", async (): Promise<void> => {
    let notices: RetryNotice[] = [];
    const options: { readonly onRetry: (notice: RetryNotice) => void; readonly isIdempotent: boolean } = {
      isIdempotent: true,
      onRetry: (notice: RetryNotice): void => {
        notices.push(notice);
      },
    };
    await expect(retryFetch("not a url", {}, options)).rejects.toThrow(TypeError);
    await expect(retryFetch("http://127.0.0.1:1/", { headers: { "bad name": "x" } }, options)).rejects.toThrow(TypeError);
    expect(notices).toEqual([]);
  });
});

describe("on the real clock", (): void => {
  it("waits out Retry-After in seconds and as a date", async (): Promise<void> => {
    const inTwoSeconds: string = new Date(Date.now() + 2000).toUTCString();
    const server: ScriptedServer = await serverWith({ status: 429, retryAfter: "1" }, { status: 429, retryAfter: inTwoSeconds }, OK);
    expect((await retryFetch(server.url)).status).toBe(200);
    const [first, second]: readonly (SeenRequest | undefined)[] = server.seen;
    expect((second?.atMs ?? 0) - (first?.atMs ?? 0)).toBeGreaterThan(980);
    expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(inTwoSeconds) - 5);
  });

  it("returns the refusal at once when the wait would not fit in the budget", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 429, retryAfter: "20", body: "slow down" }, OK);
    const startedAt: number = performance.now();
    const response: Response = await retryFetch(server.url, {}, { budgetMs: 2000 });
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect([response.status, await response.text()]).toEqual([429, "slow down"]);
  });

  it("stops a try that is still waiting when the budget runs out", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 503 }, "silent", OK);
    const startedAt: number = performance.now();
    await expect(retryFetch(server.url, {}, { ...FAST, budgetMs: 300 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(performance.now() - startedAt).toBeGreaterThan(290);
    expect(performance.now() - startedAt).toBeLessThan(1500);
    await server.abandoned;
    expect(server.seen).toHaveLength(2);
  });

  it("gives up on one silent try and makes another", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith("silent", OK);
    const response: Response = await retryFetch(server.url, {}, { ...FAST, attemptTimeoutMs: 200 });
    expect(response.status).toBe(200);
    await server.abandoned;
  });

  it("leaves the returned body alone after the time is up", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 200, body: "x".repeat(4_000_000) });
    const response: Response = await retryFetch(server.url, {}, { attemptTimeoutMs: 100, budgetMs: 100 });
    await new Promise<void>((resolve: () => void): void => {
      setTimeout(resolve, 200);
    });
    expect((await response.text()).length).toBe(4_000_000);
  });

  it("aborts a wait at once with the caller's reason", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 429, retryAfter: "20" }, OK);
    let controller: AbortController = new AbortController();
    const startedAt: number = performance.now();
    const call: Promise<Response> = retryFetch(server.url, { signal: controller.signal }, {
      onRetry: (): void => {
        setTimeout((): void => controller.abort(new Error("the page closed")), 50);
      },
    });
    await expect(call).rejects.toThrow("the page closed");
    expect(performance.now() - startedAt).toBeLessThan(2000);
    expect(server.seen).toHaveLength(1);
  });

  it("does not start a wait that was aborted while it was being decided", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 429, retryAfter: "20" }, OK);
    let controller: AbortController = new AbortController();
    const call: Promise<Response> = retryFetch(server.url, { signal: controller.signal }, {
      onRetry: (): void => controller.abort(new Error("enough")),
    });
    await expect(call).rejects.toThrow("enough");
  });

  it("aborts a try in flight, or before the first, and never retries it", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith("silent", OK);
    let notices: number = 0;
    const during: Promise<Response> = retryFetch(server.url, { signal: AbortSignal.timeout(100) }, {
      budgetMs: 5000,
      onRetry: (): void => {
        notices += 1;
      },
    });
    await expect(during).rejects.toMatchObject({ name: "TimeoutError" });
    expect(notices).toBe(0);
    await expect(retryFetch(server.url, { signal: AbortSignal.abort() }, FAST)).rejects.toMatchObject({ name: "AbortError" });
    const request: Request = new Request(server.url, { signal: AbortSignal.abort() });
    await expect(retryFetch(request, {}, FAST)).rejects.toMatchObject({ name: "AbortError" });
    expect(server.seen).toHaveLength(1);
  });

  it("keeps the caller's signal on the body it returns", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 200, body: "x".repeat(20_000_000) });
    let controller: AbortController = new AbortController();
    const response: Response = await retryFetch(server.url, { signal: controller.signal }, { budgetMs: 5000 });
    controller.abort();
    await expect(response.text()).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("what the caller can add", (): void => {
  it("lets retryIf read a body, stop a retry and force one", async (): Promise<void> => {
    const off: ScriptedServer = await serverWith({ status: 503, body: "api_disabled" }, OK);
    async function unlessDisabled(outcome: RetryOutcome): Promise<boolean | undefined> {
      const isDisabled: boolean =
        outcome.kind === "response" && (await outcome.response.clone().text()) === "api_disabled";
      return isDisabled ? false : undefined;
    }
    const stopped: Response = await retryFetch(off.url, {}, { ...FAST, retryIf: unlessDisabled });
    expect([stopped.status, await stopped.text()]).toEqual([503, "api_disabled"]);
    const soft: ScriptedServer = await serverWith({ status: 200, body: "overloaded" }, OK);
    let asked: number = 0;
    const forced: Response = await retryFetch(soft.url, { method: "POST" }, {
      ...FAST,
      retryIf: (): boolean => {
        asked += 1;
        return asked === 1;
      },
    });
    expect(await forced.text()).toBe("ok");
  });

  it("tells onRetry about every wait", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 429, retryAfter: "0" }, "lost", OK);
    let notices: string[] = [];
    await retryFetch(server.url, {}, {
      ...FAST,
      onRetry: ({ attempt, delayMs, outcome }: RetryNotice): void => {
        notices.push(`${attempt} ${delayMs} ${outcome.kind === "response" ? outcome.response.status : outcome.kind}`);
      },
    });
    expect(notices).toEqual(["1 0 429", "2 2 failure"]);
  });

  it("does not start a wait longer than a timer can hold", async (): Promise<void> => {
    const server: ScriptedServer = await serverWith({ status: 429, retryAfter: "9999999" }, OK);
    expect((await retryFetch(server.url, {}, { maxDelayMs: null })).status).toBe(429);
    expect(server.seen).toHaveLength(1);
  });

  it.each([{ budgetMs: 0 }, { attemptTimeoutMs: Number.NaN }, { attempts: 1.5 }])("refuses %j", async (options: object): Promise<void> => {
    await expect(retryFetch("http://127.0.0.1:1/", {}, options)).rejects.toThrow(RangeError);
  });
});
