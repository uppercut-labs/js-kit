import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { attachRun, chooseHost, hostRun, HostRunError, listRuns, type RunResult, type StartedRun, startRun, stopRun } from '../src/index.js';
import { git, type Heard, isAlive, listen, makeProject, runFolders, waitFor, write } from './project.js';
import { TestHost } from './sshd.js';

let host: TestHost;
let repo: string;

beforeAll(async (): Promise<void> => {
  host = await TestHost.start();
});

afterAll((): void => host.stop());

beforeEach((): void => {
  rmSync(host.root, { recursive: true, force: true });
  repo = makeProject(host.folder);
});

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function sh(script: string): readonly string[] {
  return ['bash', '-c', script];
}

describe('the working tree', (): void => {
  it('arrives as it is, uncommitted and untracked files included, and the repository stays untouched', async (): Promise<void> => {
    write(repo, 'kept.txt', 'changed\n');
    write(repo, "a file's \"odd\" näme $HOME.txt", 'odd\n');
    write(repo, 'secret.txt', 'ignored\n');
    git(repo, 'rm', '-q', '--cached', 'removed.txt');
    rmSync(path.join(repo, 'removed.txt'));
    const index: string = sha256(path.join(repo, '.git', 'index'));
    const status: string = git(repo, 'status', '--porcelain');

    const heard: Heard = listen(repo, [host.entry()]);
    const result: RunResult = await hostRun({
      ...heard.request,
      command: sh('cat kept.txt; cat "a file\'s \\"odd\\" näme \\$HOME.txt"; LC_ALL=C ls -A; git log --format=%s; git status --porcelain'),
    });

    expect(result).toMatchObject({ code: 0, outcome: 'finished', host: 'mac' });
    expect(heard.output()).toBe(
      `changed\nodd\n.git\n.gitignore\na file's "odd" näme $HOME.txt\nkept.txt\nWorking tree\nfirst\n`,
    );
    expect(sha256(path.join(repo, '.git', 'index'))).toBe(index);
    expect(git(repo, 'status', '--porcelain')).toBe(status);
    expect(git(repo, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
  });

  it('is HEAD itself when nothing changed, and a named commit runs without the changes', async (): Promise<void> => {
    const head: string = git(repo, 'rev-parse', 'HEAD');
    const clean: Heard = listen(repo, [host.entry()]);
    await hostRun({ ...clean.request, command: ['git', 'rev-parse', 'HEAD'] });
    expect(clean.output().trim()).toBe(head);

    write(repo, 'kept.txt', 'changed\n');
    const named: Heard = listen(repo, [host.entry()]);
    await hostRun({ ...named.request, commit: 'main', command: sh('cat kept.txt; echo "$HOST_RUN_COMMIT $HOST_RUN_BASE"') });
    expect(named.output()).toBe(`first\n${head} ${head}\n`);
  });

  it('loses files that are gone here, and keeps what the project ignores until asked to clean', async (): Promise<void> => {
    const request: Heard['request'] = listen(repo, [host.entry()]).request;
    await hostRun({ ...request, command: sh('mkdir cache && echo built > cache/object && echo stray > stray.txt') });
    rmSync(path.join(repo, 'removed.txt'));
    const second: Heard = listen(repo, [host.entry()]);
    await hostRun({ ...second.request, command: sh('ls; cat cache/object') });
    expect(second.output()).toBe('cache\nkept.txt\nbuilt\n');
    const third: Heard = listen(repo, [host.entry()]);
    await hostRun({ ...third.request, clean: true, command: ['ls'] });
    expect(third.output()).toBe('kept.txt\n');
  });

  it('works from a shallow clone, from a worktree and before the first commit', async (): Promise<void> => {
    write(repo, 'kept.txt', 'second\n');
    git(repo, 'commit', '-qam', 'second');
    const shallow: string = path.join(host.folder, `shallow-${path.basename(path.dirname(repo))}`);
    git(host.folder, 'clone', '-q', '--depth', '1', `file://${repo}`, shallow);
    const fromShallow: Heard = listen(shallow, [host.entry()]);
    expect((await hostRun({ ...fromShallow.request, command: ['cat', 'kept.txt'] })).code).toBe(0);
    expect(fromShallow.output()).toBe('second\n');

    const worktree: string = path.join(path.dirname(repo), 'other-branch');
    git(repo, 'worktree', 'add', '-q', '-b', 'other', worktree);
    await hostRun({ ...listen(worktree, [host.entry()]).request, command: ['true'] });
    expect(existsSync(path.join(host.root, 'projects', 'my-project', 'main', 'tree', 'kept.txt'))).toBe(true);

    const fresh: string = path.join(path.dirname(repo), 'fresh');
    mkdirSync(fresh);
    git(fresh, 'init', '-q');
    write(fresh, 'new.txt', 'new\n');
    const fromFresh: Heard = listen(fresh, [host.entry()]);
    await hostRun({ ...fromFresh.request, command: ['cat', 'new.txt'] });
    expect(fromFresh.output()).toBe('new\n');
  });

  it('says which submodules and LFS files did not travel', async (): Promise<void> => {
    const inner: string = makeProject(host.folder);
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', inner, 'vendor/inner');
    write(repo, '.gitattributes', '*.bin filter=lfs\n');
    write(repo, 'big.bin', 'pointer\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'submodule');
    const heard: Heard = listen(repo, [host.entry()]);
    await hostRun({ ...heard.request, command: ['true'] });
    expect(heard.notes().join('\n')).toMatch(/submodules are not sent.*vendor\/inner[\s\S]*LFS files are sent as pointers.*big\.bin/);
  });
});

describe('the command', (): void => {
  it('gets its arguments exactly, and its exit code comes back', async (): Promise<void> => {
    const odd: readonly string[] = ['two words', "it's", '"quoted"', '$HOME `id` \\ *', 'line\nbreak', ''];
    const heard: Heard = listen(repo, [host.entry()]);
    const result: RunResult = await hostRun({ ...heard.request, command: ['bash', '-c', 'printf "<%s>" "$@"; exit 7', 'x', ...odd] });
    expect(heard.output()).toBe(odd.map((word: string): string => `<${word}>`).join(''));
    expect(result).toMatchObject({ code: 7, outcome: 'finished' });
    expect(runFolders(host.root)).toEqual([]);
  });

  it('reports a missing program as 127 and a signal as 128 plus its number', async (): Promise<void> => {
    const request: Heard['request'] = listen(repo, [host.entry()]).request;
    expect((await hostRun({ ...request, command: ['no-such-program'] })).code).toBe(127);
    expect((await hostRun({ ...request, command: sh('kill -SEGV $$') })).code).toBe(139);
  });

  it('runs in the asked folder with the host variables, its PATH and the values from here', async (): Promise<void> => {
    write(repo, 'android app/run.sh', 'echo here\n');
    const tools: string = path.join(host.home, 'tools dir');
    mkdirSync(tools, { recursive: true });
    writeFileSync(path.join(tools, 'only-there'), '#!/bin/sh\necho found\n', { mode: 0o755 });
    const heard: Heard = listen(repo, [host.entry({ path: ['~/tools dir'], env: { SDK: '~/sdk' } })]);
    await hostRun({
      ...heard.request,
      directory: 'android app',
      env: { KEY: "s3cret 'x'" },
      command: sh(`grep -rl "s3[c]ret" "${host.root}" || echo "not on disk"; sh run.sh; only-there; echo "$SDK $KEY"`),
    });
    expect(heard.output()).toBe(`not on disk\nhere\nfound\n${host.home}/sdk s3cret 'x'\n`);
    await expect(hostRun({ ...heard.request, directory: '../out', command: ['true'] })).rejects.toThrow(/must stay inside the project/);
    const absent: Heard = listen(repo, [host.entry()]);
    expect(await hostRun({ ...absent.request, directory: 'nowhere', command: ['true'] })).toMatchObject({ code: 255, outcome: 'setup-failed' });
    expect(absent.notes().join('\n')).toContain('there is no folder nowhere');
  });

  it('is stopped by its limits, along with what it started in a session of its own', async (): Promise<void> => {
    const slow: Heard = listen(repo, [host.entry()]);
    // Its parent lives long enough to be seen and then ends, as a browser's launcher does.
    const script: string = `bash -c 'setsid sleep 300 & echo "child $!"; sleep 3'; while true; do echo tick; sleep 1; done`;
    expect(await hostRun({ ...slow.request, timeLimitSeconds: 6, command: sh(script) })).toMatchObject({ code: 124, outcome: 'time-limit' });
    const child: number = Number(/child (\d+)/.exec(slow.output())?.[1]);
    expect(child).toBeGreaterThan(1);
    expect(isAlive(child)).toBe(false);
    const quiet: Heard = listen(repo, [host.entry()]);
    expect(await hostRun({ ...quiet.request, idleLimitSeconds: 1, command: sh('echo started; sleep 300') })).toMatchObject({
      code: 125,
      outcome: 'idle-limit',
    });
    expect(quiet.output()).toBe('started\n');
  });

  it('does not leave a background process behind when it passes', async (): Promise<void> => {
    const heard: Heard = listen(repo, [host.entry()]);
    expect((await hostRun({ ...heard.request, command: sh('sleep 300 & echo $!') })).code).toBe(0);
    expect(isAlive(Number(heard.output()))).toBe(false);
    expect(heard.notes().join('\n')).toContain('left running');
  });
});

describe('results', (): void => {
  const makeResults: readonly string[] = sh('mkdir -p "out/a b/c"; head -c 1500000 /dev/urandom > "out/a b/c/one.apk"; echo x > out/two.txt; chmod +x out/two.txt; sha256sum "out/a b/c/one.apk" | cut -d" " -f1');

  function outFolder(): string {
    return path.join(mkdtempSync(path.join(host.folder, 'out-')), 'results here');
  }

  it('come back whole, with the log and a summary', async (): Promise<void> => {
    const out: string = outFolder();
    const heard: Heard = listen(repo, [host.entry()]);
    const result: RunResult = await hostRun({ ...heard.request, out, pull: ['out/**/*.apk'], pullOptional: ['out/*.txt', 'reports'], command: makeResults });
    expect(result).toMatchObject({ code: 0, pulled: ['out/a b/c/one.apk', 'out/two.txt'], missing: [] });
    expect(sha256(path.join(out, 'files', 'out', 'a b', 'c', 'one.apk'))).toBe(heard.output().trim());
    expect(statSync(path.join(out, 'files', 'out', 'two.txt')).mode & 0o100).toBe(0o100);
    expect(readFileSync(path.join(out, 'run.log'), 'utf8')).toBe(heard.output());
    expect(JSON.parse(readFileSync(path.join(out, 'run.json'), 'utf8'))).toEqual(result);
  });

  it('that are missing fail a run that passed, and never hide the exit code of one that failed', async (): Promise<void> => {
    const request: Heard['request'] = listen(repo, [host.entry()]).request;
    expect(await hostRun({ ...request, out: outFolder(), pull: ['out/*.apk'], command: ['true'] })).toMatchObject({
      code: 66,
      outcome: 'missing-results',
      missing: ['out/*.apk'],
    });
    expect(await hostRun({ ...request, out: outFolder(), pull: ['out/*.apk'], command: sh('exit 3') })).toMatchObject({ code: 3, outcome: 'finished' });
    await expect(hostRun({ ...request, pull: ['x'], command: ['true'] })).rejects.toMatchObject({ kind: 'usage' });
  });

  it('are fetched again when the copy is cut short', async (): Promise<void> => {
    const out: string = outFolder();
    const heard: Heard = listen(repo, [host.entry()]);
    host.cutConnections({ direction: 'from-host', afterBytes: 700_000, times: 1 });
    await hostRun({ ...heard.request, out, pull: ['out/**/*.apk'], command: makeResults });
    expect(heard.notes().join('\n')).toContain('bringing the results back failed');
    expect(sha256(path.join(out, 'files', 'out', 'a b', 'c', 'one.apk'))).toBe(heard.output().trim());
  });

  it('never look finished when every copy is cut short', async (): Promise<void> => {
    const out: string = outFolder();
    host.cutConnections({ direction: 'from-host', afterBytes: 700_000, times: 3 });
    await expect(
      hostRun({ ...listen(repo, [host.entry()]).request, out, pull: ['out/**/*.apk'], command: makeResults }),
    ).rejects.toThrow(/could not bring the results/);
    expect(existsSync(path.join(out, 'files'))).toBe(false);
    expect(runFolders(host.root)).toHaveLength(1);
  });
});

describe('a bad connection', (): void => {
  it('does not end the run or lose, repeat or hide any output', async (): Promise<void> => {
    const heard: Heard = listen(repo, [host.entry()]);
    const running: Promise<RunResult> = hostRun({ ...heard.request, command: sh('for i in $(seq 1 60); do echo "line $i"; sleep 0.1; done; exit 4') });
    await waitFor('the first lines', (): boolean => heard.output().includes('line 5\n'));
    host.dropAll();
    await waitFor('more lines', (): boolean => heard.output().includes('line 30\n'));
    host.setDown(true);
    setTimeout((): void => host.setDown(false), 1500);
    expect(await running).toMatchObject({ code: 4, outcome: 'finished' });
    const lines: readonly string[] = Array.from({ length: 60 }, (_: unknown, index: number): string => `line ${index + 1}\n`);
    expect(heard.output()).toBe(lines.join(''));
    expect(heard.notes().filter((text: string): boolean => text.includes('reconnecting')).length).toBeGreaterThanOrEqual(2);
  });

  it('that cuts the commit short means it is sent again, and a run never starts on half a commit', async (): Promise<void> => {
    write(repo, 'large.bin', randomBytes(1_500_000));
    const want: string = sha256(path.join(repo, 'large.bin'));
    const heard: Heard = listen(repo, [host.entry()]);
    host.cutConnections({ direction: 'to-host', afterBytes: 700_000, times: 1 });
    await hostRun({ ...heard.request, command: sh('sha256sum < large.bin | cut -d" " -f1') });
    expect(heard.output().trim()).toBe(want);
    expect(heard.notes().join('\n')).toContain('sending the commit failed');

    write(repo, 'large.bin', randomBytes(1_500_000));
    host.cutConnections({ direction: 'to-host', afterBytes: 700_000, times: 3 });
    await expect(hostRun({ ...heard.request, command: ['true'] })).rejects.toThrow(/could not send the commit after 3 tries/);
    expect(runFolders(host.root)).toEqual([]);
  });
});

describe('the queue', (): void => {
  it('lets runs in one lane go one at a time, in the order they came', async (): Promise<void> => {
    const diary: string = path.join(host.folder, 'diary');
    const go: string = path.join(host.folder, 'go');
    writeFileSync(diary, '');
    const heard: readonly Heard[] = [1, 2, 3].map((): Heard => listen(repo, [host.entry()]));
    let runs: Promise<RunResult>[] = [];
    for (const [index, one] of heard.entries()) {
      runs.push(hostRun({ ...one.request, command: sh(`echo in ${index} >> '${diary}'; until [ -e '${go}' ]; do sleep 0.1; done; sleep 0.3; echo out ${index} >> '${diary}'`) }));
      await waitFor(`run ${index} to be in the queue`, (): boolean => (index === 0 ? readFileSync(diary, 'utf8') !== '' : one.notes().some((text: string): boolean => text.includes('waiting for'))));
    }
    writeFileSync(go, '');
    expect((await Promise.all(runs)).map((result: RunResult): number => result.code)).toEqual([0, 0, 0]);
    expect(readFileSync(diary, 'utf8')).toBe('in 0\nout 0\nin 1\nout 1\nin 2\nout 2\n');
    expect(heard[2]?.notes().join('\n')).toMatch(/waiting for lane\.my-project\.main, place 2; run .* has it/);
  });

  it('shares a slot between lanes up to its size', async (): Promise<void> => {
    const count: string = path.join(host.folder, 'count');
    mkdirSync(count);
    const script: string = `mkdir '${count}'/$HOST_RUN_ID; ls '${count}' | wc -l; sleep 1.5; rmdir '${count}'/$HOST_RUN_ID`;
    const heard: readonly Heard[] = ['a', 'b', 'c', 'd'].map((): Heard => listen(repo, [host.entry({ slots: { build: 2 } })]));
    await Promise.all(
      heard.map((one: Heard, index: number): Promise<RunResult> => hostRun({ ...one.request, lane: `lane-${index}`, slots: { build: undefined }, command: sh(script) })),
    );
    const seen: readonly number[] = heard.map((one: Heard): number => Number(one.output()));
    expect(Math.max(...seen)).toBe(2);
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(1);
  });

  it('that is full ends a run that will not wait, with its own exit code', async (): Promise<void> => {
    const first: Heard = listen(repo, [host.entry()]);
    const running: Promise<RunResult> = hostRun({ ...first.request, command: sh('echo go; until [ -e ../../done ]; do sleep 0.1; done') });
    await waitFor('the first run', (): boolean => first.output() === 'go\n');
    const second: Heard = listen(repo, [host.entry()]);
    expect(await hostRun({ ...second.request, waitLimitSeconds: 0, command: ['true'] })).toMatchObject({ code: 75, outcome: 'wait-limit' });
    expect(second.notes().join('\n')).toContain('gave up waiting');
    writeFileSync(path.join(host.root, 'projects', 'my-project', 'done'), '');
    expect((await running).code).toBe(0);
  });

  it('moves on when the run at its head is killed, and what that run left behind is stopped', async (): Promise<void> => {
    const first: Heard = listen(repo, [host.entry()]);
    const running: Promise<RunResult> = hostRun({ ...first.request, command: sh('echo $$; sleep 300') });
    await waitFor('the first run', (): boolean => /^\d+\n/.test(first.output()));
    const second: Heard = listen(repo, [host.entry()]);
    const waiting: Promise<RunResult> = hostRun({ ...second.request, command: ['echo', 'my turn'] });
    await waitFor('the second run to wait', (): boolean => second.notes().some((text: string): boolean => text.includes('waiting for')));

    const [folder]: readonly string[] = runFolders(host.root);
    const pid: string | undefined = /"pid": (\d+)/.exec(readFileSync(path.join(folder ?? '', 'state.json'), 'utf8'))?.[1];
    process.kill(Number(pid), 'SIGKILL');

    expect(await running).toMatchObject({ code: 255, outcome: 'killed' });
    expect(isAlive(Number(first.output()))).toBe(false);
    expect(await waiting).toMatchObject({ code: 0 });
    expect(second.output()).toBe('my turn\n');
  });

  it('is not held up by a checkout that was interrupted', async (): Promise<void> => {
    const request: Heard['request'] = listen(repo, [host.entry()]).request;
    await hostRun({ ...request, command: ['true'] });
    const project: string = path.join(host.root, 'projects', 'my-project');
    writeFileSync(path.join(project, 'repo.git', 'worktrees', 'tree', 'index.lock'), '');
    expect((await hostRun({ ...request, command: ['true'] })).code).toBe(0);
    rmSync(path.join(project, 'main', 'tree', '.git'));
    expect((await hostRun({ ...request, command: ['cat', 'kept.txt'] })).code).toBe(0);
  });
});

describe('stopping and coming back', (): void => {
  it('stops the run there when it is aborted here', async (): Promise<void> => {
    const controller: AbortController = new AbortController();
    const heard: Heard = listen(repo, [host.entry()]);
    const running: Promise<RunResult> = hostRun({ ...heard.request, command: sh('echo $$; sleep 300') }, controller.signal);
    await waitFor('the run', (): boolean => heard.output() !== '');
    controller.abort(new Error('enough'));
    await expect(running).rejects.toThrow('enough');
    expect(isAlive(Number(heard.output()))).toBe(false);
    expect(runFolders(host.root)).toEqual([]);
  });

  it('leaves a detached run going, lists it, and gives its log, files and exit code later', async (): Promise<void> => {
    const entry: ReturnType<TestHost['entry']> = host.entry();
    const run: StartedRun = await startRun({ ...listen(repo, [entry]).request, pull: ['out'], command: sh('echo one; sleep 1; mkdir out; echo x > out/x; echo two; exit 5') });
    expect(await listRuns(entry)).toMatchObject([{ id: run.id, host: 'mac', project: 'my-project', lane: 'main' }]);
    await expect(attachRun({ run })).rejects.toThrow(/say where they go/);
    const heard: Heard = listen(repo, [entry]);
    const out: string = mkdtempSync(path.join(host.folder, 'out-'));
    expect(await attachRun({ ...heard.request, run, out })).toMatchObject({ code: 5, outcome: 'finished', pulled: ['out/x'] });
    expect(heard.output()).toBe('one\ntwo\n');
    await expect(attachRun({ run, out })).rejects.toThrow(/there is no run/);
  });

  it('stops a detached run by its id', async (): Promise<void> => {
    const entry: ReturnType<TestHost['entry']> = host.entry();
    const run: StartedRun = await startRun({ ...listen(repo, [entry]).request, command: ['sleep', '300'] });
    await stopRun(run);
    expect(await attachRun({ run })).toMatchObject({ code: 130, outcome: 'stopped' });
  });
});

describe('choosing a host', (): void => {
  it('passes over hosts that do not answer or are not fit, and takes the least busy one', async (): Promise<void> => {
    const good: ReturnType<TestHost['entry']> = host.entry({ name: 'good' });
    const nowhere: ReturnType<TestHost['entry']> = host.entry({ name: 'gone', ssh: ['-F', 'none', '-p', '1', 'nobody@127.0.0.1'] });
    const unmounted: ReturnType<TestHost['entry']> = host.entry({ name: 'unmounted', mount: '/no/such/disk' });
    const full: ReturnType<TestHost['entry']> = host.entry({ name: 'full', minFreeGb: 1e9 });
    expect((await chooseHost([nowhere, unmounted, full, good], 'p', 'main', {})).name).toBe('good');
    await expect(chooseHost([nowhere, unmounted, full], 'p', 'main', {})).rejects.toThrow(
      /gone: .*Connection refused.*unmounted: \/no\/such\/disk is not mounted.*full: \d+ GB free/,
    );

    const busy: Heard = listen(repo, [good]);
    const running: Promise<RunResult> = hostRun({ ...busy.request, command: sh('echo go; sleep 6') });
    await waitFor('the run', (): boolean => busy.output() !== '');
    const other: ReturnType<TestHost['entry']> = host.entry({ name: 'idle', root: path.join(host.home, 'elsewhere') });
    expect((await chooseHost([good, other], 'my-project', 'main', {})).name).toBe('idle');
    await running;
  });

  it('refuses names that could leave the root folder', async (): Promise<void> => {
    const request: Heard['request'] = listen(repo, [host.entry()]).request;
    for (const change of [{ project: '../x' }, { lane: 'a/b' }, { slots: { '../x': 1 } }]) {
      await expect(hostRun({ ...request, ...change, command: ['true'] })).rejects.toBeInstanceOf(HostRunError);
    }
  });
});
