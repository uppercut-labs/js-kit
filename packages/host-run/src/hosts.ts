import { readFile } from 'node:fs/promises';
import { HostRunError, messageOf } from './errors.js';

/** One machine that runs may go to. Only `name` is needed. */
export type Host = {
  readonly name: string;
  /** What to give ssh: an alias or `user@address`, or a list of ssh options that ends with it. The name by default. */
  readonly ssh: readonly string[];
  /** The folder on the host that everything goes in. */
  readonly root: string;
  /** A disk that must be mounted there, so a run never lands on another one. */
  readonly mount?: string;
  readonly minFreeGb: number;
  /** Folders put in front of PATH: ssh gives a command the bare system PATH, without Homebrew or mise. */
  readonly path: readonly string[];
  /** Variables every command on this host gets. A value that starts with `~/` is expanded there. */
  readonly env: Readonly<Record<string, string>>;
  /** What the host can do, for `--can`. */
  readonly can: readonly string[];
  /** How many runs may hold each named slot at once. */
  readonly slots: Readonly<Record<string, number>>;
};

export const DEFAULT_ROOT: string = '~/.host-run';

type Fields = Readonly<Record<string, unknown>>;

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTexts(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item: unknown): boolean => typeof item === 'string');
}

function wrong(where: string, what: string): HostRunError {
  return new HostRunError('usage', `${where}: ${what}`);
}

function textField(fields: Fields, key: string, where: string): string | undefined {
  const value: unknown = fields[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') throw wrong(where, `${key} must be text`);
  return value;
}

function textsField(fields: Fields, key: string, where: string): readonly string[] {
  const value: unknown = fields[key] ?? [];
  if (!isTexts(value)) throw wrong(where, `${key} must be a list of texts`);
  return value;
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

function isSlotSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function mapField<T>(fields: Fields, key: string, where: string, isValue: (value: unknown) => value is T): Record<string, T> {
  const value: unknown = fields[key] ?? {};
  if (!isFields(value)) throw wrong(where, `${key} must be an object`);
  let checked: Record<string, T> = {};
  for (const [name, item] of Object.entries(value)) {
    if (!isValue(item)) throw wrong(where, `${key}.${name} is not a value it can take`);
    checked[name] = item;
  }
  return checked;
}

const HOST_KEYS: readonly string[] = ['name', 'ssh', 'root', 'mount', 'minFreeGb', 'path', 'env', 'can', 'slots'];

function parseHost(value: unknown, where: string): Host {
  if (!isFields(value)) throw wrong(where, 'must be an object');
  const unknownKeys: readonly string[] = Object.keys(value).filter((key: string): boolean => !HOST_KEYS.includes(key));
  if (unknownKeys.length > 0) throw wrong(where, `unknown keys: ${unknownKeys.join(', ')}`);
  const name: string | undefined = textField(value, 'name', where);
  if (name === undefined) throw wrong(where, 'needs a name');
  const ssh: unknown = value['ssh'] ?? name;
  const target: unknown = typeof ssh === 'string' ? [ssh] : ssh;
  if (!isTexts(target) || target.length === 0) throw wrong(name, 'ssh must be text or a list of texts');
  const minFreeGb: unknown = value['minFreeGb'] ?? 0;
  if (typeof minFreeGb !== 'number' || !(minFreeGb >= 0)) throw wrong(name, 'minFreeGb must be a number');
  const mount: string | undefined = textField(value, 'mount', name);
  return {
    name,
    ssh: target,
    root: textField(value, 'root', name) ?? DEFAULT_ROOT,
    ...(mount === undefined ? {} : { mount }),
    minFreeGb,
    path: textsField(value, 'path', name),
    env: mapField(value, 'env', name, isText),
    can: textsField(value, 'can', name),
    slots: mapField(value, 'slots', name, isSlotSize),
  };
}

/** Checks a host list: `{ "hosts": [...] }`, or the list itself. Throws a usage error that names the entry. */
export function parseHosts(value: unknown): readonly Host[] {
  const list: unknown = isFields(value) ? value['hosts'] : value;
  if (!Array.isArray(list)) throw new HostRunError('usage', 'the host list must be a list, or an object with "hosts"');
  const hosts: readonly Host[] = list.map((item: unknown, index: number): Host => parseHost(item, `host ${index + 1}`));
  const names: readonly string[] = hosts.map((host: Host): string => host.name);
  const twice: string | undefined = names.find((name: string, index: number): boolean => names.indexOf(name) !== index);
  if (twice !== undefined) throw new HostRunError('usage', `two hosts are called ${twice}`);
  return hosts;
}

export async function readHosts(file: string): Promise<readonly Host[]> {
  try {
    const decoded: unknown = JSON.parse(await readFile(file, 'utf8'));
    return parseHosts(decoded);
  } catch (error) {
    throw new HostRunError('usage', `${file}: ${messageOf(error)}`);
  }
}

/**
 * The hosts a run may go to, in the list's order. A name that is not in the list is taken as an ssh alias, so one host
 * needs no file. No names means every host in the list.
 */
export function selectHosts(hosts: readonly Host[], names: readonly string[], can: readonly string[]): readonly Host[] {
  const named: readonly Host[] =
    names.length === 0
      ? hosts
      : names.map((name: string): Host => hosts.find((host: Host): boolean => host.name === name) ?? parseHost({ name }, name));
  if (named.length === 0) throw new HostRunError('usage', 'name a host with --host, or give a host list with --hosts');
  const able: readonly Host[] = named.filter((host: Host): boolean =>
    can.every((need: string): boolean => host.can.includes(need)),
  );
  if (able.length === 0) {
    const asked: string = named.map((host: Host): string => host.name).join(', ');
    throw new HostRunError('usage', `none of ${asked} can do ${can.join(' and ')}`);
  }
  return able;
}
