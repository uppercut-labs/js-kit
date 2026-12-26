import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Variables by name, as in `process.env`. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** What a .env text holds. For a repeated key the last line counts. */
export type ParsedEnv = {
  /** Every key whose last line can be read, with its value. An empty value is an empty string. */
  readonly values: ReadonlyMap<string, string>;
  /** Keys whose last line has a quote that never closes, or text after the closing quote. */
  readonly malformed: readonly string[];
  /** Keys that are set on more than one line. */
  readonly repeated: readonly string[];
};

export type LookupOptions = {
  /** The .env file. It is read only when the environment does not have every key. */
  readonly file: string;
  /** Looked at before the file. The default is `process.env`; pass `{}` to use the file alone. */
  readonly environment?: Environment;
  /** Refuse a value that is not one printable ASCII word, which an HTTP client would quote in its error. */
  readonly token?: boolean;
};

export type FindOptions = {
  /** The name of a variable that holds the path. When it is set, its path is the answer. */
  readonly override?: string;
  /** Where to start. The file is looked for here and in every folder above. The default is the current folder. */
  readonly start?: string;
  /** Full paths to try after that, in order. */
  readonly places?: readonly string[];
  /** Where `override` is looked up. The default is `process.env`. */
  readonly environment?: Environment;
};

type KeyRequest = {
  readonly wanted: string;
  readonly stored: string;
};

type ReadableValue = {
  readonly kind: 'readable';
  readonly value: string;
  readonly lines: number;
};

type MalformedValue = {
  readonly kind: 'malformed';
};

type ParsedValue = ReadableValue | MalformedValue;

const SETTING: RegExp = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/;
const KEY_REQUEST: RegExp = /^([A-Za-z_][A-Za-z0-9_]*)(?:=([A-Za-z_][A-Za-z0-9_]*))?$/;
const BLANK: RegExp = /^[ \t\r\n]*$/;
const TOKEN: RegExp = /^[!-~]+$/;

/** Something is wrong with a key or its file. The message has key names and a path in it, never a value. */
export class EnvFileError extends Error {
  override readonly name: string = 'EnvFileError';
}

function trimmed(text: string): string {
  return text.replace(/^[ \t]+|[ \t]+$/g, '');
}

function parseQuoted(first: string, quote: string, following: readonly string[]): ParsedValue {
  let value: string = '';
  let rest: string = first;
  for (let used: number = 0; ; used += 1) {
    const end: number = rest.indexOf(quote);
    if (end !== -1) {
      const after: string = trimmed(rest.slice(end + 1));
      const isClosed: boolean = after === '' || after.startsWith('#');
      return isClosed ? { kind: 'readable', value: value + rest.slice(0, end), lines: used + 1 } : { kind: 'malformed' };
    }
    const next: string | undefined = following[used];
    if (next === undefined) {
      return { kind: 'malformed' };
    }
    value += `${rest}\n`;
    rest = next;
  }
}

function parseValue(raw: string, following: readonly string[]): ParsedValue {
  const text: string = trimmed(raw);
  const quote: string = text.slice(0, 1);
  if (quote === '"' || quote === "'") {
    return parseQuoted(text.slice(1), quote, following);
  }
  return { kind: 'readable', value: trimmed(raw.replace(/[ \t]#.*$/s, '')), lines: 1 };
}

/** Reads .env text that is already in memory. The README has the rule. */
export function parseEnv(text: string): ParsedEnv {
  const lines: readonly string[] = text.replace(/^\ufeff/, '').split(/\r\n|\r|\n/);
  let latest: Map<string, ParsedValue> = new Map();
  let repeated: Set<string> = new Set();
  let index: number = 0;
  while (index < lines.length) {
    const line: string = lines[index] ?? '';
    const setting: RegExpExecArray | null = SETTING.exec(line);
    const key: string | undefined = setting?.[1];
    if (setting === null || key === undefined) {
      index += 1;
      continue;
    }
    if (latest.has(key)) {
      repeated.add(key);
    }
    const parsed: ParsedValue = parseValue(line.slice(setting[0].length), lines.slice(index + 1));
    latest.set(key, parsed);
    index += parsed.kind === 'readable' ? parsed.lines : 1;
  }
  let values: Map<string, string> = new Map();
  let malformed: string[] = [];
  for (const [key, parsed] of latest) {
    if (parsed.kind === 'readable') {
      values.set(key, parsed.value);
    } else {
      malformed.push(key);
    }
  }
  return { values, malformed, repeated: [...repeated] };
}

function readText(file: string): string {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(file);
  } catch (error: unknown) {
    const isMissing: boolean = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    throw new EnvFileError(isMissing ? `${file} does not exist` : `${file} cannot be read`);
  }
  try {
    const text: string = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.includes('\0')) {
      return text;
    }
  } catch {
    // The decoder's own error is dropped on purpose: the one below says the same with the file's name.
  }
  throw new EnvFileError(`${file} is not UTF-8 text`);
}

function parseKeyRequest(name: string): KeyRequest {
  const match: RegExpExecArray | null = KEY_REQUEST.exec(name);
  const wanted: string | undefined = match?.[1];
  if (wanted === undefined) {
    // The name is left out: it may be a value that was passed in the wrong place.
    throw new EnvFileError('a key name is letters, digits and underscores, and does not start with a digit');
  }
  return { wanted, stored: match?.[2] ?? wanted };
}

/** What stops a key from being used, in the words of the error, or undefined when nothing does. */
function problemWith(key: string, env: ParsedEnv, isToken: boolean): string | undefined {
  if (env.malformed.includes(key)) {
    return `${key} is malformed`;
  }
  const value: string | undefined = env.values.get(key);
  if (value === undefined) {
    return `${key} is missing`;
  }
  if (BLANK.test(value)) {
    return `${key} is empty`;
  }
  return isToken && !TOKEN.test(value) ? `${key} is not a token` : undefined;
}

function lookUp(names: readonly string[], options: LookupOptions): ReadonlyMap<string, string> {
  if (names.length === 0) {
    throw new EnvFileError('no key names were given');
  }
  const requests: readonly KeyRequest[] = names.map(parseKeyRequest);
  const environment: Environment = options.environment ?? process.env;
  const isToken: boolean = options.token ?? false;
  let found: Map<string, string> = new Map();
  let fromFile: KeyRequest[] = [];
  for (const request of requests) {
    const value: string | undefined = Object.hasOwn(environment, request.wanted) ? environment[request.wanted] : undefined;
    if (value === undefined || BLANK.test(value)) {
      fromFile.push(request);
    } else if (isToken && !TOKEN.test(value)) {
      throw new EnvFileError(`environment: ${request.wanted} is not a token`);
    } else {
      found.set(request.wanted, value);
    }
  }
  if (fromFile.length === 0) {
    return found;
  }
  const env: ParsedEnv = parseEnv(readText(options.file));
  const problems: readonly string[] = fromFile
    .map((request: KeyRequest): string | undefined => problemWith(request.stored, env, isToken))
    .filter((problem: string | undefined): problem is string => problem !== undefined);
  if (problems.length > 0) {
    throw new EnvFileError(`${options.file}: ${problems.join(', ')}`);
  }
  for (const request of fromFile) {
    found.set(request.wanted, env.values.get(request.stored) ?? '');
  }
  return found;
}

/**
 * The value of every named key: from the environment when it is set and not blank there, otherwise from the file.
 * `WANTED=STORED` answers under the name WANTED with what the file calls STORED.
 * Throws one EnvFileError that names every key that is missing, empty or malformed.
 */
export function requireKeys(names: readonly string[], options: LookupOptions): Readonly<Record<string, string>> {
  return Object.fromEntries(lookUp(names, options));
}

/** The value of one key. See `requireKeys`. */
export function requireKey(name: string, options: LookupOptions): string {
  const [value]: readonly string[] = [...lookUp([name], options).values()];
  if (value === undefined) {
    throw new EnvFileError('no key names were given');
  }
  return value;
}

/** The names of the keys in a file, each once, in the order of the file. */
export function keyNames(file: string): readonly string[] {
  const env: ParsedEnv = parseEnv(readText(file));
  if (env.malformed.length > 0) {
    // After a quote that never closes, the following lines could be part of a value.
    throw new EnvFileError(`${file}: ${env.malformed.map((key: string): string => `${key} is malformed`).join(', ')}`);
  }
  if (env.values.size === 0) {
    throw new EnvFileError(`${file} has no keys`);
  }
  return [...env.values.keys()];
}

function foldersFrom(start: string): readonly string[] {
  let folders: string[] = [resolve(start)];
  for (;;) {
    const folder: string = folders.at(-1) ?? '';
    const parent: string = dirname(folder);
    if (parent === folder) {
      return folders;
    }
    folders.push(parent);
  }
}

/**
 * The path of a .env file by its name: the override variable, then the nearest folder at or above `start` that has it,
 * then `places`. Throws when there is none.
 */
export function findEnvFile(name: string, options: FindOptions = {}): string {
  const environment: Environment = options.environment ?? process.env;
  const chosen: string | undefined = options.override === undefined ? undefined : environment[options.override];
  if (chosen !== undefined && !BLANK.test(chosen)) {
    return chosen;
  }
  const nearby: readonly string[] = foldersFrom(options.start ?? '.').map((folder: string): string => join(folder, name));
  const found: string | undefined = [...nearby, ...(options.places ?? [])].find((path: string): boolean => existsSync(path));
  if (found === undefined) {
    const hint: string = options.override === undefined ? '' : `; set ${options.override} to its path`;
    throw new EnvFileError(`${name} was not found${hint}`);
  }
  return found;
}
