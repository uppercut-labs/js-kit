import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EnvFileError,
  findEnvFile,
  keyNames,
  parseEnv,
  requireKey,
  requireKeys,
  type Environment,
  type FindOptions,
  type ParsedEnv,
} from '../src/index.js';

type CaseFile = {
  readonly name: string;
  readonly text?: string;
  readonly base64?: string;
  readonly error?: string;
};

type LookupCase = CaseFile & {
  readonly keys: readonly string[];
  readonly environment?: Environment;
  readonly values?: Readonly<Record<string, string>>;
};

type NamesCase = CaseFile & {
  readonly names?: readonly string[];
};

type SharedCases = {
  readonly lookups: readonly LookupCase[];
  readonly names: readonly NamesCase[];
  readonly tokens: readonly LookupCase[];
};

function isListOfCases(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 3 &&
    value.every((item: unknown): boolean => typeof item === 'object' && item !== null && 'name' in item)
  );
}

function hasSharedCases(value: unknown): value is SharedCases {
  return (
    typeof value === 'object' &&
    value !== null &&
    'lookups' in value &&
    'names' in value &&
    'tokens' in value &&
    [value.lookups, value.names, value.tokens].every(isListOfCases)
  );
}

function readSharedCases(): SharedCases {
  const value: unknown = JSON.parse(readFileSync(new URL('../cases/cases.json', import.meta.url), 'utf8'));
  if (!hasSharedCases(value)) {
    throw new Error('cases.json does not have lookups, names and tokens');
  }
  return value;
}

const shared: SharedCases = readSharedCases();
const before: string = process.cwd();
let folder: string = '';

beforeAll((): void => {
  folder = mkdtempSync(join(tmpdir(), 'env-file-'));
  process.chdir(folder);
});

afterEach((): void => rmSync(join(folder, 'keys.env'), { recursive: true, force: true }));

afterAll((): void => {
  process.chdir(before);
  rmSync(folder, { recursive: true, force: true });
});

function writeCase(example: CaseFile): void {
  if (example.text !== undefined) {
    writeFileSync('keys.env', example.text);
  } else if (example.base64 !== undefined) {
    writeFileSync('keys.env', Buffer.from(example.base64, 'base64'));
  }
}

function messageOf(action: () => unknown): string {
  try {
    action();
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(EnvFileError);
    return error instanceof Error ? error.message : '';
  }
  return 'no error';
}

function checkLookup(example: LookupCase, token: boolean): void {
  writeCase(example);
  function lookup(): Readonly<Record<string, string>> {
    return requireKeys(example.keys, { file: 'keys.env', environment: example.environment ?? {}, token });
  }
  if (example.error === undefined) {
    expect(lookup()).toEqual(example.values);
  } else {
    expect(messageOf(lookup)).toBe(example.error);
  }
}

describe('shared cases', (): void => {
  it.each(shared.lookups)('looks up: $name', (example: LookupCase): void => checkLookup(example, false));
  it.each(shared.tokens)('looks up a token: $name', (example: LookupCase): void => checkLookup(example, true));
  it.each(shared.names)('lists names: $name', (example: NamesCase): void => {
    writeCase(example);
    if (example.error === undefined) {
      expect(keyNames('keys.env')).toEqual(example.names);
    } else {
      expect(messageOf((): unknown => keyNames('keys.env'))).toBe(example.error);
    }
  });
});

describe('requireKey', (): void => {
  afterEach((): void => {
    delete process.env['ENV_FILE_TEST_KEY'];
  });

  it('returns one value and looks at process.env first by default', (): void => {
    writeFileSync('keys.env', 'ENV_FILE_TEST_KEY=file\n');
    expect(requireKey('ENV_FILE_TEST_KEY', { file: 'keys.env' })).toBe('file');
    process.env['ENV_FILE_TEST_KEY'] = 'environment';
    expect(requireKey('ENV_FILE_TEST_KEY', { file: 'keys.env' })).toBe('environment');
    expect(requireKey('ENV_FILE_TEST_KEY', { file: 'keys.env', environment: {} })).toBe('file');
  });

  it('says when the path is not a file it can read', (): void => {
    mkdirSync('keys.env');
    expect(messageOf((): unknown => requireKey('A', { file: 'keys.env', environment: {} }))).toBe('keys.env cannot be read');
  });

  it('keeps the value out of the error, its cause and its stack', (): void => {
    writeFileSync('keys.env', 'A="hunter2"x\nB=hunter2 x\n');
    for (const name of ['A', 'B', 'hunter2!']) {
      try {
        requireKey(name, { file: 'keys.env', environment: {}, token: true });
        expect.unreachable();
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(EnvFileError);
        const shown: string = error instanceof Error ? `${error.message} ${error.stack ?? ''} ${String(error.cause)}` : '';
        expect(shown).not.toContain('hunter2');
      }
    }
  });
});

describe('parseEnv', (): void => {
  it('reports repeated and malformed keys beside the values', (): void => {
    const env: ParsedEnv = parseEnv('A=1\nB="x\nA=2\nC=\n');
    expect([...env.values]).toEqual([['A', '2'], ['C', '']]);
    expect(env.malformed).toEqual(['B']);
    expect(env.repeated).toEqual(['A']);
  });
});

describe('findEnvFile', (): void => {
  beforeEach((): void => {
    mkdirSync(join(folder, 'work/repo/scripts'), { recursive: true });
    writeFileSync(join(folder, 'work/shared.env'), '');
  });

  it('takes the nearest file at or above the start', (): void => {
    const start: string = join(folder, 'work/repo/scripts');
    expect(findEnvFile('shared.env', { start })).toBe(join(folder, 'work/shared.env'));
    writeFileSync(join(folder, 'work/repo/shared.env'), '');
    expect(findEnvFile('shared.env', { start })).toBe(join(folder, 'work/repo/shared.env'));
  });

  it('puts the override first, even when its file does not exist', (): void => {
    const options: FindOptions = { override: 'SHARED_ENV', start: join(folder, 'work'), environment: { SHARED_ENV: '/gone/shared.env' } };
    expect(findEnvFile('shared.env', options)).toBe('/gone/shared.env');
    expect(findEnvFile('shared.env', { ...options, environment: { SHARED_ENV: ' ' } })).toBe(join(folder, 'work/shared.env'));
  });

  it('tries the listed places last, then says how to point at the file', (): void => {
    const place: string = join(folder, 'work/shared.env');
    expect(findEnvFile('shared.env', { start: '/', places: ['/gone/shared.env', place] })).toBe(place);
    expect(messageOf((): unknown => findEnvFile('shared.env', { start: '/', override: 'SHARED_ENV', environment: {} }))).toBe(
      'shared.env was not found; set SHARED_ENV to its path',
    );
  });
});
