import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type Environment = Readonly<Record<string, string | undefined>>;

export type RunOptions = {
  readonly cwd: string;
  readonly env?: Environment;
  readonly timeoutMs: number;
  /** Start through cmd.exe, which a .cmd file on Windows needs. */
  readonly isShell?: boolean;
};

export type RunResult = {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly isTimedOut: boolean;
};

const MAX_OUTPUT: number = 4 * 1024 * 1024;

export async function runCommand(command: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
  return new Promise<RunResult>((resolve: (result: RunResult) => void, reject: (error: Error) => void): void => {
    let child: ChildProcess;
    try {
      child = start(command, args, options);
    } catch (error: unknown) {
      // macOS refuses a script without a #! line, and a shell then runs it with sh. Linux does that by itself.
      if (!(error instanceof Error && "code" in error && error.code === "ENOEXEC")) throw error;
      child = start("/bin/sh", [command, ...args], options);
    }
    let stdout: string = "";
    let stderr: string = "";
    let isTimedOut: boolean = false;
    let timer: NodeJS.Timeout = setTimeout((): void => {
      isTimedOut = true;
      stopProcess(child);
    }, options.timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string): void => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT);
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string): void => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT);
    });
    child.on("error", (error: Error): void => {
      clearTimeout(timer);
      reject(new Error(`${command} could not start: ${error.message}`, { cause: error }));
    });
    child.on("close", (code: number | null): void => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, isTimedOut });
    });
  });
}

function start(command: string, args: readonly string[], options: RunOptions): ChildProcess {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    shell: options.isShell ?? false,
    // Its own process group, so a timeout stops what the command started too.
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

function stopProcess(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error: unknown) {
    // It ended by itself in the meantime.
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

/** The part of a program's output that says what went wrong: from its first error line, without the stack under it. */
function errorLines(output: string): string {
  const lines: readonly string[] = output
    .trim()
    .split("\n")
    .filter((line: string): boolean => !/^\s+at |^Node\.js v|^\s+code: '|^}$/.test(line));
  const start: number = lines.findIndex((line: string): boolean => /^(?:Uncaught )?(?:\w*Error\b|npm error)/.test(line));
  return (start === -1 ? lines.slice(-12) : lines.slice(start, start + 12))
    .join("\n").trim();
}

/** The text with paths written from the folder. Windows programs print either slash, and two of them inside quotes. */
export function withoutFolder(text: string, folder: string): string {
  if (process.platform !== "win32") return text.replaceAll(`${folder}/`, "");
  const parts: readonly string[] = folder.split(/[\\/]/).map((part: string): string => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(`${parts.join("[\\\\/]+")}[\\\\/]+`, "gi"), "");
}

/** What went wrong with a run, in the words of the program itself. */
export function failureText(result: RunResult, timeoutMs: number): string {
  if (result.isTimedOut) return `it did not finish in ${timeoutMs / 1000} seconds`;
  const output: string = errorLines(result.stderr) || errorLines(result.stdout);
  return `it exited ${result.code}${output === "" ? "" : `:\n${output}`}`;
}

/**
 * Settings that `npm run` and `npm publish` hand to the programs they start, and that would change what a second npm does:
 * under `npm publish --dry-run`, for one, `npm pack` prints a tarball's name and writes none.
 */
const INHERITED_SETTINGS: ReadonlySet<string> = new Set([
  "npm_config_dry_run",
  "npm_config_global",
  "npm_config_ignore_scripts",
  "npm_config_include",
  "npm_config_include_workspace_root",
  "npm_config_json",
  "npm_config_local_prefix",
  "npm_config_location",
  "npm_config_omit",
  "npm_config_only",
  "npm_config_pack_destination",
  "npm_config_package_lock_only",
  "npm_config_prefix",
  "npm_config_production",
  "npm_config_workspace",
  "npm_config_workspaces",
  "init_cwd",
  "node_env",
  "node_options",
  "node_path",
]);

/** The environment without what an outer npm or a test runner put there. Registry, sign-in and proxy settings stay. */
export function cleanEnvironment(environment: Environment): Environment {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]: [string, string | undefined]): boolean => {
      const key: string = name.toLowerCase().replaceAll("-", "_");
      return !INHERITED_SETTINGS.has(key) && !/^npm_(?:package|lifecycle|command)/.test(key);
    }),
  );
}

type NpmCommand = {
  readonly command: string;
  readonly prefix: readonly string[];
};

/** npm itself, never through its .cmd file. `npm_execpath` is only trusted when it is npm: pnpm and Yarn set it too. */
function npmCommand(): NpmCommand {
  const outer: string | undefined = process.env["npm_execpath"];
  const besideNode: string = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  const script: string | undefined = [
    ...(outer !== undefined && basename(outer) === "npm-cli.js" ? [outer] : []),
    ...(process.platform === "win32" ? [besideNode] : []),
  ].find(existsSync);
  return script === undefined ? { command: "npm", prefix: [] } : { command: process.execPath, prefix: [script] };
}

/** Runs npm and gives back what it printed, or throws with npm's own error. */
export async function runNpm(args: readonly string[], cwd: string, timeoutMs: number): Promise<string> {
  const { command, prefix }: NpmCommand = npmCommand();
  const result: RunResult = await runCommand(command, [...prefix, ...args], { cwd, env: cleanEnvironment(process.env), timeoutMs });
  if (result.code !== 0) throw new Error(`npm ${args.join(" ")}: ${failureText(result, timeoutMs)}`);
  return result.stdout;
}
