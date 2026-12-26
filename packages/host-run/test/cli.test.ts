import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isAlive, makeProject, waitFor, write } from './project.js';
import { TestHost } from './sshd.js';

const CLI: string = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

let host: TestHost;
let repo: string;
let hostList: string;

beforeAll(async (): Promise<void> => {
  host = await TestHost.start();
  repo = makeProject(host.folder);
  hostList = path.join(host.folder, 'hosts.json');
  writeFileSync(hostList, JSON.stringify({ hosts: [host.entry({ can: ['android'] })] }));
});

afterAll((): void => host.stop());

type Ended = {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

/** A real host-run process, so its exit code and signals are the real ones. */
class Command {
  readonly child: ChildProcessWithoutNullStreams;
  readonly ended: Promise<Ended>;
  private stdout: string;
  private stderr: string;

  constructor(args: readonly string[]) {
    this.stdout = '';
    this.stderr = '';
    this.child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: { ...process.env, HOST_RUN_HOSTS: hostList, TOKEN: 'from here' } });
    this.child.stdout.setEncoding('utf8').on('data', (text: string): void => {
      this.stdout += text;
    });
    this.child.stderr.setEncoding('utf8').on('data', (text: string): void => {
      this.stderr += text;
    });
    this.ended = new Promise<Ended>((resolve: (ended: Ended) => void): void => {
      this.child.once('close', (code: number | null): void => resolve({ code, stdout: this.stdout, stderr: this.stderr }));
    });
  }

  output(): string {
    return this.stdout;
  }
}

function run(...args: readonly string[]): Promise<Ended> {
  return new Command(args).ended;
}

describe('host-run', (): void => {
  it('prints the command\'s output alone on standard output and ends with its exit code', async (): Promise<void> => {
    write(repo, 'kept.txt', 'not committed\n');
    const ended: Ended = await run('--can', 'android', '--env', 'TOKEN', '--env', 'MODE=a=b', '--', 'bash', '-c', 'cat kept.txt; echo "$TOKEN $MODE" >&2; exit 9');
    expect(ended).toMatchObject({ code: 9, stdout: 'not committed\nfrom here a=b\n' });
    expect(ended.stderr).toMatch(/host-run: run \S+ on mac: the working tree \(\w{12}\)\n[\s\S]*host-run: finished, exit 9 after \S+ on mac\n$/);
  });

  it.each([
    [[], /put the command after --/],
    [['make'], /unknown: make/],
    [['--wat', '--', 'true'], /--wat/],
    [['--time-limit', '5', '--', 'true'], /--time-limit takes a time/],
    [['--slot', 'build:0', '--', 'true'], /--slot takes a name/],
    [['--env', 'NOT_SET_HERE', '--', 'true'], /it is not set here/],
    [['--can', 'fly', '--', 'true'], /none of mac can do fly/],
    [['--pull', 'x', '--', 'true'], /output folder/],
    [['--grace', '1s', '--', 'true'], /at least 10 seconds/],
    [['--hosts', '/no/such/file', '--', 'true'], /\/no\/such\/file/],
    [['stop', 'x'], /--host/],
  ])('refuses %j before it touches a host', async (args: readonly string[], reason: RegExp): Promise<void> => {
    const ended: Ended = await run(...args);
    expect(ended).toMatchObject({ code: 2, stdout: '' });
    expect(ended.stderr).toMatch(reason);
  });

  it('shows its help', async (): Promise<void> => {
    expect(await run('--help')).toMatchObject({ code: 0, stderr: '' });
  });

  it('ends with 255 when no host answers', async (): Promise<void> => {
    host.setDown(true);
    const ended: Ended = await run('--', 'true');
    host.setDown(false);
    expect(ended.code).toBe(255);
    expect(ended.stderr).toContain('no host can take this run (mac:');
  });

  it('stops the run on Ctrl-C', async (): Promise<void> => {
    const command: Command = new Command(['--', 'bash', '-c', 'echo $$; sleep 300']);
    await waitFor('the run', (): boolean => command.output() !== '');
    command.child.kill('SIGINT');
    expect(await command.ended).toMatchObject({ code: 130 });
    expect(isAlive(Number(command.output()))).toBe(false);
  });

  it('that is killed itself does not leave its run going for longer than the grace', async (): Promise<void> => {
    const command: Command = new Command(['--grace', '10s', '--', 'bash', '-c', 'echo $$; sleep 300']);
    await waitFor('the run', (): boolean => command.output() !== '');
    const pid: number = Number(command.output());
    command.child.kill('SIGKILL');
    await command.ended;
    expect(isAlive(pid)).toBe(true);
    await waitFor('the run to stop by itself', (): boolean => !isAlive(pid));
  });

  it('starts, lists, attaches to and stops a detached run', async (): Promise<void> => {
    const started: Ended = await run('--detach', '--', 'bash', '-c', 'echo hello; sleep 300');
    const id: string = started.stdout.trim();
    expect(started.code).toBe(0);
    expect((await run('list')).stdout).toMatch(new RegExp(`mac  ${id}  my-project/main  (?:waiting|running) for \\S+  bash -c echo hello`));
    expect(await run('stop', id, '--host', 'mac')).toMatchObject({ code: 0 });
    const out: string = path.join(host.folder, 'attached');
    expect(await run('attach', id, '--host', 'mac', '--out', out)).toMatchObject({ code: 130, stdout: 'hello\n' });
    expect(readFileSync(path.join(out, 'run.log'), 'utf8')).toBe('hello\n');
    expect(existsSync(path.join(host.root, 'runs', id))).toBe(false);
  });
});
