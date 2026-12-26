# @uppercut-labs/third-party-notices

Writes the third-party notices file an app ships, from what is really inside the app: the npm packages in its bundle, its Rust crates, and entries you write for programs such as FFmpeg. With `--check` it fails when the committed file is out of date.

## Install

```sh
npm install --save-dev @uppercut-labs/third-party-notices
```

Node 22 or later. It has no dependencies. The Rust part needs `cargo` on the path.

## Use

Put the config beside `package.json` as `notices.config.mjs`:

```js
import { build } from "vite";
import { cratePackages, defineNotices, vitePackages } from "@uppercut-labs/third-party-notices";
import { readFileSync } from "node:fs";

export const notices = defineNotices({
  output: "third-party/THIRD-PARTY-NOTICES.txt",
  title: "Third-party notices",
  intro: "This app carries the packages below.",
  sections: async () => [
    { heading: "In the window", entries: await vitePackages(build, { root: import.meta.dirname }) },
    { heading: "In the recorder", entries: cratePackages({ manifestPath: "recorder/Cargo.toml" }) },
    {
      heading: "Programs",
      body: "ffmpeg is started as a separate program.",
      entries: [
        {
          kind: "written",
          name: "FFmpeg",
          version: "8.0",
          licence: "LGPL-2.1-or-later",
          texts: [{ file: "COPYING.LGPLv2.1", text: readFileSync("third-party/LGPL-2.1.txt", "utf8") }],
        },
      ],
    },
  ],
});
```

Add two scripts, and run `check:notices` with your other checks:

```json
"notices": "third-party-notices",
"check:notices": "third-party-notices --check"
```

```text
third-party/THIRD-PARTY-NOTICES.txt: written, 8 packages
```

After an update of a package, `--check` says what changed and exits 1:

```text
third-party/NOTICES.txt is out of date:
-  thing 1.0.0  MIT
+  thing 2.0.0  MIT
Run third-party-notices without --check to update it.
```

Run it through those scripts. Where the package is not installed, `npx third-party-notices` downloads an unrelated package of that name from npm.

A web page can write its notices in its own build instead, so there is no file to commit:

```js
import { thirdPartyNotices } from "@uppercut-labs/third-party-notices";

export default { plugins: [thirdPartyNotices({ title: "Third-party notices" })] };
```

## Finding what ships

| Function | Finds |
| --- | --- |
| `vitePackages(build, { root, configFile?, mode? })` | What a Vite 6, 7 or 8 build contains, by building it in memory |
| `bundlePackages(root, output)` | What Rollup's or Rolldown's `bundle.generate()` returned |
| `esbuildPackages(root, metafile)` | What esbuild put in its output |
| `installedPackages({ root, names?, followDependencies?, includeOptional? })` | Installed packages and what they depend on, for code no bundler touches |
| `cratePackages({ manifestPath, packageName?, target?, features?, noDefaultFeatures? })` | The crates compiled into a Rust program |

Each returns entries for a section. `renderNotices(document)` and `noticesDifference(current, expected)` do the writing and comparing without the command.

## Exit codes

| Code | Means |
| --- | --- |
| 0 | Written, or up to date |
| 1 | Out of date or not there, or a package has no licence text |
| 2 | Wrong arguments or config, nothing found to list, or a build or `cargo` failed |

## Rules it keeps

- A package with no licence text stops the run, and the file on disk stays as it was. Add the text under `overrides`, by name and exact version, so the next update asks again:
  `overrides: { "precond@0.2.3": { licence: "MIT", text: "Copyright (c) ..." } }`
- An empty licence file, a notice alone, or only the licence of code a package vendors does not count as its licence.
- Every licence and notice file in a package is included, with those of code it vendors. A text that many packages share is printed once, under all their names.
- Web workers, fonts and `@import` in stylesheets count, though bundlers leave their packages out of the page's module list.
- When only a build tool's helper code is in the app, the tool is listed with its own licence, not those of everything it bundles for itself.
- An override that no longer matches anything, or a section that finds no packages, is an error.

## Limits

- A file copied from `public/`, a CDN script or a downloaded model is invisible to a build. Write an entry for it.
- Packages linked from your own workspace count as your code.
- Peer dependencies are found when something imports them, not from the installed list.
- `includeOptional` takes the optional packages installed on this system, which differ between systems. Set it to `false` if the file is checked on another one.
- It collects texts. Whether a licence allows what you do with it is for you to judge.

## Tests

```sh
npm install && npm test
```

Real builds with Vite 6, 7 and 8, Rolldown and esbuild, real `cargo` on local crates, and the built command. Without `cargo` the crate tests are skipped.

## License

MIT
