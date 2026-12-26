# @uppercut-labs/env-file

Read named keys from a .env file the same way every time. Nothing here prints a value, and an error names only the key and the file.

The Python package `uppercut-env-file` and the `env-file` command in bash-kit follow the same rule and pass the same cases (`cases/cases.json`), down to the wording of the errors.

## Install

```sh
npm install @uppercut-labs/env-file
```

## Use

Take this file as `keys.env`:

```sh
# services
export MAIL_KEY = "mail-111"   # the live one
MAP_KEY=map-222
CLAUDE_API_KEY='claude-333'
MAP_KEY=map-444
PHOTO_KEY=
```

```ts
import { requireKey, requireKeys } from '@uppercut-labs/env-file';

const mailKey: string = requireKey('MAIL_KEY', { file: 'keys.env', token: true });
const keys = requireKeys(['MAP_KEY', 'ANTHROPIC_API_KEY=CLAUDE_API_KEY'], { file: 'keys.env' });
// { MAP_KEY: 'map-444', ANTHROPIC_API_KEY: 'claude-333' }

requireKeys(['PHOTO_KEY', 'OTHER_KEY'], { file: 'keys.env' });
// EnvFileError: keys.env: PHOTO_KEY is empty, OTHER_KEY is missing
```

## The rule

| Line | Answer |
| --- | --- |
| `A=one two` | `one two`. Spaces and tabs around the value are dropped, nothing else is |
| `export A = one` | `one` |
| `A=pa#ss` | `pa#ss`. A `#` starts a note only after a space or tab |
| `A=one # note` | `one` |
| `A=" one # two "  # note` | <code>&nbsp;one # two&nbsp;</code>, as written between the quotes |
| `A='it "is"'` | `it "is"` |
| `A="C:\new"` | `C:\new`. A backslash is an ordinary character in both kinds of quotes |
| `A=$HOME` | `$HOME`. Nothing is expanded or run |
| `A="first` then `last"` | Two lines. A quoted value goes on until its quote closes |
| `A="one"two`, or a quote that never closes | `A is malformed`. Other keys can still be read |
| `A=` or `A=" "` | `A is empty` |
| `A=old`, later `A=new` | `new`. The last line counts, also when it is empty or malformed |

- A key is letters, digits and underscores and does not start with a digit. Any other line is skipped.
- The file is UTF-8. A byte order mark at the start is skipped, and lines end with LF, CRLF or CR. Anything else, such as the UTF-16 that Windows PowerShell's `>` writes, is refused.
- A lookup takes a key from the environment when it is set and not blank there, and from the file otherwise. The file is not opened when the environment has every key.
- `WANTED=STORED` looks for `WANTED` in the environment and `STORED` in the file, and answers as `WANTED`. It is for a program that wants another name than the one the file uses.
- One error names every key that is missing, empty or malformed.
- A lookup with no names is an error. A name that is not a key name is refused without repeating it, because it may be a value in the wrong place.

It differs from Node's `util.parseEnv` and `--env-file`, which cut `A=pa#ss` to `pa`, turn `\n` in double quotes into a line break, keep a byte order mark as part of the first key, and read `A="one"two` as `one`. A value that relies on `\n` needs `.replaceAll('\\n', '\n')` in the caller.

## Exports

| Name | What it does |
| --- | --- |
| `requireKey(name, options)` | One value |
| `requireKeys(names, options)` | Several, by name |
| `keyNames(file)` | The names in the file, each once. Refused when a line is malformed, because the lines after it could be part of a value |
| `findEnvFile(name, options)` | The path of the file: the variable named by `override` when it is set, then the nearest folder at or above `start`, then each of `places` |
| `parseEnv(text)` | Text that is already in memory. Gives `values`, `malformed` and `repeated` |
| `EnvFileError` | Every error above |

| Lookup option | Default | What it does |
| --- | --- | --- |
| `file` | | The path, as the errors should show it |
| `environment` | the process's own | Where to look first. `{}` uses the file alone |
| `token` | `false` | Refuse a value that is not one word of printable ASCII. Node's `fetch` puts a bad header value in its error message, so use it for a value that goes into a header |

## Limits

- It reads. It does not write or change a .env file.
- It has no default file. The caller names it, or gives `findEnvFile` a name and an override variable.

## Tests

```sh
npm install && npm test
```

## License

MIT
