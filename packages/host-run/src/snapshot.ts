import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HostRunError } from './errors.js';
import { exitCodeOf } from './ssh.js';

export type Snapshot = {
  /** The top folder of the working tree. */
  readonly repo: string;
  /** The commit to run: HEAD itself when nothing is changed, else a commit of the files as they are now. */
  readonly commit: string;
  /** HEAD, or an empty text in a repository without commits. */
  readonly base: string;
  readonly hasChanges: boolean;
  /** Submodules, by path. Their files are not part of the commit, so they do not travel. */
  readonly submodules: readonly string[];
  /** Files that Git LFS stores elsewhere, by path. They travel as pointers. */
  readonly lfsFiles: readonly string[];
};

export type CommandResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type GitOptions = {
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
};

/** Runs git and returns what it said, whatever the exit code. */
export async function runGit(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<CommandResult> {
  const child: ChildProcessWithoutNullStreams = spawn('git', [...args], {
    cwd,
    env: { ...process.env, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout: Buffer[] = [];
  let stderr: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer): number => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer): number => stderr.push(chunk));
  child.stdin.on('error', (): undefined => undefined);
  child.stdin.end(options.input ?? '');
  const code: number = await exitCodeOf(child);
  return { code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
}

async function git(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<string> {
  const result: CommandResult = await runGit(cwd, args, options);
  if (result.code !== 0) throw new HostRunError('usage', `git ${args[0]} failed: ${result.stderr.trim().slice(-400)}`);
  return result.stdout.trim();
}

/** The commit's own author is nobody: a machine without `user.name` can still take a snapshot. */
const SNAPSHOT_AUTHOR: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: 'host-run',
  GIT_AUTHOR_EMAIL: 'host-run@localhost',
  GIT_COMMITTER_NAME: 'host-run',
  GIT_COMMITTER_EMAIL: 'host-run@localhost',
};

function zeroSeparated(text: string): readonly string[] {
  return text.split('\0').filter((item: string): boolean => item !== '');
}

async function listOddFiles(repo: string, commit: string, env: Readonly<Record<string, string>>): Promise<Pick<Snapshot, 'submodules' | 'lfsFiles'>> {
  const entries: readonly string[] = zeroSeparated(await git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit]));
  const submodules: readonly string[] = entries
    .filter((entry: string): boolean => entry.startsWith('160000 '))
    .map((entry: string): string => entry.slice(entry.indexOf('\t') + 1));
  const lfsFiles: readonly string[] = zeroSeparated(await git(repo, ['ls-files', '-z', '--', ':(top,attr:filter=lfs)'], { env }));
  return { submodules, lfsFiles };
}

/**
 * Makes a commit of the working tree as it is now: changed, new and deleted files, but nothing the project ignores. It
 * works on a copy of the index, and no branch or ref points at the commit, so the repository looks untouched.
 */
export async function takeSnapshot(folder: string): Promise<Snapshot> {
  const repo: string = await git(folder, ['rev-parse', '--show-toplevel']);
  const head: CommandResult = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const base: string = head.code === 0 ? head.stdout.trim() : '';
  const work: string = await mkdtemp(path.join(tmpdir(), 'host-run-'));
  try {
    const env: Readonly<Record<string, string>> = { ...SNAPSHOT_AUTHOR, GIT_INDEX_FILE: path.join(work, 'index') };
    const index: string = path.resolve(repo, await git(repo, ['rev-parse', '--git-path', 'index']));
    // Starting from the real index keeps its file times, so git only reads the files that changed.
    await copyFile(index, path.join(work, 'index')).catch((error: NodeJS.ErrnoException): void => {
      if (error.code !== 'ENOENT') throw error;
    });
    await git(repo, ['add', '--all', '--', '.'], { env });
    const tree: string = await git(repo, ['write-tree'], { env });
    const isSame: boolean = base !== '' && (await git(repo, ['rev-parse', `${base}^{tree}`])) === tree;
    const parents: readonly string[] = base === '' ? [] : ['-p', base];
    const commit: string = isSame ? base : await git(repo, ['commit-tree', tree, ...parents, '-m', 'Working tree'], { env });
    return { repo, commit, base, hasChanges: !isSame, ...(await listOddFiles(repo, commit, env)) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** A commit that already exists, instead of the working tree. */
export async function findCommit(folder: string, revision: string): Promise<Snapshot> {
  const repo: string = await git(folder, ['rev-parse', '--show-toplevel']);
  const commit: string = await git(repo, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`]);
  return { repo, commit, base: commit, hasChanges: false, ...(await listOddFiles(repo, commit, {})) };
}

/** What the project is called on the host: its main folder's name, the same for every worktree of one clone. */
export async function projectName(repo: string): Promise<string> {
  const common: string = path.resolve(repo, await git(repo, ['rev-parse', '--git-common-dir']));
  const folder: string = path.basename(common) === '.git' ? path.dirname(common) : common;
  const name: string = path.basename(folder).replace(/\.git$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  if (name === '') throw new HostRunError('usage', `give the project a name with --project; ${folder} has none that can be used`);
  return name;
}
