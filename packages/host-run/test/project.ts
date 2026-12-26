import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Host } from '../src/hosts.js';
import type { RunRequest } from '../src/run.js';

export function git(repo: string, ...args: readonly string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd: repo, encoding: 'utf8' }).trim();
}

export function write(repo: string, name: string, content: string | Buffer): void {
  const file: string = path.join(repo, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A small project with one commit, in a folder whose name has a space. */
export function makeProject(folder: string): string {
  const repo: string = path.join(mkdtempSync(path.join(folder, 'work-')), 'my project');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, '.gitignore', 'cache/\nout/\nsecret.txt\n');
  write(repo, 'kept.txt', 'first\n');
  write(repo, 'removed.txt', 'old\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'first');
  return repo;
}

/** What a run printed, with the request that collects it. */
export type Heard = {
  readonly request: Omit<RunRequest, 'command'>;
  output(): string;
  notes(): readonly string[];
};

export function listen(repo: string, hosts: readonly Host[]): Heard {
  let chunks: Buffer[] = [];
  let notes: string[] = [];
  return {
    request: {
      hosts,
      repo,
      onOutput: (chunk: Buffer): void => {
        chunks.push(Buffer.from(chunk));
      },
      onNote: (text: string): void => {
        notes.push(text);
      },
    },
    output: (): string => Buffer.concat(chunks).toString('utf8'),
    notes: (): readonly string[] => [...notes],
  };
}

export async function waitFor(what: string, isDone: () => boolean, timeoutMs: number = 60_000): Promise<void> {
  const deadline: number = Date.now() + timeoutMs;
  while (!isDone()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise<void>((resolve: () => void): void => {
      setTimeout(resolve, 50);
    });
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // Nobody reaps orphans in a container, so one that ended may stay behind as a zombie.
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return true;
  }
}

export function runFolders(root: string): readonly string[] {
  try {
    return readdirSync(path.join(root, 'runs')).map((name: string): string => path.join(root, 'runs', name));
  } catch {
    return [];
  }
}
