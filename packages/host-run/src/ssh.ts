import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { HostRunError } from './errors.js';
import type { Host } from './hosts.js';

/** ssh ends with this when the connection failed or was lost, whatever the remote command did. */
export const SSH_FAILED: number = 255;

const MARKER: string = '@host-run ';

/**
 * Reads the agent from the first line of standard input and answers the request on the second. The text is the same for
 * every call and holds no single quote or `$`, so it reaches the remote login shell unchanged from any ssh.
 */
const BOOTSTRAP: string = [
  'import base64,sys',
  'a=base64.b64decode(sys.stdin.buffer.readline())',
  "n={'__name__':'__main__'}",
  "exec(compile(a,'host_agent.py','exec'),n)",
  "sys.exit(n['answer'](a))",
].join(';');
const REMOTE_COMMAND: string = `exec python3 -u -c "${BOOTSTRAP}"`;

/** The caller's own options come first, because ssh keeps the first value it reads for each. */
const SSH_DEFAULTS: readonly string[] = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=10',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=4',
];

export function sshOptions(host: Host): readonly string[] {
  return [...host.ssh.slice(0, -1), ...SSH_DEFAULTS];
}

export function sshDestination(host: Host): string {
  return host.ssh.at(-1) ?? host.name;
}

let agentLine: string | undefined;

function agentSource(): string {
  agentLine ??= `${readFileSync(new URL('../host/host_agent.py', import.meta.url)).toString('base64')}\n`;
  return agentLine;
}

/** What the agent is asked. `do` names the step; the rest are that step's own fields. */
export type AgentRequest = Readonly<Record<string, unknown>> & { readonly do: string };

export type AgentReply = Readonly<Record<string, unknown>>;

/** Starts one ssh to the agent and hands it the request. Standard input stays open for the caller. */
export function openAgent(host: Host, request: AgentRequest): ChildProcessWithoutNullStreams {
  const child: ChildProcessWithoutNullStreams = spawn('ssh', [...sshOptions(host), sshDestination(host), REMOTE_COMMAND], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // A connection that is already gone reports itself through the exit code.
  child.stdin.on('error', (): undefined => undefined);
  child.stdin.write(agentSource());
  child.stdin.write(`${JSON.stringify(request)}\n`);
  return child;
}

/** The JSON of a marked line, or undefined for any other line, such as what a login shell prints. */
export function markedReply(line: string): AgentReply | undefined {
  if (!line.startsWith(MARKER)) return undefined;
  const decoded: unknown = JSON.parse(line.slice(MARKER.length));
  if (typeof decoded !== 'object' || decoded === null) throw new HostRunError('host', 'the host sent an answer that is not an object');
  return { ...decoded };
}

/** The exit code of a child, with ssh's failure code when it could not start or was killed. */
export function exitCodeOf(child: ChildProcess): Promise<number> {
  return new Promise<number>((resolve: (code: number) => void): void => {
    child.once('error', (): void => resolve(SSH_FAILED));
    child.once('close', (code: number | null): void => resolve(code ?? SSH_FAILED));
  });
}

/** One question to a host: `lost` means that ssh failed, so asking again may work. */
export type Answered = { readonly kind: 'answered'; readonly reply: AgentReply };
export type Refused = { readonly kind: 'refused'; readonly reason: string };
export type Lost = { readonly kind: 'lost'; readonly reason: string };
export type AskResult = Answered | Refused | Lost;

const REASON_CHARS: number = 400;

export function lastWords(text: string): string {
  return text.trim().split(/\s*\n\s*/).slice(-3).join(' | ').slice(-REASON_CHARS);
}

/** Turns a marked first line into a result: the agent answers `ok: false` with a reason when it refuses. */
export function resultOf(reply: AgentReply): Answered | Refused {
  if (reply['ok'] === true) return { kind: 'answered', reply };
  return { kind: 'refused', reason: typeof reply['error'] === 'string' ? reply['error'] : 'the host gave no reason' };
}

export async function ask(host: Host, request: AgentRequest, timeoutMs: number = 60_000): Promise<AskResult> {
  let child: ChildProcessWithoutNullStreams = openAgent(host, request);
  child.stdin.end();
  let stdout: string = '';
  let stderr: string = '';
  child.stdout.setEncoding('utf8').on('data', (text: string): void => {
    stdout += text;
  });
  child.stderr.setEncoding('utf8').on('data', (text: string): void => {
    stderr += text;
  });
  const timer: NodeJS.Timeout = setTimeout((): boolean => child.kill(), timeoutMs);
  const code: number = await exitCodeOf(child);
  clearTimeout(timer);
  for (const line of stdout.split('\n')) {
    const reply: AgentReply | undefined = markedReply(line);
    if (reply !== undefined) return resultOf(reply);
  }
  const words: string = lastWords(stderr) || `no answer (exit ${code})`;
  return code === SSH_FAILED ? { kind: 'lost', reason: words } : { kind: 'refused', reason: words };
}

const ASK_TRIES: number = 3;

export function pause(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void): void => {
    setTimeout(resolve, ms);
  });
}

/** Asks until the host answers, a few times at most. Every request it is used for may safely arrive twice. */
export async function askOrThrow(host: Host, request: AgentRequest): Promise<AgentReply> {
  for (let attempt: number = 1; ; attempt += 1) {
    const result: AskResult = await ask(host, request);
    if (result.kind === 'answered') return result.reply;
    if (result.kind === 'refused' || attempt >= ASK_TRIES) throw new HostRunError('host', `${host.name}: ${result.reason}`);
    await pause(1000 * attempt);
  }
}
