import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { deployStamp, type DeployStamp } from "../src/index.ts";
import { type Answer, cleanUp, type CommandResult, createFolder, packageRoot, runCommand, siteOf, startServer, type TestServer } from "./server.ts";

afterAll(cleanUp);

const COMMIT: string = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3";
/** What a build host sets, emptied so that a test does not read the machine it runs on. */
const NO_HOST: Readonly<Record<string, string>> = { WORKERS_CI_COMMIT_SHA: "", CF_PAGES_COMMIT_SHA: "", VERCEL_GIT_COMMIT_SHA: "", GITHUB_SHA: "" };

async function run(args: readonly string[], cwd: string): Promise<CommandResult> {
  return runCommand(process.execPath, [join(packageRoot, "dist/bin.js"), ...args], cwd, NO_HOST);
}

async function createCheckout(files: Readonly<Record<string, string>>): Promise<string> {
  const folder: string = createFolder({ ".gitignore": "dist\n", ...files });
  await runCommand("git", ["init", "--quiet", "--initial-branch", "main"], folder);
  await runCommand("git", ["add", "--all"], folder);
  await runCommand("git", ["-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "--quiet", "--message", "first"], folder);
  return folder;
}

describe("the stamp", (): void => {
  it.each<readonly [string, Readonly<Record<string, string>>, DeployStamp]>([
    ["Workers Builds", { WORKERS_CI_COMMIT_SHA: COMMIT.toUpperCase(), WORKERS_CI_BRANCH: "main", WORKERS_CI_BUILD_UUID: "b1" }, { commit: COMMIT, branch: "main", build: "b1" }],
    ["Cloudflare Pages", { CF_PAGES_COMMIT_SHA: COMMIT, CF_PAGES_BRANCH: "main", CF_PAGES_URL: "https://x.pages.dev" }, { commit: COMMIT, branch: "main", build: "https://x.pages.dev" }],
    ["Vercel", { VERCEL_GIT_COMMIT_SHA: COMMIT, VERCEL_GIT_COMMIT_REF: "fix", VERCEL_DEPLOYMENT_ID: "dpl_1" }, { commit: COMMIT, branch: "fix", build: "dpl_1" }],
    ["GitHub Actions", { GITHUB_SHA: COMMIT, GITHUB_RUN_ID: "7" }, { commit: COMMIT, branch: null, build: "7" }],
  ])("comes from %s, with no git at hand", (_host: string, environment: Readonly<Record<string, string>>, expected: DeployStamp): void => {
    expect(deployStamp(environment, "/nowhere")).toEqual(expected);
  });

  it("comes from the checkout otherwise, and says when that has changes", async (): Promise<void> => {
    const folder: string = await createCheckout({ "a.txt": "a" });
    const head: string = (await runCommand("git", ["rev-parse", "HEAD"], folder)).stdout.trim();
    const written: CommandResult = await run(["stamp", "dist/deploy.json"], folder);
    expect([written.code, written.stdout]).toEqual([0, `dist/deploy.json: ${head}, build local\n`]);
    expect(JSON.parse(readFileSync(join(folder, "dist/deploy.json"), "utf8"))).toEqual({ commit: head, branch: "main", build: "local" });
    writeFileSync(join(folder, "a.txt"), "b");
    await run(["stamp", "dist/deploy.json"], folder);
    expect(JSON.parse(readFileSync(join(folder, "dist/deploy.json"), "utf8"))).toEqual({ commit: head, branch: "main", build: "local", dirty: true });
  });

  it("is refused without a full commit", (): void => {
    expect((): unknown => deployStamp({ WORKERS_CI_COMMIT_SHA: "d4e5f6a" }, ".")).toThrow('WORKERS_CI_COMMIT_SHA gave "d4e5f6a", not a full commit');
  });
});

describe("the command", (): void => {
  it("expects this checkout's commit, compares the build beside the config, and prints a line for each fault", async (): Promise<void> => {
    let commit: string = "";
    const { url }: TestServer = await startServer((path: string): Answer => {
      if (path === "/deploy.json") return { body: JSON.stringify({ commit }) };
      return path === "/" ? { body: "home" } : { status: 404 };
    });
    const folder: string = await createCheckout({
      "site-check.config.mjs": 'export const site = { url: "https://example.org", build: { path: "/deploy.json" }, pages: [{ path: "/", sameAs: "dist/index.html" }, { path: "/about" }] };',
    });
    await run(["stamp", "dist/index.html"], folder);
    writeFileSync(join(folder, "dist/index.html"), "home");
    commit = (await runCommand("git", ["rev-parse", "HEAD"], folder)).stdout.trim();
    const result: CommandResult = await run([url], folder);
    expect(result.stderr).toBe("FAIL  /about answers 404, not 200\n");
    expect(result.stdout).toBe(`${url} serves ${commit}, 3 addresses checked, 1 wrong\n`);
    expect(result.code).toBe(1);
    const json: CommandResult = await run([url, "--json", "--expect", "9.9.9", "--wait", "0s"], folder);
    expect(JSON.parse(json.stdout)).toMatchObject({ url, findings: [{ path: "/deploy.json", message: `serves ${commit}. 9.9.9 is not live` }] });
    expect(json.code).toBe(1);
  });

  it("exits 0 for a site that is right", async (): Promise<void> => {
    const { url }: TestServer = await startServer(siteOf({ "/": { body: "home" } }));
    const folder: string = createFolder({ "other.mjs": `export const site = { url: ${JSON.stringify(url)}, pages: [{ path: "/" }] };` });
    const result: CommandResult = await run(["--config", "other.mjs"], folder);
    expect([result.code, result.stdout, result.stderr]).toEqual([0, `${url} 1 addresses checked, nothing wrong\n`, ""]);
  });

  it.each<readonly [string, string, readonly string[], string]>([
    ["no config", "", ["--config", "gone.mjs"], "No config: looked for gone.mjs"],
    ["a config about nothing", '{ url: "https://example.org" }', [], "names nothing to check"],
    ["a misspelled key", '{ url: "https://example.org", page: [] }', [], "unknown page. A check under a misspelled name would never run"],
    ["a misspelled page key", '{ url: "https://example.org", pages: [{ path: "/", contain: ["x"] }] }', [], "unknown contain"],
    ["a path without a slash", '{ url: "https://example.org", pages: [{ path: "about" }] }', [], "about must start with one /"],
    ["an address with a path", '{ url: "https://example.org/docs", pages: [{ path: "/" }] }', [], "has a path"],
    ["another protocol", '{ url: "ftp://example.org", pages: [{ path: "/" }] }', [], "not an http or https address"],
    ["an unset bypass header", '{ url: "https://example.org", pages: [{ path: "/" }], requestHeaders: { "x-bypass": process.env.NOT_SET_HERE } }', [], "the request header x-bypass has no value"],
    ["an expected build it cannot read", '{ url: "https://example.org", pages: [{ path: "/" }] }', ["--expect", "1.0.0"], "the config has no build address"],
    ["a wait it cannot read", '{ url: "https://example.org", pages: [{ path: "/" }] }', ["--wait", "ten"], "write it as 90s or 10m"],
    ["a stamp with no file", '{ url: "https://example.org", pages: [{ path: "/" }] }', ["stamp"], "needs the file to write"],
  ])("exits 2 for %s", async (_case: string, site: string, args: readonly string[], message: string): Promise<void> => {
    const result: CommandResult = await run(args, createFolder(site === "" ? {} : { "site-check.config.mjs": `export const site = ${site};` }));
    expect(result.stderr).toContain(message);
    expect(result.code).toBe(2);
  });
});
