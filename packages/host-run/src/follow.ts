import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { HostRunError } from './errors.js';
import type { Host } from './hosts.js';
import { type AgentReply, type Answered, exitCodeOf, lastWords, openAgent, markedReply, pause, type Refused, resultOf } from './ssh.js';

/** How a run ended on the host. Every outcome but `finished` means the exit code is host-run's and not the command's. */
export type Outcome =
  | 'finished'
  | 'time-limit'
  | 'idle-limit'
  | 'wait-limit'
  | 'stopped'
  | 'caller-gone'
  | 'setup-failed'
  | 'killed';

const OUTCOMES: readonly Outcome[] = [
  'finished', 'time-limit', 'idle-limit', 'wait-limit', 'stopped', 'caller-gone', 'setup-failed', 'killed',
];

export type Ending = {
  readonly outcome: Outcome;
  readonly code: number;
  readonly logBytes: number;
  /** Patterns that had to match a file and did not. */
  readonly missing: readonly string[];
  readonly hasResults: boolean;
};

export type RunRef = {
  readonly host: Host;
  readonly id: string;
};

export type FollowOptions = {
  readonly onOutput: (chunk: Buffer) => void;
  readonly onNote: (text: string) => void;
  /** How long to keep trying to reconnect after the connection is lost. */
  readonly graceMs: number;
  readonly signal?: AbortSignal;
};

const BEAT_MS: number = 2_000;
const LONGEST_PAUSE_MS: number = 15_000;

function isOutcome(value: unknown): value is Outcome {
  return OUTCOMES.some((outcome: Outcome): boolean => outcome === value);
}

function parseEnding(reply: AgentReply): Ending {
  const { outcome, code, logBytes, missing, results }: AgentReply = reply;
  if (!isOutcome(outcome) || typeof code !== 'number' || typeof logBytes !== 'number' || !Array.isArray(missing)) {
    throw new HostRunError('host', 'the host sent an ending that makes no sense');
  }
  return { outcome, code, logBytes, missing: missing.map(String), hasResults: results === true };
}

/** Where the caller has got to, kept across connections. */
type Progress = {
  logOffset: number;
  noteOffset: number;
  /** When the last connection that worked ended. */
  lostAt: number;
  ending: Ending | undefined;
};

type Refusal = { readonly reason: string };

/** One connection's worth of the log. Returns why the host refused, or what ssh said when the connection ended. */
async function followOnce(run: RunRef, progress: Progress, options: FollowOptions): Promise<Refusal | string> {
  const child: ChildProcessWithoutNullStreams = openAgent(run.host, {
    do: 'follow',
    root: run.host.root,
    id: run.id,
    logOffset: progress.logOffset,
    noteOffset: progress.noteOffset,
  });
  const beats: NodeJS.Timeout = setInterval((): boolean => child.stdin.write('\n'), BEAT_MS);
  const abort: () => void = (): void => {
    child.kill();
  };
  options.signal?.addEventListener('abort', abort, { once: true });

  let refusal: Refusal | undefined;
  let opening: Buffer = Buffer.alloc(0);
  let isStreaming: boolean = false;
  child.stdout.on('data', (chunk: Buffer): void => {
    if (isStreaming) {
      progress.logOffset += chunk.length;
      options.onOutput(chunk);
      return;
    }
    // Whatever a login shell prints comes before the agent's first line; the log starts right after it.
    opening = Buffer.concat([opening, chunk]);
    for (let end: number = opening.indexOf(10); end >= 0 && !isStreaming; end = opening.indexOf(10)) {
      const reply: AgentReply | undefined = markedReply(opening.subarray(0, end).toString('utf8'));
      opening = opening.subarray(end + 1);
      if (reply === undefined) continue;
      isStreaming = true;
      const result: Answered | Refused = resultOf(reply);
      if (result.kind === 'refused') refusal = { reason: result.reason };
      else if (opening.length > 0) {
        progress.logOffset += opening.length;
        options.onOutput(opening);
      }
    }
  });

  let stderr: string = '';
  let words: string = '';
  child.stderr.setEncoding('utf8').on('data', (text: string): void => {
    const lines: readonly string[] = (stderr + text).split('\n');
    stderr = lines.at(-1) ?? '';
    for (const line of lines.slice(0, -1)) {
      const reply: AgentReply | undefined = markedReply(line);
      if (reply === undefined) words += `${line}\n`;
      else if (typeof reply['note'] === 'string' && typeof reply['noteOffset'] === 'number') {
        progress.noteOffset = reply['noteOffset'];
        options.onNote(reply['note']);
      } else progress.ending = parseEnding(reply);
    }
  });

  const code: number = await exitCodeOf(child);
  clearInterval(beats);
  options.signal?.removeEventListener('abort', abort);
  if (isStreaming) progress.lostAt = Date.now();
  return refusal ?? (lastWords(words + stderr) || `ssh ended with exit ${code}`);
}

/**
 * Streams a run until it ends. A dropped connection is picked up where the log stopped, so no byte is lost or shown
 * twice. The run is over only when the host says how it ended and every byte of its log has arrived.
 */
export async function followRun(run: RunRef, options: FollowOptions): Promise<Ending> {
  let progress: Progress = { logOffset: 0, noteOffset: 0, lostAt: Date.now(), ending: undefined };
  for (let attempt: number = 1; ; attempt += 1) {
    const lostBefore: number = progress.lostAt;
    const ended: Refusal | string = await followOnce(run, progress, options);
    options.signal?.throwIfAborted();
    if (typeof ended !== 'string') throw new HostRunError('host', `${run.host.name}: ${ended.reason}`);
    if (progress.ending !== undefined && progress.logOffset >= progress.ending.logBytes) return progress.ending;
    if (Date.now() - progress.lostAt > options.graceMs) {
      throw new HostRunError('host', `${run.host.name}: lost run ${run.id} and could not get back to it: ${ended}`);
    }
    if (progress.lostAt !== lostBefore) attempt = 1;
    options.onNote(`the connection to ${run.host.name} was lost (${ended}); reconnecting`);
    await pause(Math.min(LONGEST_PAUSE_MS, 500 * 2 ** attempt));
  }
}
