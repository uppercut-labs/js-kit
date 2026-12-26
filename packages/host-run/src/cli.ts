#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { formatSeconds, parseSeconds } from './duration.js';
import { HostRunError, messageOf } from './errors.js';
import { type Host, readHosts, selectHosts } from './hosts.js';
import { attachRun, hostRun, type ListedRun, listRuns, type RunRequest, type RunResult, type StartedRun, startRun, stopRun } from './run.js';

const USAGE: string = `host-run [options] -- <command> [<argument>...]    run this working tree's command on another machine
host-run attach <id> --host <name> [--out <folder>]   follow a detached run, or one whose caller was lost
host-run stop <id> --host <name>                      stop a run
host-run list [--host <name>]                         runs waiting, running or not collected yet

  --host <name>           where to run: a name from the host list, or an ssh alias. Repeat it to offer several
  --hosts <file>          the host list (JSON). Default: the file that HOST_RUN_HOSTS names
  --can <what>            only hosts whose list entry says so. Repeat it to need several
  --commit <revision>     run this commit instead of the working tree
  --dir <folder>          run in this folder of the project
  --project <name>        the project's name on the host. Default: the name of its main folder
  --lane <name>           the checkout to use; runs in one lane take turns. Default: main
  --slot <name>[:<size>]  also hold a slot that <size> runs share. Repeat it to hold several
  --env <name>[=<value>]  set a variable; without a value it is taken from here. It is never written to disk there
  --pull <pattern>        bring these files back; none found fails a run that passed. Counts from --dir
  --pull-optional <pattern>   the same, but finding none is fine
  --out <folder>          write run.log, run.json and files/ here
  --time-limit <time>     stop the command after this long. Default: 1h; 0 means never
  --idle-limit <time>     stop it when it prints nothing for this long. Default: never
  --wait <time>           give up when its turn has not come by then. Default: wait
  --grace <time>          how long to reconnect for, and how long a run goes on with nobody following. Default: 5m
  --nice <number>         priority there. Default: 10
  --clean                 delete ignored files, such as build caches, before the run
  --detach                start the run, print its id and leave

A time is 90s, 20m or 1h. The exit code is the command's own, or: 2 wrong usage, 66 a file to pull is missing,
75 its turn did not come, 124 time limit, 125 idle limit, 130 or 143 stopped, 255 the run could not start or was lost.
`;

const OPTIONS = {
  host: { type: 'string', multiple: true },
  hosts: { type: 'string' },
  can: { type: 'string', multiple: true },
  commit: { type: 'string' },
  dir: { type: 'string' },
  project: { type: 'string' },
  lane: { type: 'string' },
  slot: { type: 'string', multiple: true },
  env: { type: 'string', multiple: true },
  pull: { type: 'string', multiple: true },
  'pull-optional': { type: 'string', multiple: true },
  out: { type: 'string' },
  'time-limit': { type: 'string' },
  'idle-limit': { type: 'string' },
  wait: { type: 'string' },
  grace: { type: 'string' },
  nice: { type: 'string' },
  clean: { type: 'boolean' },
  detach: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

type Invocation = {
  readonly words: readonly string[];
  readonly command: readonly string[];
  readonly values: Values;
};

function parseInvocation(argv: readonly string[]): Invocation {
  const split: number = argv.indexOf('--');
  const own: readonly string[] = split < 0 ? argv : argv.slice(0, split);
  try {
    const { values, positionals }: { values: Values; positionals: string[] } = parseArgs({
      args: [...own],
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
    return { words: positionals, command: split < 0 ? [] : argv.slice(split + 1), values };
  } catch (error) {
    throw new HostRunError('usage', messageOf(error));
  }
}

function note(text: string): void {
  process.stderr.write(`host-run: ${text}\n`);
}

function parseSlots(texts: readonly string[]): Readonly<Record<string, number | undefined>> {
  let slots: Record<string, number | undefined> = {};
  for (const text of texts) {
    const parts: RegExpExecArray | null = /^([^:]+)(?::([1-9][0-9]*))?$/.exec(text);
    const name: string | undefined = parts?.[1];
    if (name === undefined) throw new HostRunError('usage', `--slot takes a name, or a name and a size such as build:3, not: ${text}`);
    const size: string | undefined = parts?.[2];
    slots[name] = size === undefined ? undefined : Number(size);
  }
  return slots;
}

function parseEnvironment(texts: readonly string[]): Readonly<Record<string, string>> {
  let environment: Record<string, string> = {};
  for (const text of texts) {
    const split: number = text.indexOf('=');
    const name: string = split < 0 ? text : text.slice(0, split);
    const value: string | undefined = split < 0 ? process.env[name] : text.slice(split + 1);
    if (value === undefined) throw new HostRunError('usage', `--env ${name}: it is not set here`);
    environment[name] = value;
  }
  return environment;
}

function parseNice(text: string): number {
  const level: number = Number(text);
  if (!Number.isInteger(level) || level < 0 || level > 20) throw new HostRunError('usage', `--nice takes a whole number from 0 to 20, not: ${text}`);
  return level;
}

async function hostsFor(values: Values): Promise<readonly Host[]> {
  const file: string | undefined = values.hosts ?? process.env['HOST_RUN_HOSTS'];
  const listed: readonly Host[] = file === undefined || file === '' ? [] : await readHosts(file);
  return selectHosts(listed, values.host ?? [], values.can ?? []);
}

function requestFrom(hosts: readonly Host[], command: readonly string[], values: Values): RunRequest {
  const limit: string | undefined = values['time-limit'];
  const idle: string | undefined = values['idle-limit'];
  return {
    hosts,
    command,
    slots: parseSlots(values.slot ?? []),
    env: parseEnvironment(values.env ?? []),
    pull: values.pull ?? [],
    pullOptional: values['pull-optional'] ?? [],
    clean: values.clean ?? false,
    onOutput: (chunk: Buffer): void => {
      process.stdout.write(chunk);
    },
    onNote: note,
    ...(values.commit === undefined ? {} : { commit: values.commit }),
    ...(values.dir === undefined ? {} : { directory: values.dir }),
    ...(values.project === undefined ? {} : { project: values.project }),
    ...(values.lane === undefined ? {} : { lane: values.lane }),
    ...(values.out === undefined ? {} : { out: values.out }),
    ...(limit === undefined ? {} : { timeLimitSeconds: parseSeconds(limit, '--time-limit') }),
    ...(idle === undefined ? {} : { idleLimitSeconds: parseSeconds(idle, '--idle-limit') }),
    ...(values.wait === undefined ? {} : { waitLimitSeconds: parseSeconds(values.wait, '--wait') }),
    ...(values.grace === undefined ? {} : { graceSeconds: parseSeconds(values.grace, '--grace') }),
    ...(values.nice === undefined ? {} : { nice: parseNice(values.nice) }),
  };
}

function reportEnd(result: RunResult, startedAt: number): number {
  const missing: string = result.missing.length > 0 ? `; nothing matched ${result.missing.join(', ')}` : '';
  note(`${result.outcome}, exit ${result.code} after ${formatSeconds((Date.now() - startedAt) / 1000)} on ${result.host}${missing}`);
  return result.code;
}

const SIGNAL_CODES: Readonly<Record<string, number>> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

/** Ctrl-C ends the work with the signal's usual exit code; a second one leaves at once. */
async function untilSignal(work: (signal: AbortSignal) => Promise<number>, stopping: string): Promise<number> {
  const controller: AbortController = new AbortController();
  let code: number | undefined;
  for (const [name, value] of Object.entries(SIGNAL_CODES)) {
    process.on(name, (): void => {
      if (code !== undefined) process.exit(value);
      code = value;
      note(stopping);
      controller.abort(new Error(`stopped by ${name}`));
    });
  }
  try {
    return await work(controller.signal);
  } catch (error) {
    if (code === undefined || error instanceof HostRunError) throw error;
    return code;
  }
}

function oneHost(hosts: readonly Host[], asked: readonly string[] | undefined): Host {
  const [host]: readonly Host[] = hosts;
  if (host === undefined || asked?.length !== 1) throw new HostRunError('usage', 'name the one host the run is on with --host');
  return host;
}

async function printRuns(hosts: readonly Host[]): Promise<number> {
  for (const host of hosts) {
    const runs: readonly ListedRun[] = await listRuns(host);
    if (runs.length === 0) process.stdout.write(`${host.name}: no runs\n`);
    for (const run of runs) {
      const state: string = run.phase === 'finished' ? `${run.outcome}, exit ${run.code}` : `${run.phase} for ${formatSeconds(run.seconds)}`;
      process.stdout.write(`${run.host}  ${run.id}  ${run.project}/${run.lane}  ${state}  ${run.command}\n`);
    }
  }
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const { words, command, values }: Invocation = parseInvocation(argv);
  if (values.help === true) {
    process.stdout.write(USAGE);
    return 0;
  }
  const startedAt: number = Date.now();
  const [action, id]: readonly string[] = words;
  if (action === undefined) {
    if (command.length === 0) throw new HostRunError('usage', 'put the command after --; see host-run --help');
    const request: RunRequest = requestFrom(await hostsFor(values), command, values);
    if (values.detach === true) {
      const run: StartedRun = await startRun(request);
      process.stdout.write(`${run.id}\n`);
      note(`it goes on by itself; follow it with: host-run attach ${run.id} --host ${run.host.name}`);
      return 0;
    }
    return untilSignal(async (signal: AbortSignal): Promise<number> => reportEnd(await hostRun(request, signal), startedAt), 'stopping the run there');
  }
  const hosts: readonly Host[] = await hostsFor(values);
  if (action === 'list' && words.length === 1) return printRuns(hosts);
  if (id === undefined || words.length !== 2) throw new HostRunError('usage', `unknown: ${words.join(' ')}; see host-run --help`);
  const host: Host = oneHost(hosts, values.host);
  if (action === 'stop') {
    await stopRun({ host, id });
    note(`run ${id} has ended`);
    return 0;
  }
  if (action !== 'attach') throw new HostRunError('usage', `unknown: ${action}; see host-run --help`);
  const { onOutput, onNote, out, graceSeconds }: RunRequest = requestFrom([host], [], values);
  return untilSignal(
    async (signal: AbortSignal): Promise<number> =>
      reportEnd(
        await attachRun(
          {
            run: { host, id },
            ...(onOutput === undefined ? {} : { onOutput }),
            ...(onNote === undefined ? {} : { onNote }),
            ...(out === undefined ? {} : { out }),
            ...(graceSeconds === undefined ? {} : { graceSeconds }),
          },
          signal,
        ),
        startedAt,
      ),
    'leaving the run; it goes on there',
  );
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  note(messageOf(error));
  process.exitCode = error instanceof HostRunError && error.kind === 'usage' ? 2 : 255;
}
