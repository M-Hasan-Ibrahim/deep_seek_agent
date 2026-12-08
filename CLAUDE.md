# DeepSeek Agent / Eazen Agent

Windows edition (`deepseek` command + desktop app) and Linux npm package `eazen-agent`
(`packages/eazen-agent`), both built on the pinned OpenCode engine. Public repository; work on `main`.

## Releasing eazen-agent (Continuous Delivery, no manual tags)

1. Bump `version` in `packages/eazen-agent/package.json` and add a matching `## X.Y.Z` section
   to `packages/eazen-agent/CHANGELOG.md`.
2. Commit and push to `main`. Do **not** create or push tags: `.github/workflows/release.yml`
   runs after CI succeeds on `main`, publishes new versions (after the user approves the
   `npm-publish` environment in GitHub) and then creates the `vX.Y.Z` tag and GitHub release.
3. Tell the user to approve the deployment in GitHub → Actions → "Release (npm)".

Never run `npm publish` yourself; publishing goes through the workflow (npm trusted publishing).
Details: `docs/RELEASING.md`.

## Tests

- Plugin unit tests: `node --test tests/plugin.test.mjs`
- Launcher unit tests: `cd packages/eazen-agent && node scripts/sync-shared.mjs && npm test`
- Linux end-to-end (Docker): `packages/eazen-agent/test/run-linux-tests.ps1 -Distros kali`
- Windows regression: `tests/run-tests.ps1`
- Workflows: lint with `rhysd/actionlint` before pushing changes to `.github/workflows`.
