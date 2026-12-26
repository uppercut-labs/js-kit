import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitHubApp, GitHubError } from "../src/index.js";
import type { GitHubAnswer, GitHubApp, GitHubAppOptions, GitHubInstallation, InstallationToken, ListOptions, TokenScope } from "../src/index.js";
import { APP_ID, jwtProblem, PKCS1_KEY, startFakeGitHub } from "./fake-github.js";
import type { FakeGitHub, SeenRequest } from "./fake-github.js";

const PKCS8_KEY: string = createPrivateKey(PKCS1_KEY).export({ type: "pkcs8", format: "pem" }).toString();

const REPOSITORIES: string = "/installation/repositories";

let server: FakeGitHub;

function app(options: Partial<GitHubAppOptions> = {}): GitHubApp {
  return createGitHubApp({
    appId: APP_ID, privateKey: PKCS1_KEY, userAgent: "kit-tests", baseUrl: server.baseUrl,
    now: (): Date => new Date(Date.now() + server.clockShiftMs), ...options,
  });
}

async function failure(call: Promise<unknown>): Promise<GitHubError> {
  const outcome: unknown = await call.then((): string => "no error", (error: unknown): unknown => error);
  if (!(outcome instanceof GitHubError)) throw new Error(`Expected a GitHubError, got ${String(outcome)}`);
  return outcome;
}

async function collect(rows: AsyncIterable<unknown>): Promise<readonly unknown[]> {
  let found: unknown[] = [];
  for await (const row of rows) found.push(row);
  return found;
}

function lastRequest(): SeenRequest {
  const request: SeenRequest | undefined = server.seen.at(-1);
  if (request === undefined) throw new Error("Nothing was sent");
  return request;
}

beforeEach(async (): Promise<void> => {
  server = await startFakeGitHub();
});
afterEach((): Promise<void> => server.close());

describe("the App's key", (): void => {
  it.each([
    ["the PKCS#1 file GitHub hands out", PKCS1_KEY],
    ["the same key as PKCS#8", PKCS8_KEY],
    ["a key with its line breaks written as \\n, as an environment file keeps it", PKCS1_KEY.replaceAll("\n", "\\n")],
    ["a key with Windows line breaks", PKCS8_KEY.replaceAll("\n", "\r\n")],
    ["a key pasted onto one line", PKCS1_KEY.replaceAll("\n", "")],
  ])("signs with %s", async (_name: string, privateKey: string): Promise<void> => {
    expect((await app({ privateKey }).asApp.request("/app")).data).toEqual({ slug: "made-up-app" });
  });

  it("signs with a 4096-bit key too, whose lengths take more bytes", async (): Promise<void> => {
    const big: string = generateKeyPairSync("rsa", { modulusLength: 4096 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const error: GitHubError = await failure(app({ privateKey: big }).asApp.request("/app"));
    expect(error.readProviderMessage()).toBe("bad signature");
  });

  it("dates its token inside GitHub's limits, even a minute off the right time", async (): Promise<void> => {
    await app().asApp.request("/app");
    const jwt: string = (lastRequest().headers.authorization ?? "").replace("Bearer ", "");
    const now: number = Date.now() / 1000;
    expect([jwtProblem(jwt, now - 55), jwtProblem(jwt, now), jwtProblem(jwt, now + 500)]).toEqual([undefined, undefined, undefined]);
    expect(jwtProblem(jwt, now + 545)).toBe("expired");
  });

  it.each([
    ["", "begins RSA PRIVATE KEY"],
    [PKCS8_KEY.replaceAll("PRIVATE", "ENCRYPTED PRIVATE"), "unencrypted"],
    [PKCS8_KEY.replaceAll("PRIVATE KEY", "OPENSSH PRIVATE KEY"), "begins RSA PRIVATE KEY"],
    [PKCS1_KEY.replace("END RSA", "END"), "begins RSA PRIVATE KEY"],
    [PKCS1_KEY.split("\n").toSpliced(3, 6).join("\n"), "not a readable RSA key"],
  ])("refuses a key it cannot use, without repeating it (%#)", async (privateKey: string, reason: string): Promise<void> => {
    const error: unknown = await app({ privateKey }).asApp.request("/app").catch((caught: unknown): unknown => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect(String(error)).toContain(reason);
    expect(inspect(error)).not.toContain(PKCS1_KEY.split("\n")[12]);
    expect(server.seen).toHaveLength(0);
  });
});

describe("a request", (): void => {
  it("sends the headers GitHub asks for and the token of the installation", async (): Promise<void> => {
    const { status, data }: GitHubAnswer = await app().installation(7).request("/repositories/1/issues", { method: "POST", body: { title: "Hi" } });
    expect([status, data]).toEqual([201, { number: 1, sent: { title: "Hi" } }]);
    expect(lastRequest().headers).toMatchObject({
      "user-agent": "kit-tests", accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10", "content-type": "application/json",
    });
    expect(lastRequest().headers.authorization).toMatch(/^Bearer ghs_/);
  });

  it("gives a file's own text when asked, even when it is JSON", async (): Promise<void> => {
    const answer: GitHubAnswer = await app().installation(7).request("/repos/octo/Repo-1/contents/notes.json?ref=main", { isRaw: true });
    expect(answer.data).toBe('{"kept": "as text"}\n');
  });

  it("gives undefined for an empty answer", async (): Promise<void> => {
    expect(await app().installation(7).request("/empty", { method: "PUT" })).toMatchObject({ status: 204, data: undefined });
  });

  it("follows a renamed repository, and repeats a write only when GitHub says to", async (): Promise<void> => {
    const octo: GitHubInstallation = app().installation(7);
    expect((await octo.request("/repos/octo/old-name")).data).toMatchObject({ id: 1 });
    expect((await octo.request("/repos/octo/old-name/issues", { method: "POST", body: { title: "Hi" } })).data).toEqual({ number: 1, sent: { title: "Hi" } });
    expect((await failure(octo.request("/repos/octo/old-name", { method: "PATCH", body: {} }))).kind).toBe("redirect");
  });

  it("takes the token to no other host, and gives up on a redirect loop", async (): Promise<void> => {
    const octo: GitHubInstallation = app().installation(7);
    expect((await failure(octo.request("/repos/octo/gone-elsewhere"))).kind).toBe("redirect");
    server.seen.length = 0;
    expect((await failure(octo.request("/loop"))).kind).toBe("redirect");
    expect(server.seen).toHaveLength(4);
  });

  it("refuses a path that would reach something else", async (): Promise<void> => {
    const paths: readonly string[] = ["repos/x", "/repos/octo/../../app", "/repos/octo/%2e%2e", "/repos//x", "/repos/octo/a b", "/repos/x#y", "https://elsewhere.example/x", "/"];
    for (const path of paths) await expect(app().installation(7).request(path)).rejects.toThrow("Not a GitHub API path");
    expect(server.seen).toHaveLength(0);
  });
});

describe("an installation token", (): void => {
  it("is asked for once, even by calls that arrive together", async (): Promise<void> => {
    const github: GitHubApp = app();
    await Promise.all([1, 2, 3].map((): Promise<GitHubAnswer> => github.installation(7).request("/repositories/1")));
    await github.installation("7").request("/repositories/1");
    expect(server.mints()).toBe(1);
  });

  it("is replaced five minutes before it ends, once", async (): Promise<void> => {
    const octo: GitHubInstallation = app().installation(7);
    const first: InstallationToken = await octo.token();
    server.clockShiftMs = 54 * 60_000;
    expect(await octo.token()).toEqual(first);
    server.clockShiftMs = 55 * 60_000 + 2000;
    const [second, third]: readonly InstallationToken[] = await Promise.all([octo.token(), octo.token()]);
    expect(second).toEqual(third);
    expect(second?.token).not.toBe(first.token);
    expect(server.mints()).toBe(2);
  });

  it("is kept apart for each scope, whatever order the scope is written in", async (): Promise<void> => {
    const github: GitHubApp = app();
    const scopes: readonly TokenScope[] = [
      {},
      { permissions: { contents: "read" } },
      { permissions: { contents: "read", issues: "write" }, repositories: ["repo-1", "repo-2"] },
      { permissions: { issues: "write", contents: "read" }, repositories: ["repo-2", "repo-1"] },
    ];
    for (const scope of scopes) await github.installation(7, scope).token();
    expect(server.mints()).toBe(3);
    expect(JSON.parse(lastRequest().body)).toEqual({ permissions: { contents: "read", issues: "write" }, repositories: ["repo-1", "repo-2"] });
  });

  it("is dropped when GitHub stops accepting it, so the next call gets a new one", async (): Promise<void> => {
    const octo: GitHubInstallation = app().installation(7);
    server.revoked.add((await octo.token()).token);
    expect((await failure(octo.request("/repositories/1"))).kind).toBe("authentication");
    expect((await octo.request("/repositories/1")).status).toBe(200);
  });

  it("is asked for again after a failure", async (): Promise<void> => {
    const octo: GitHubInstallation = app().installation(7);
    server.grant = { token: "" };
    expect((await failure(octo.token())).kind).toBe("unreadable-response");
    server.grant = {};
    expect((await octo.token()).token).toMatch(/^ghs_/);
  });

  it.each([
    ["another repository", { repositories: ["repo-1"] }, { repositories: [{ id: 1, name: "Repo-1" }, { id: 2, name: "Repo-2" }] }],
    ["a different repository", { repositoryIds: [1] }, { repositories: [{ id: 2, name: "Repo-2" }] }],
    ["every repository", { repositories: ["repo-1"] }, { repository_selection: "all", repositories: undefined }],
    ["fewer repositories", { repositories: ["repo-1", "missing"] }, {}],
    ["another permission", { permissions: { contents: "read" } }, { permissions: { contents: "read", issues: "read" } }],
    ["a higher permission", { permissions: { contents: "read" } }, { permissions: { contents: "write" } }],
    ["no list of permissions", { permissions: { contents: "read" } }, { permissions: undefined }],
  ] satisfies readonly (readonly [string, TokenScope, object])[])("is refused when GitHub grants %s", async (_name: string, scope: TokenScope, grant: object): Promise<void> => {
    server.grant = { ...grant };
    const error: GitHubError = await failure(app().installation(7, scope).request("/repositories/1"));
    expect(error.kind).toBe("grant-mismatch");
    expect(server.seen).toHaveLength(1);
  });

  it("is refused when it has already ended", async (): Promise<void> => {
    server.tokenLife = -10;
    expect((await failure(app().installation(7).token())).kind).toBe("unreadable-response");
  });

  it("cannot be asked for with a scope that means something else", (): void => {
    const scopes: readonly TokenScope[] = [{ repositories: [] }, { repositoryIds: [] }, { permissions: {} }, { repositories: ["a"], repositoryIds: [1] }, { repositoryIds: Array<number>(501).fill(1) }];
    for (const scope of scopes) expect((): GitHubInstallation => app().installation(7, scope)).toThrow(TypeError);
    expect((): GitHubInstallation => app().installation("7/../8")).toThrow("installationId");
  });
});

describe("a list", (): void => {
  function repositories(options: ListOptions = {}): Promise<readonly unknown[]> {
    return collect(app().installation(7).list(REPOSITORIES, { field: "repositories", ...options }));
  }

  it("follows GitHub's links through every page", async (): Promise<void> => {
    expect(await repositories({ mustBeComplete: true })).toMatchObject([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
    expect(server.seen.slice(1).map((request: SeenRequest): string => request.url)).toEqual([
      `${REPOSITORIES}?per_page=100`, `${REPOSITORIES}?per_page=2&q=a,b&page=2`, `${REPOSITORIES}?per_page=2&q=a,b&page=3`,
    ]);
  });

  it("fails when the count moves while it is read, but only if asked to", async (): Promise<void> => {
    server.secondTotal = 6;
    expect(await repositories()).toHaveLength(5);
    expect((await failure(repositories({ mustBeComplete: true }))).kind).toBe("list-changed");
  });

  it("does not loop, and does not follow a link out of the API", async (): Promise<void> => {
    const octo: GitHubInstallation = app().installation(7);
    expect((await failure(collect(octo.list("/lists/loop")))).kind).toBe("unreadable-response");
    expect((await failure(collect(octo.list("/lists/elsewhere")))).kind).toBe("unreadable-response");
  });

  it("says when the answer is not the list that was meant", async (): Promise<void> => {
    const octo: GitHubInstallation = app().installation(7);
    await expect(collect(octo.list(REPOSITORIES))).rejects.toThrow("did not answer with a list");
    await expect(collect(octo.list(REPOSITORIES, { field: "items" }))).rejects.toThrow("a list in items");
    await expect(collect(octo.list("/lists/loop", { mustBeComplete: true }))).rejects.toThrow("no total_count");
  });
});

describe("a failure", (): void => {
  type Expected = readonly [path: string, kind: string, status: number | undefined, isOutcomeUnknown: boolean];
  const cases: readonly Expected[] = [
    ["/fail/permission", "permission", 403, false],
    ["/nothing", "not-found", 404, false],
    ["/fail/invalid", "invalid-request", 422, false],
    ["/fail/conflict", "conflict", 409, false],
    ["/fail/server", "server", 502, true],
    ["/fail/html", "unreadable-response", 200, true],
    ["/fail/hangup", "network", undefined, true],
    ["/fail/silent", "timeout", undefined, true],
  ];
  it.each(cases)("at %s is a %s error", async (...[path, kind, status, isOutcomeUnknown]: Expected): Promise<void> => {
    const octo: GitHubInstallation = app({ timeoutMs: 300 }).installation(7);
    const error: GitHubError = await failure(octo.request(path, { method: "POST", body: {} }));
    expect([error.kind, error.status, error.isOutcomeUnknown, error.retryAt]).toEqual([kind, status, isOutcomeUnknown, undefined]);
    expect((await failure(octo.request(path))).isOutcomeUnknown).toBe(false);
  });

  it.each([
    ["/fail/primary", 3600],
    ["/fail/wait", 30],
    ["/fail/secondary", 60],
    ["/fail/busy", 60],
  ])("at %s is a rate limit that ends in %d seconds", async (path: string, seconds: number): Promise<void> => {
    const error: GitHubError = await failure(app().installation(7).request(path));
    expect(error.kind).toBe("rate-limit");
    expect(Math.abs((error.retryAt?.getTime() ?? 0) - Date.now() - seconds * 1000)).toBeLessThan(2500);
  });

  it("keeps GitHub's sentence and the token out of the message, the printout and the JSON", async (): Promise<void> => {
    const octo: GitHubInstallation = app().installation(7);
    const error: GitHubError = await failure(octo.request("/fail/permission"));
    expect(error.message).toBe("GitHub GET /fail/permission failed: permission, HTTP 403");
    expect(error.requestId).toBe("ABCD:1234");
    for (const printed of [inspect(error), JSON.stringify(error)]) {
      expect(printed).not.toContain("secret-name");
      expect(printed).not.toContain((await octo.token()).token);
    }
    expect(error.readProviderMessage()).toContain("octo/secret-name");
  });
});

describe("GraphQL", (): void => {
  it("gives the data beside the errors, since GitHub sends both", async (): Promise<void> => {
    const { data, errors }: Awaited<ReturnType<GitHubInstallation["graphql"]>> = await app().installation(7).graphql("query { node }", { id: 1 });
    expect(data).toEqual({ node: null });
    expect(errors).toMatchObject([{ type: "NOT_FOUND" }]);
    expect(JSON.parse(lastRequest().body)).toEqual({ query: "query { node }", variables: { id: 1 } });
  });

  it("finds the rate limit that GitHub reports in a 200", async (): Promise<void> => {
    const error: GitHubError = await failure(app().installation(7).graphql("query { tooMuch }"));
    expect(error.kind).toBe("rate-limit");
    expect(Math.abs((error.retryAt?.getTime() ?? 0) - Date.now() - 3_600_000)).toBeLessThan(2500);
    expect(error.isOutcomeUnknown).toBe(false);
  });
});

describe("the settings", (): void => {
  it.each([
    [{ appId: "" }, "appId"],
    [{ userAgent: " " }, "userAgent"],
    [{ apiVersion: "latest" }, "apiVersion"],
    [{ timeoutMs: 1.5 }, "timeoutMs"],
    [{ baseUrl: "http://github.example" }, "baseUrl"],
  ])("refuses %j", (options: Partial<GitHubAppOptions>, field: string): void => {
    expect((): GitHubApp => app(options)).toThrow(field);
  });
});
