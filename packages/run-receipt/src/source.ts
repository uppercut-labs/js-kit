// Whether the code a run used is what was committed, and if not, which files and what is in them.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { comparePaths, errorText, hashFile, ReceiptError, type Source } from "./receipt.js";

type GitAnswer = {
  readonly code: number;
  readonly stdout: Buffer;
  readonly stderr: string;
};

/**
 * Compares the repository at root with its commit, or only the given paths in it.
 *
 * New files count as changes and ignored files do not. When Git cannot answer the source is unknown, never clean.
 * A path that names nothing throws a ReceiptError, because Git calls it clean.
 */
export async function readSource(root: string, paths: readonly string[] = []): Promise<Source> {
  for (const path of paths) {
    if (!existsSync(join(root, path)) && (await runGit(root, ["ls-files", "--", path])).stdout.length === 0) {
      throw new ReceiptError(`${path} is not in ${root}, so looking at it would always say clean`);
    }
  }
  const status: GitAnswer = await runGit(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
    "--ignore-submodules=none",
    "--",
    ...paths,
  ]);
  if (status.code !== 0) return { kind: "unknown", paths, reason: `git status failed: ${firstLine(status.stderr)}` };
  const head: GitAnswer = await runGit(root, ["rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0) return { kind: "unknown", paths, reason: "the repository has no commit yet" };
  const commit: string = head.stdout.toString("ascii").trim();
  if (status.stdout.length === 0) return { kind: "clean", commit, paths };
  const top: string = (await runGit(root, ["rev-parse", "--show-toplevel"])).stdout.toString().replace(/\r?\n$/, "");
  try {
    const changes: readonly string[] = parseChanges(status.stdout);
    let descriptions: string[] = [];
    // One at a time: a tree can have more changed files than a process may hold open.
    for (const change of changes) descriptions.push(await describeChange(join(top, change)));
    return { kind: "dirty", commit, paths, changes, digest: changesDigest(changes, descriptions) };
  } catch (error) {
    if (!(error instanceof ReceiptError)) throw error;
    return { kind: "unknown", paths, reason: error.message };
  }
}

/** Each entry is two status letters, a space and the path. A folder ends in a slash. */
function parseChanges(status: Buffer): readonly string[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(status);
  } catch (error) {
    throw new ReceiptError("the name of a changed file is not UTF-8", { cause: error });
  }
  const names: readonly string[] = text
    .split("\0")
    .filter((entry: string): boolean => entry !== "")
    .map((entry: string): string => entry.slice(3).replace(/\/$/, ""));
  return [...new Set(names)].sort(comparePaths);
}

/** One hash for a set of changes, by the README's rule. Both lists are already in path order. */
function changesDigest(changes: readonly string[], descriptions: readonly string[]): string {
  const lines: readonly string[] = changes.map(
    (path: string, index: number): string => `${path}\0${descriptions[index] ?? ""}\n`,
  );
  return createHash("sha256").update(lines.join("")).digest("hex");
}

async function describeChange(file: string): Promise<string> {
  let found: Stats;
  try {
    found = await lstat(file);
  } catch (error) {
    if (!existsSync(file)) return "gone";
    throw new ReceiptError(`a changed file could not be read: ${errorText(error)}`, { cause: error });
  }
  if (found.isSymbolicLink())
    return `link:${createHash("sha256")
      .update(await readlink(file))
      .digest("hex")}`;
  if (!found.isDirectory()) return `file:${(await hashFile(file, file)).sha256}`;
  // Git reports a repository inside this one as a folder: a submodule, or a clone that was never added.
  const inner: Source = await readSource(file);
  switch (inner.kind) {
    case "clean":
      return `repository:${inner.commit}:clean`;
    case "dirty":
      return `repository:${inner.commit}:${inner.digest}`;
    case "unknown":
      throw new ReceiptError(`a changed file could not be read: ${file}: ${inner.reason}`);
    default:
      return assertNever(inner);
  }
}

function runGit(folder: string, words: readonly string[]): Promise<GitAnswer> {
  // In a Git hook, GIT_DIR and GIT_INDEX_FILE would answer for another folder. The lock is left alone so that a
  // receipt never makes a commit somewhere else fail. A path means itself, whatever characters it has.
  const kept: readonly [string, string | undefined][] = Object.entries(process.env).filter(
    ([name]: [string, string | undefined]): boolean => !name.startsWith("GIT_"),
  );
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(kept),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_LITERAL_PATHSPECS: "1",
    LC_ALL: "C",
  };
  return new Promise((resolve: (answer: GitAnswer) => void): void => {
    let child: ChildProcessByStdio<null, Readable, Readable> = spawn("git", words, {
      cwd: folder,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout: Buffer[] = [];
    let stderr: string = "";
    child.stdout.on("data", (block: Buffer): number => stdout.push(block));
    child.stderr.on("data", (block: Buffer): void => {
      stderr += block.toString();
    });
    child.on("error", (error: Error): void => resolve({ code: 127, stdout: Buffer.alloc(0), stderr: error.message }));
    child.on("close", (code: number | null): void =>
      resolve({ code: code ?? 1, stdout: Buffer.concat(stdout), stderr }),
    );
  });
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0] || "it gave no reason";
}

function assertNever(value: never): never {
  throw new Error("Unexpected source kind", { cause: value });
}
