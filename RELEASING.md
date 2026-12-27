# Releasing

Every package is versioned and published on its own. A release only goes out after the release gate passes on the source tree, the git history and the exact tarball that will be uploaded.

## The release gate

```bash
python tools/release_gate.py --artifact <the packed tarball>
```

- The gate runs [`uppercut-publish-scan`](https://github.com/uppercut-labs/py-kit/tree/main/packages/uppercut-publish-scan) and `gitleaks`. They look at every file of any size, at every commit, and at the files inside the artifact.
- The gate needs [`uv`](https://docs.astral.sh/uv/), `gitleaks` on `PATH` or in `GITLEAKS`, and `RELEASE_GATE_DENYLIST` (a private file of strings that must never ship, kept outside this repo).
- The gate also needs `RELEASE_GATE_ALLOWED_EMAILS`, a comma-separated list of the commit author and committer emails it accepts. Any other address in the history fails the gate. For this repository: `packages@uppercut-labs.com` (the commit identity), the maintainer's GitHub `users.noreply.github.com` address, and `noreply@github.com` (the committer GitHub records on merged pull requests).
- Exit code 0 is the only passing result.

## Release a package

`node tools/release.mjs` does the whole npm release. It needs `gh` signed in with write access to this repository, and everything the gate needs. It needs no npm token.

1. Bump `version` in `packages/<name>/package.json`, run `npm install`, and note the change in the package README if behavior changed. Merge that to `main`.
2. From a clean checkout of `main`:

   ```bash
   npm ci
   node tools/release.mjs <name> [<name> ...]
   ```

   For each package it runs the checks, packs the tarball, runs the gate on it and creates the GitHub release `<name>@<version>` with the tarball attached. Publishing that release starts the `Publish to npm` workflow, which uploads the attached tarball through npm [trusted publishing](https://docs.npmjs.com/trusted-publishers). Nobody approves the upload. The command finishes when npm serves the same bytes the gate accepted.

If the upload fails, fix the cause and re-run the failed `Publish to npm` run. Running it again is safe: a version that is already on npm is skipped. A fix to an older line (for example 1.2.4 when 1.3.0 is the latest) goes to the dist-tag `line-1.2` instead of `latest`.

The workflow must stay named `publish.yml`, because npm accepts uploads only from that file in this repository. It uploads and does nothing else. Builds and tests run before the release, not in the workflow.

### A new package

npm accepts a trusted publisher only for a package that already exists, and adding one needs a two-factor check by the account owner, once per package name. The rule expires unless a version is published through it within 2 days, so prepare the release first with `node tools/release.mjs <name> --draft`, and publish the draft once the rule exists.

## After every release

Refresh the kits catalog. The release is not finished until this pull request is open. After the tag is pushed and the registry upload is done (or queued), clone the site repository that builds kits.uppercut-labs.com into a new folder, so the kit checkouts are fresh, and run this from its root:

```sh
npm ci
git switch -c kits-catalog-<name>-<version>
node --import tsx scripts/refresh-kits-catalog.ts --kits ../kits
git add content/kits/catalog.json
git commit -m "Refresh the kits catalog for <name> <version>"
git push origin HEAD
gh pr create --fill
```

The script clones the five kits into `../kits`, reads each package's manifest, npm, PyPI and the release tags, and rewrites `content/kits/catalog.json`. Open the pull request even if the upload is only queued: the catalog then shows the tag install line, and a second refresh after the upload moves it to the registry. `node --import tsx scripts/refresh-kits-catalog.ts --kits ../kits --check` exits 1 when the snapshot and the sources still differ.
