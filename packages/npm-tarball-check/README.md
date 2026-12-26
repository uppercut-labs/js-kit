# @uppercut-labs/npm-tarball-check

Packs an npm package, installs the tarball in an empty project, and checks what someone who installs it gets: the files, every export at run time and to the type checker, and the commands. It works the same with npm 10, 11 and 12.

A test suite runs in the repository, where every file and every development dependency is at hand. This finds what is missing once they are not.

## Install

```sh
npm install --save-dev @uppercut-labs/npm-tarball-check
```

Node 22 or later. It uses the `typescript` your project has.

## Use

```sh
npx npm-tarball-check --public --allow 'dist/**' --allow 'bin/*' --allow LICENSE --bin "my-tool --version"
```

```text
my-tool 1.4.0, 5 files, sha256 cc33a3f2...
ok    import my-tool
ok    type-check 1 exports
ok    run my-tool --version
```

The same package after two mistakes, an import it does not declare and a declaration that points into `src`:

```text
FAIL  my-tool it exited 1:
Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'chalk' imported from node_modules/my-tool/dist/index.js
FAIL  dist/index.d.ts:1 TS2307: Cannot find module '../src/a.js' or its corresponding type declarations.
```

To publish the very file that was checked, keep it with `--out` and publish that:

```sh
npx npm-tarball-check --public --out packed && npm publish ./packed/my-tool-1.4.0.tgz
```

## Options

| Option | What it does |
| --- | --- |
| `FOLDER` | The package. This folder when left out |
| `--tarball FILE` | Check a tarball that is already packed, and pack nothing |
| `--out FOLDER` | Keep the packed tarball |
| `--allow GLOB` | Every file must match one of these |
| `--require GLOB`, `--forbid GLOB` | A file that must, or must not, be there |
| `--public` | Also check `private`, `publishConfig.access`, `repository` and the licence |
| `--with PACKAGE` | Install this beside it: a name, a tarball or a folder. For types and optional peers |
| `--offline` | Install with no registry and an empty cache, which proves `--with` holds every dependency |
| `--skip-import EXPORT` | Do not load `.` or `./sub` in Node, for code that needs a browser. It is still type-checked |
| `--no-types` | The package ships no types |
| `--bin "NAME ARGS"` | Run a command this way instead of with `--help`. After `--version`, the package's version must be printed |
| `--skip-bin NAME` | Do not run a command |
| `--script FILE` | Also run your own check in the empty project, where it can import the package by name |
| `--json` | Print the report as JSON |

`--allow`, `--require`, `--forbid`, `--with`, `--skip-import`, `--bin` and `--skip-bin` can be repeated. In a pattern, `*` stays inside one folder and `**` crosses them.

| Exit code | Means |
| --- | --- |
| 0 | Every check passed |
| 1 | Something is wrong with the package |
| 2 | It could not be checked: wrong arguments, a failed pack or install, or nothing to check |

## In a script

| Export | What it does |
| --- | --- |
| `checkPackage(options)` | All of the above. Returns `{ name, version, sha256, files, checked, notes, findings }` |
| `packPackage(folder, destination)` | Packs a folder and returns the tarball's path, name, version, SHA-256 and files |
| `openTarball(file)`, `readTarball(bytes)` | The same for a packed one, and its files alone |
| `withInstalledPackage(packed, options, use)` | Installs it in an empty project, runs `use` there and removes the project |
| `packageExports(manifest, paths)` | Every entry point, with patterns written out |

`packPackage` is also the way to pack in a release script. It finds the tarball on disk. `npm pack --json` prints a list up to npm 11 and an object keyed by name from npm 12, and a prepack script can print before either.

## Rules it keeps

- Install scripts never run, because npm 12 does not run them either. A package that needs one fails, and the report says so.
- A dependency that only resolves in your repository (`workspace:`, `file:`) is an error. So is one from git or a plain address, which npm 12 does not fetch unless each user allows it.
- Your package's own declaration files are checked in full. With the usual `skipLibCheck`, a declaration that imports a file nobody packed silently becomes `any`. Errors inside other packages are left out.
- `.env` files, `.npmrc`, `.dev.vars`, private keys, `.DS_Store`, `.git` and tarballs are refused, unless `--allow` names that very file.
- Export conditions meant for a package's own build, such as `source`, are not followed.
- Settings an outer npm hands down do not reach the check. Under `npm publish --dry-run`, for one, a plain `npm pack` writes no file.
- Commands run through the link npm made, with an empty home folder.

## Limits

- Exports are loaded in Node. Code for a browser needs `--skip-import` and a browser test of its own.
- It proves that exports load and have types, not that they do the right thing. `--script` is for that.
- The temporary folder must not be under a `node_modules`. It says so when it is.

## Tests

```sh
npm install && npm test
```

The built command packs and installs small packages with npm 10.9.11, 11.21.3 and 12.2.3.

## License

MIT
