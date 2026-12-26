#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { NoticesConfig } from "./config.js";
import { MissingLicenceError, noticesDifference, type NoticeSection, renderNotices } from "./notices.js";
import { isJsonObject, type JsonObject } from "./package-folder.js";

const CONFIG_NAMES: readonly string[] = ["notices.config.mjs", "notices.config.js", "notices.config.ts", "notices.config.mts"];
const CONFIG_KEYS: readonly string[] = ["output", "title", "intro", "sections", "overrides"];
const USAGE: string = `Usage: third-party-notices [--config FILE] [--check]

Writes the notices file that notices.config.mjs describes.
  --config FILE  the config, notices.config.mjs or .ts in this folder when left out
  --check        write nothing; fail when the file on disk is out of date

Exit codes: 0 written or up to date, 1 out of date or a licence text is missing, 2 could not run`;

type Arguments = {
  readonly config: string | undefined;
  readonly isCheck: boolean;
  readonly isHelp: boolean;
};

function readArguments(): Arguments {
  const { values }: { readonly values: { readonly config?: string; readonly check?: boolean; readonly help?: boolean } } = parseArgs({
    options: { config: { type: "string" }, check: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  return { config: values.config, isCheck: values.check ?? false, isHelp: values.help ?? false };
}

function configPath(given: string | undefined): string {
  const names: readonly string[] = given === undefined ? CONFIG_NAMES : [given];
  const path: string | undefined = names.map((name: string): string => resolve(name)).find(existsSync);
  if (path === undefined) throw new Error(`No config: looked for ${names.join(", ")} in ${process.cwd()}`);
  return path;
}

function parseConfig(value: unknown, path: string): NoticesConfig {
  if (!isJsonObject(value)) throw new Error(`${path} must export an object named notices`);
  const unknownKeys: readonly string[] = Object.keys(value).filter((key: string): boolean => !CONFIG_KEYS.includes(key));
  if (unknownKeys.length > 0) throw new Error(`${path}: unknown ${unknownKeys.join(", ")}`);
  const { output, title, sections }: JsonObject = value;
  if (typeof output !== "string" || typeof title !== "string" || typeof sections !== "function") {
    throw new Error(`${path}: notices needs output and title as text, and sections as a function`);
  }
  // The checks above cover what a plain .mjs config can get wrong; the rest is typed by defineNotices.
  return value as NoticesConfig;
}

async function run(args: Arguments): Promise<number> {
  const path: string = configPath(args.config);
  const module: unknown = await import(pathToFileURL(path).href);
  const { output, title, intro, sections, overrides }: NoticesConfig = parseConfig(
    isJsonObject(module) ? module["notices"] : undefined,
    path,
  );
  const found: readonly NoticeSection[] = await sections();
  const text: string = renderNotices({
    title,
    sections: found,
    ...(intro === undefined ? {} : { intro }),
    ...(overrides === undefined ? {} : { overrides }),
  });
  const file: string = resolve(dirname(path), output);
  const shown: string = relative(process.cwd(), file).split(sep).join("/") || file;
  const count: number = found.reduce((total: number, { entries }: NoticeSection): number => total + (entries?.length ?? 0), 0);
  if (!args.isCheck) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    console.log(`${shown}: written, ${count} packages`);
    return 0;
  }
  if (!existsSync(file)) {
    console.error(`${shown} does not exist. Run third-party-notices without --check to write it.`);
    return 1;
  }
  const changes: readonly string[] = noticesDifference(readFileSync(file, "utf8"), text);
  if (changes.length === 0) {
    console.log(`${shown}: up to date, ${count} packages`);
    return 0;
  }
  console.error(`${shown} is out of date:\n${changes.join("\n")}\nRun third-party-notices without --check to update it.`);
  return 1;
}

async function main(): Promise<number> {
  try {
    const args: Arguments = readArguments();
    if (args.isHelp) {
      console.log(USAGE);
      return 0;
    }
    return await run(args);
  } catch (error: unknown) {
    console.error(`third-party-notices: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof MissingLicenceError ? 1 : 2;
  }
}

process.exitCode = await main();
