#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { checkSite, type SiteFinding, type SiteReport } from "./check.js";
import { parseConfig, type SiteConfig } from "./config.js";
import { deployStamp, type DeployStamp, headCommit } from "./stamp.js";

const CONFIG_NAMES: readonly string[] = ["site-check.config.mjs", "site-check.config.js", "site-check.config.ts", "site-check.config.mts"];
const USAGE: string = `Usage: live-site-check [URL] [--config FILE] [--expect BUILD] [--wait TIME] [--json]
       live-site-check stamp FILE

Waits until a site serves the expected build, then checks it as site-check.config.mjs says.
  URL             check this address, such as a preview, not the config's
  --config FILE   the config, site-check.config.mjs or .ts in this folder when left out
  --expect BUILD  the commit or version that must be live, this checkout's commit when left out
  --wait TIME     how long to wait for it, such as 90s or 10m. 5m when left out
  --json          print the report as JSON

live-site-check stamp FILE writes the commit into the build output, for the site to serve.

Exit codes: 0 the site is right, 1 it is not or the build did not go live, 2 could not check it`;

type GivenArguments = {
  readonly positionals: readonly string[];
  readonly values: {
    readonly config?: string;
    readonly expect?: string;
    readonly wait?: string;
    readonly json?: boolean;
    readonly help?: boolean;
  };
};

function readArguments(): GivenArguments {
  return parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string" },
      expect: { type: "string" },
      wait: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}

function parseWait(text: string): number {
  const match: RegExpExecArray | null = /^(\d+)(s|m)$/.exec(text);
  if (match === null) throw new Error(`--wait ${text}: write it as 90s or 10m`);
  return Number(match[1]) * (match[2] === "m" ? 60_000 : 1_000);
}

function configPath(given: string | undefined): string {
  const names: readonly string[] = given === undefined ? CONFIG_NAMES : [given];
  const path: string | undefined = names.map((name: string): string => resolve(name)).find(existsSync);
  if (path === undefined) throw new Error(`No config: looked for ${names.join(", ")} in ${process.cwd()}`);
  return path;
}

function writeStamp(file: string | undefined): number {
  if (file === undefined) throw new Error("live-site-check stamp needs the file to write, such as dist/deploy.json");
  const stamp: DeployStamp = deployStamp(process.env, process.cwd());
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, `${JSON.stringify(stamp, undefined, 2)}\n`);
  console.log(`${file}: ${stamp.commit}, build ${stamp.build}${stamp.dirty === true ? ", with uncommitted changes" : ""}`);
  return 0;
}

async function runCheck({ positionals, values }: GivenArguments): Promise<number> {
  if (positionals.length > 1) throw new Error(`One address at a time, not ${positionals.join(", ")}`);
  const path: string = configPath(values.config);
  const module: unknown = await import(pathToFileURL(path).href);
  const site: unknown = typeof module === "object" && module !== null && "site" in module ? module.site : undefined;
  const config: SiteConfig = parseConfig(site, path);
  const url: string | undefined = positionals[0];
  const expected: string | undefined = values.expect ?? (config.build === undefined ? undefined : headCommit(process.cwd()));
  const report: SiteReport = await checkSite(config, {
    folder: dirname(path),
    onWait: (message: string): void => console.error(message),
    ...(url === undefined ? {} : { url }),
    ...(expected === undefined ? {} : { expected }),
    ...(values.wait === undefined ? {} : { waitMs: parseWait(values.wait) }),
  });
  if (values.json === true) console.log(JSON.stringify(report, undefined, 2));
  else {
    for (const { path: where, message } of report.findings) console.error(`FAIL  ${where} ${message}`);
    const live: string = report.live === undefined ? "" : ` serves ${report.live},`;
    const verdict: string = report.findings.length === 0 ? "nothing wrong" : `${report.findings.length} wrong`;
    console.log(`${report.url}${live} ${report.addresses} addresses checked, ${verdict}`);
  }
  const findings: readonly SiteFinding[] = report.findings;
  return findings.length === 0 ? 0 : 1;
}

async function main(): Promise<number> {
  try {
    const given: GivenArguments = readArguments();
    if (given.values.help === true) {
      console.log(USAGE);
      return 0;
    }
    return given.positionals[0] === "stamp" ? writeStamp(given.positionals[1]) : await runCheck(given);
  } catch (error: unknown) {
    console.error(`live-site-check: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

process.exitCode = await main();
