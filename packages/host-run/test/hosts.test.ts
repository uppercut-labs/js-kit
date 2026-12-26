import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatSeconds, parseSeconds } from '../src/duration.js';
import { type Host, parseHosts, readHosts, selectHosts } from '../src/index.js';

const LIST: unknown = {
  hosts: [
    { name: 'one', can: ['android', 'browsers'], slots: { build: 3 } },
    { name: 'two', ssh: ['-p', '2222', 'me@two'], root: '/big/runs', mount: '/big', minFreeGb: 50, can: ['android'] },
  ],
};

describe('a host list', (): void => {
  it('fills in what an entry leaves out', (): void => {
    expect(parseHosts(LIST)[0]).toEqual({
      name: 'one', ssh: ['one'], root: '~/.host-run', minFreeGb: 0, path: [], env: {}, can: ['android', 'browsers'], slots: { build: 3 },
    });
    expect(parseHosts([{ name: 'x', ssh: 'me@x' }])[0]?.ssh).toEqual(['me@x']);
  });

  it.each([
    [null, /must be a list/],
    [{ hosts: [{}] }, /host 1: needs a name/],
    [[{ name: 'a' }, { name: 'a' }], /two hosts are called a/],
    [[{ name: 'a', scratch: '/x' }], /unknown keys: scratch/],
    [[{ name: 'a', ssh: [] }], /a: ssh must be/],
    [[{ name: 'a', minFreeGb: '50' }], /a: minFreeGb/],
    [[{ name: 'a', slots: { build: 0 } }], /a: slots\.build/],
    [[{ name: 'a', env: { X: 1 } }], /a: env\.X/],
  ])('that is wrong is refused with the reason: %j', (value: unknown, reason: RegExp): void => {
    expect((): readonly Host[] => parseHosts(value)).toThrow(reason);
  });

  it('gives the hosts asked for, by name or by what they can do', (): void => {
    const hosts: readonly Host[] = parseHosts(LIST);
    const names: (chosen: readonly Host[]) => readonly string[] = (chosen: readonly Host[]): readonly string[] =>
      chosen.map((host: Host): string => host.name);
    expect(names(selectHosts(hosts, [], []))).toEqual(['one', 'two']);
    expect(names(selectHosts(hosts, [], ['android', 'browsers']))).toEqual(['one']);
    expect(names(selectHosts(hosts, ['two', 'alias'], []))).toEqual(['two', 'alias']);
    expect((): readonly Host[] => selectHosts([], [], [])).toThrow(/name a host/);
    expect((): readonly Host[] => selectHosts(hosts, ['two'], ['browsers'])).toThrow(/none of two can do browsers/);
  });

  it('names the file that could not be read', async (): Promise<void> => {
    const file: string = path.join(mkdtempSync(path.join(tmpdir(), 'hosts-')), 'hosts.json');
    await expect(readHosts(file)).rejects.toThrow(file);
    writeFileSync(file, '{');
    await expect(readHosts(file)).rejects.toMatchObject({ kind: 'usage' });
  });
});

describe('a time', (): void => {
  it('needs a unit', (): void => {
    expect(['90s', '20m', '1h', '0'].map((text: string): number => parseSeconds(text, '--wait'))).toEqual([90, 1200, 3600, 0]);
    for (const text of ['5', '1.5h', '-1s', '', 'm']) expect((): number => parseSeconds(text, '--wait')).toThrow(/--wait takes a time/);
    expect([5, 65, 3700].map(formatSeconds)).toEqual(['5s', '1m 05s', '1h 01m']);
  });
});
