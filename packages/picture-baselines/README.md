# @uppercut-labs/picture-baselines

Compares a folder of PNG pictures with the ones you accepted before. It says which pictures changed and where, which are new, missing or another size, and draws each difference in red. New pictures become the baseline only when you say so.

The pictures can come from any tool: a Playwright script, an Electron app, an emulator. If your pictures are all taken inside Playwright Test, its own `toHaveScreenshot` already does this.

## Install

```sh
npm install --save-dev @uppercut-labs/picture-baselines
```

It uses `pixelmatch` to compare and `pngjs` to read PNG files.

## Use

```sh
npx picture-baselines compare shots baselines --per-system --diff shots-diff
```

```text
changed      home.png: 108 px (0.450%) between 150,80 and 162,89, drawn in shots-diff/home.png
new          settings.png: has no baseline
2 of 2 pictures differ
```

Look at the pictures. If the change was meant, accept it, all of it or by name:

```sh
npx picture-baselines accept shots baselines --per-system --only home.png
```

From a script:

```ts
import { compareFolders, formatComparison, systemFolder } from "@uppercut-labs/picture-baselines";

const result = await compareFolders({ current: "shots", baselines: systemFolder("baselines"), diff: "shots-diff" });
console.log(formatComparison(result));
process.exitCode = result.passed ? 0 : 1;
```

## Command

| Option | For | Default | Meaning |
| --- | --- | --- | --- |
| `--diff DIR` | compare | none | Write each difference as a picture with the changed pixels in red |
| `--threshold N` | compare | `0.02` | How far apart two colors must be to count, from 0 to 1 |
| `--max-ratio N` | compare | `0` | The part of a picture that may change without failing, from 0 to 1 |
| `--json FILE` | compare | none | Also write the result as JSON |
| `--only NAME` | accept | all | Accept this picture only. May be given more than once |
| `--prune` | accept | off | Also remove baselines whose picture is no longer taken |
| `--per-system` | both | off | Keep baselines in `macos`, `linux` or `windows` below the folder, because each system draws fonts its own way |

| Exit code | Means |
| --- | --- |
| 0 | Every picture matches, or the pictures were accepted |
| 1 | A picture changed, is new, missing, another size or unreadable |
| 2 | Wrong arguments, or nothing to compare or accept |

## Exports

| Export | What it is |
| --- | --- |
| `compareFolders({ current, baselines, diff?, threshold?, maxRatio? })` | `{ passed, pictures }`. Each picture has a `kind`: `same`, `tolerated`, `changed`, `resized`, `missing`, `new` or `unreadable` |
| `acceptPictures({ current, baselines, only?, prune? })` | `{ accepted, removed, notTaken }` |
| `formatComparison(comparison)` | The text the command prints |
| `systemFolder(baselines, platform?)` | The folder of this system's baselines |
| `PictureFolderError` | Thrown when nothing can be compared or accepted |

## Rules it keeps

- An empty folder is an error, never a pass, and never empties the baselines.
- `accept` reads every picture first. A half-written one stops it before anything is changed, and each file is put in place in one step.
- `accept` keeps a baseline whose picture was not taken this time, so accepting a short run does not lose the rest.
- No change is allowed unless you allow it. A share of a large picture hides small things: 0.05% of a 1120 x 760 window is 425 pixels, more than a 16 px icon.
- A picture that differs but still passes is listed as `not counted`, with the reason.

## Limits

- Pixels that look like the soft edge of a letter or a curve are not counted, which keeps fonts from failing every run. A 1 px line between a light and a dark area can be taken for one, and is then listed as `not counted`.
- It compares by file name, and reads PNG only.
- Pictures from two systems, or two browser versions, will differ. Take both sets with the same browser.

## Tests

```sh
npm install && npm test
```

The tests write real PNG files and run the built command.

## License

MIT
