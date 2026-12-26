import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { type FileHandle, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { HostRunError, messageOf } from './errors.js';
import type { RunRef } from './follow.js';
import { type AgentReply, type Answered, exitCodeOf, lastWords, openAgent, markedReply, pause, type Refused, resultOf } from './ssh.js';

type ResultFile = {
  readonly path: string;
  readonly size: number;
  readonly isExecutable: boolean;
};

type Manifest = {
  readonly files: readonly ResultFile[];
  readonly sha256: string;
};

const FETCH_TRIES: number = 3;

/** Refuses a name that would land outside the folder the results go in. */
function parseFile(value: unknown): ResultFile {
  if (typeof value !== 'object' || value === null) throw new Error('the host listed a file that is not an object');
  const { path: name, size, executable }: { path?: unknown; size?: unknown; executable?: unknown } = value;
  if (typeof name !== 'string' || typeof size !== 'number') throw new Error('the host listed a file without a name or size');
  if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new Error(`the host listed a file outside the results: ${name}`);
  return { path: name, size, isExecutable: executable === true };
}

function parseManifest(reply: AgentReply): Manifest {
  const { files, sha256 }: AgentReply = reply;
  if (!Array.isArray(files) || typeof sha256 !== 'string') throw new Error('the host sent no list of results');
  return { files: files.map(parseFile), sha256 };
}

/** Reads a child's output as lines first and exact byte counts after, and fails when it ends early. */
class ByteReader {
  private readonly chunks: AsyncIterator<Buffer>;
  private rest: Buffer;

  constructor(source: AsyncIterable<Buffer>) {
    this.chunks = source[Symbol.asyncIterator]();
    this.rest = Buffer.alloc(0);
  }

  async next(limit: number): Promise<Buffer> {
    while (this.rest.length === 0) {
      const step: IteratorResult<Buffer> = await this.chunks.next();
      if (step.done === true) throw new Error('the copy ended early');
      this.rest = step.value;
    }
    const part: Buffer = this.rest.subarray(0, limit);
    this.rest = this.rest.subarray(part.length);
    return part;
  }

  async line(): Promise<string> {
    let parts: Buffer[] = [];
    for (;;) {
      const chunk: Buffer = await this.next(Number.POSITIVE_INFINITY);
      const end: number = chunk.indexOf(10);
      if (end < 0) {
        parts.push(chunk);
        continue;
      }
      this.rest = chunk.subarray(end + 1);
      return Buffer.concat([...parts, chunk.subarray(0, end)]).toString('utf8');
    }
  }
}

async function writeFile(reader: ByteReader, file: ResultFile, target: string, digest: Hash): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const handle: FileHandle = await open(target, 'w', file.isExecutable ? 0o755 : 0o644);
  try {
    for (let left: number = file.size; left > 0; ) {
      const part: Buffer = await reader.next(left);
      digest.update(part);
      await handle.writeFile(part);
      left -= part.length;
    }
  } finally {
    await handle.close();
  }
}

async function fetchOnce(run: RunRef, part: string): Promise<Manifest> {
  await rm(part, { recursive: true, force: true });
  await mkdir(part, { recursive: true });
  const child: ChildProcessWithoutNullStreams = openAgent(run.host, { do: 'results', root: run.host.root, id: run.id });
  child.stdin.end();
  let stderr: string = '';
  child.stderr.setEncoding('utf8').on('data', (text: string): void => {
    stderr += text;
  });
  const exited: Promise<number> = exitCodeOf(child);
  try {
    let reader: ByteReader = new ByteReader(child.stdout);
    let reply: AgentReply | undefined;
    while (reply === undefined) reply = markedReply(await reader.line());
    const result: Answered | Refused = resultOf(reply);
    if (result.kind === 'refused') throw new Error(result.reason);
    const manifest: Manifest = parseManifest(result.reply);
    let digest: Hash = createHash('sha256');
    for (const file of manifest.files) await writeFile(reader, file, path.join(part, file.path), digest);
    if (digest.digest('hex') !== manifest.sha256) throw new Error('the copy does not match its checksum');
    return manifest;
  } catch (error) {
    child.kill();
    throw new Error([messageOf(error), lastWords(stderr)].filter(Boolean).join(': '), { cause: error });
  } finally {
    await exited;
  }
}

/**
 * Copies a run's collected files into a folder. They go to a side folder first and move into place only after every byte
 * has been checked, so a file that is there is whole. Returns their names.
 */
export async function fetchResults(run: RunRef, folder: string, say: (text: string) => void): Promise<readonly string[]> {
  const part: string = path.join(path.dirname(folder), `.host-run-${run.id}`);
  try {
    for (let attempt: number = 1; ; attempt += 1) {
      try {
        const manifest: Manifest = await fetchOnce(run, part);
        for (const file of manifest.files) {
          const target: string = path.join(folder, file.path);
          await mkdir(path.dirname(target), { recursive: true });
          await rename(path.join(part, file.path), target);
        }
        return manifest.files.map((file: ResultFile): string => file.path);
      } catch (error) {
        const reason: string = messageOf(error);
        if (attempt >= FETCH_TRIES) {
          throw new HostRunError('host', `${run.host.name}: could not bring the results of ${run.id} back: ${reason}`);
        }
        say(`bringing the results back failed (${reason}); trying again`);
        await pause(1000 * attempt);
      }
    }
  } finally {
    await rm(part, { recursive: true, force: true });
  }
}
