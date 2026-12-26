import { randomBytes } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HostRunError } from './errors.js';
import { type Ending, followRun, type Outcome, type RunRef } from './follow.js';
import type { Host } from './hosts.js';
import { fetchResults } from './results.js';
import { sendCommit } from './send.js';
import { findCommit, projectName, type Snapshot, takeSnapshot } from './snapshot.js';
import { type AgentReply, ask, askOrThrow, type AskResult } from './ssh.js';

/** Where a run's output goes. Notes are host-run's own lines, kept apart so the command's output stays clean. */
export type Listener = {
  readonly onOutput: (chunk: Buffer) => void;
  readonly onNote: (text: string) => void;
};

export type RunRequest = {
  /** Hosts the run may go to; the least busy one that can take it gets it. */
  readonly hosts: readonly Host[];
  readonly command: readonly string[];
  /** Any folder of the project. The current one by default. */
  readonly repo?: string;
  /** A revision to run instead of the working tree. */
  readonly commit?: string;
  readonly project?: string;
  /** Runs in one lane take turns on one checkout. Another lane has a checkout of its own. */
  readonly lane?: string;
  /** The folder of the project to run in, and that `pull` counts from. */
  readonly directory?: string;
  /** Slots to hold, with how many runs may hold each at once. Leave the size out to use the host's own. */
  readonly slots?: Readonly<Record<string, number | undefined>>;
  readonly env?: Readonly<Record<string, string>>;
  /** Files to bring back into `out`. A pattern that matches nothing fails a run whose command passed. */
  readonly pull?: readonly string[];
  /** The same, but nothing to match is fine. */
  readonly pullOptional?: readonly string[];
  /** A folder here for the log, a summary and the pulled files. */
  readonly out?: string;
  readonly timeLimitSeconds?: number;
  readonly idleLimitSeconds?: number;
  readonly waitLimitSeconds?: number;
  readonly graceSeconds?: number;
  readonly nice?: number;
  /** Also delete files the project ignores, such as build caches, before the run. */
  readonly clean?: boolean;
} & Partial<Listener>;

export type FollowRequest = {
  readonly run: RunRef;
  readonly out?: string;
  readonly graceSeconds?: number;
} & Partial<Listener>;

export type RunResult = {
  /** The command's own exit code when `outcome` is `finished` and nothing is missing. */
  readonly code: number;
  readonly outcome: Outcome | 'missing-results';
  readonly host: string;
  readonly id: string;
  readonly pulled: readonly string[];
  readonly missing: readonly string[];
};

export type StartedRun = RunRef & {
  readonly commit: string;
};

export const DEFAULT_TIME_LIMIT_SECONDS: number = 3600;
export const DEFAULT_GRACE_SECONDS: number = 300;
/** The caller shows it is there every two seconds, so a shorter grace could end a run that is being followed. */
export const LEAST_GRACE_SECONDS: number = 10;
/** What a run ends with when its command passed but a file it had to make is not there (EX_NOINPUT). */
export const MISSING_RESULTS_CODE: number = 66;

const ENVIRONMENT_NAME: RegExp = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLAIN_NAME: RegExp = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function requirePlainName(value: string, what: string): string {
  if (!PLAIN_NAME.test(value)) throw new HostRunError('usage', `${what} may hold letters, digits, dot, dash and underscore, not: ${value}`);
  return value;
}

function newRunId(now: Date): string {
  const stamp: string = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

function slotsOn(host: Host, slots: Readonly<Record<string, number | undefined>>): Readonly<Record<string, number>> {
  const sized: readonly (readonly [string, number])[] = Object.entries(slots).map(
    ([name, size]: [string, number | undefined]): readonly [string, number] => [requirePlainName(name, 'a slot'), size ?? host.slots[name] ?? 1],
  );
  return Object.fromEntries(sized);
}

type Place = {
  readonly host: Host;
  readonly score: number;
};

type Unfit = {
  readonly host: Host;
  readonly reason: string;
};

/** Load per core, plus one for each run that would go first. */
function scoreOf(reply: AgentReply): number {
  const { load, cores, waiting }: AgentReply = reply;
  if (typeof load !== 'number' || typeof cores !== 'number' || typeof waiting !== 'number') return Number.POSITIVE_INFINITY;
  return load / cores + waiting;
}

const PROBE_TIMEOUT_MS: number = 25_000;

/** Asks every host at once and takes the least busy one that can run this now. Throws with each one's reason. */
export async function chooseHost(
  hosts: readonly Host[],
  project: string,
  lane: string,
  slots: Readonly<Record<string, number | undefined>>,
): Promise<Host> {
  const looked: readonly (Place | Unfit)[] = await Promise.all(
    hosts.map(async (host: Host): Promise<Place | Unfit> => {
      const { root, mount, minFreeGb }: Host = host;
      const result: AskResult = await ask(host, { do: 'probe', root, mount, minFreeGb, project, lane, slots: slotsOn(host, slots) }, PROBE_TIMEOUT_MS);
      return result.kind === 'answered' ? { host, score: scoreOf(result.reply) } : { host, reason: result.reason };
    }),
  );
  let best: Place | undefined;
  for (const place of looked) {
    if ('score' in place && (best === undefined || place.score < best.score)) best = place;
  }
  if (best !== undefined) return best.host;
  const reasons: readonly string[] = looked.map((place: Place | Unfit): string => `${place.host.name}: ${'reason' in place ? place.reason : ''}`);
  throw new HostRunError('host', `no host can take this run (${reasons.join('; ')})`);
}

function describeLeftOut(snapshot: Snapshot): readonly string[] {
  const first: (paths: readonly string[]) => string = (paths: readonly string[]): string =>
    `${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` and ${paths.length - 3} more` : ''}`;
  return [
    ...(snapshot.submodules.length > 0 ? [`submodules are not sent and will be empty there: ${first(snapshot.submodules)}`] : []),
    ...(snapshot.lfsFiles.length > 0 ? [`Git LFS files are sent as pointers, not as their content: ${first(snapshot.lfsFiles)}`] : []),
  ];
}

function ignore(): void {
  // The caller did not ask to hear this.
}

async function start(request: RunRequest, isDetached: boolean): Promise<StartedRun> {
  const say: (text: string) => void = request.onNote ?? ignore;
  if (request.command.length === 0) throw new HostRunError('usage', 'there is no command to run');
  const wrongName: string | undefined = Object.keys(request.env ?? {}).find((name: string): boolean => !ENVIRONMENT_NAME.test(name));
  if (wrongName !== undefined) throw new HostRunError('usage', `not a variable name: ${wrongName}`);
  if ((request.graceSeconds ?? DEFAULT_GRACE_SECONDS) < LEAST_GRACE_SECONDS) {
    throw new HostRunError('usage', `the grace must be at least ${LEAST_GRACE_SECONDS} seconds`);
  }
  const wantsFiles: boolean = (request.pull ?? []).length + (request.pullOptional ?? []).length > 0;
  if (wantsFiles && request.out === undefined && !isDetached) throw new HostRunError('usage', 'say where the pulled files go with an output folder');

  const folder: string = request.repo ?? process.cwd();
  const snapshot: Snapshot = request.commit === undefined ? await takeSnapshot(folder) : await findCommit(folder, request.commit);
  const project: string = requirePlainName(request.project ?? (await projectName(snapshot.repo)), 'the project name');
  const lane: string = requirePlainName(request.lane ?? 'main', 'the lane');
  const host: Host = await chooseHost(request.hosts, project, lane, request.slots ?? {});
  const id: string = newRunId(new Date());
  const what: string = snapshot.hasChanges ? `the working tree (${snapshot.commit.slice(0, 12)})` : `commit ${snapshot.commit.slice(0, 12)}`;
  say(`run ${id} on ${host.name}: ${what}`);
  for (const text of describeLeftOut(snapshot)) say(text);

  const { repository }: AgentReply = await askOrThrow(host, { do: 'prepare', root: host.root, project });
  if (typeof repository !== 'string') throw new HostRunError('host', `${host.name} did not say where its repository is`);
  await sendCommit(host, repository, snapshot, id, say);
  await askOrThrow(host, {
    do: 'start',
    root: host.root,
    id,
    project,
    lane,
    commit: snapshot.commit,
    base: snapshot.base,
    directory: request.directory ?? '.',
    command: request.command,
    slots: slotsOn(host, request.slots ?? {}),
    path: host.path,
    environment: host.env,
    secrets: request.env ?? {},
    pull: request.pull ?? [],
    pullOptional: request.pullOptional ?? [],
    timeLimit: request.timeLimitSeconds ?? DEFAULT_TIME_LIMIT_SECONDS,
    idleLimit: request.idleLimitSeconds ?? 0,
    waitLimit: request.waitLimitSeconds ?? -1,
    grace: request.graceSeconds ?? DEFAULT_GRACE_SECONDS,
    nice: request.nice ?? 10,
    clean: request.clean ?? false,
    detached: isDetached,
  });
  return { host, id, commit: snapshot.commit };
}

function resultFor(run: RunRef, ending: Ending, pulled: readonly string[]): RunResult {
  const isMissing: boolean = ending.outcome === 'finished' && ending.code === 0 && ending.missing.length > 0;
  return {
    code: isMissing ? MISSING_RESULTS_CODE : ending.code,
    outcome: isMissing ? 'missing-results' : ending.outcome,
    host: run.host.name,
    id: run.id,
    pulled,
    missing: ending.missing,
  };
}

function closed(stream: WriteStream): Promise<void> {
  return new Promise<void>((resolve: () => void, reject: (error: Error) => void): void => {
    stream.once('error', reject);
    stream.end((): void => resolve());
  });
}

/**
 * Follows a run to its end, brings its files back and removes it from the host. Aborting `signal` stops following and
 * rejects; the run itself goes on until `stopRun` ends it or its grace runs out.
 */
export async function attachRun(request: FollowRequest, signal?: AbortSignal): Promise<RunResult> {
  const { run, out }: FollowRequest = request;
  const say: (text: string) => void = request.onNote ?? ignore;
  if (out !== undefined) await mkdir(out, { recursive: true });
  const log: WriteStream | undefined = out === undefined ? undefined : createWriteStream(path.join(out, 'run.log'));
  let ending: Ending;
  try {
    ending = await followRun(run, {
      onOutput: (chunk: Buffer): void => {
        log?.write(chunk);
        request.onOutput?.(chunk);
      },
      onNote: say,
      graceMs: (request.graceSeconds ?? DEFAULT_GRACE_SECONDS) * 1000,
      ...(signal === undefined ? {} : { signal }),
    });
  } finally {
    if (log !== undefined) await closed(log);
  }
  if (ending.hasResults && out === undefined) {
    throw new HostRunError('usage', `run ${run.id} has files to bring back; say where they go with an output folder`);
  }
  const pulled: readonly string[] = ending.hasResults && out !== undefined ? await fetchResults(run, path.join(out, 'files'), say) : [];
  const result: RunResult = resultFor(run, ending, pulled);
  if (out !== undefined) await writeFile(path.join(out, 'run.json'), `${JSON.stringify(result, null, 2)}\n`);
  await forgetRun(run);
  return result;
}

/** Removes a finished run from the host. When that fails, the host clears it out itself after a week. */
async function forgetRun(run: RunRef): Promise<void> {
  await ask(run.host, { do: 'forget', root: run.host.root, id: run.id });
}

/** Runs a command on a host and follows it to the end. An aborted `signal` stops the run on the host too. */
export async function hostRun(request: RunRequest, signal?: AbortSignal): Promise<RunResult> {
  const run: StartedRun = await start(request, false);
  try {
    signal?.throwIfAborted();
    return await attachRun({ ...request, run }, signal);
  } catch (error) {
    if (signal?.aborted === true) {
      await stopRun(run);
      await forgetRun(run);
    }
    throw error;
  }
}

/** Starts a run that goes on by itself. Pick it up with `attachRun`. */
export function startRun(request: RunRequest): Promise<StartedRun> {
  return start(request, true);
}

export async function stopRun(run: RunRef): Promise<void> {
  await askOrThrow(run.host, { do: 'stop', root: run.host.root, id: run.id });
}

export type ListedRun = {
  readonly host: string;
  readonly id: string;
  readonly phase: string;
  readonly outcome: string;
  readonly code: number;
  readonly project: string;
  readonly lane: string;
  readonly command: string;
  readonly seconds: number;
};

function parseListedRun(host: Host, value: unknown): ListedRun {
  if (typeof value !== 'object' || value === null) throw new HostRunError('host', `${host.name} listed a run that is not an object`);
  const fields: AgentReply = { ...value };
  const { code, seconds, command }: AgentReply = fields;
  return {
    host: host.name,
    id: String(fields['id']),
    phase: String(fields['phase']),
    outcome: String(fields['outcome']),
    code: typeof code === 'number' ? code : 0,
    project: String(fields['project']),
    lane: String(fields['lane']),
    command: Array.isArray(command) ? command.map(String).join(' ') : '',
    seconds: typeof seconds === 'number' ? seconds : 0,
  };
}

/** Every run a host still knows: waiting, running, and finished ones that nobody has collected. */
export async function listRuns(host: Host): Promise<readonly ListedRun[]> {
  const { runs }: AgentReply = await askOrThrow(host, { do: 'list', root: host.root });
  if (!Array.isArray(runs)) throw new HostRunError('host', `${host.name} did not list its runs`);
  return runs.map((value: unknown): ListedRun => parseListedRun(host, value));
}
