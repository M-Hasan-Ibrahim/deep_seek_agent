# Releasing eazen-agent

Releases are **Continuous Delivery**: every change is tested automatically, and a release
happens automatically for a new version, after one manual approval. There are no manual tags.

## One-time setup

1. **npmjs.com:** eazen-agent → Settings → Trusted Publisher → GitHub Actions:

   | Field | Value |
   |---|---|
   | Organization or user | `M-Hasan-Ibrahim` |
   | Repository | `deep_seek_agent` |
   | Workflow filename | `release.yml` |
   | Environment | `npm-publish` |

2. **GitHub:** repository Settings → Environments → New environment `npm-publish`, with
   **Required reviewers** set to yourself.
3. **Optional, after the first automated release works:** npm package Settings → Publishing
   access → "Require two-factor authentication and disallow tokens".

## Every release

1. Bump `version` in `packages/eazen-agent/package.json`, for example `1.0.2`.
2. Add `## 1.0.2` with the changes to `packages/eazen-agent/CHANGELOG.md`.
3. Commit and push to `main`.
4. The **CI** workflow runs the full test matrix on that commit.
5. If CI succeeds, **Release (npm)** starts:
   - **check:** is `eazen-agent@1.0.2` already on npm? If yes, it stops; that is the normal case
     for commits that don't bump the version.
   - **publish:** waits for your approval. In GitHub → Actions → Release (npm), click **Review
     deployments → Approve**. It then validates the package and runs
     `npm publish --provenance` through trusted publishing; no token is stored anywhere.
   - **github-release:** creates the tag `v1.0.2` on the released commit and a GitHub release
     with the changelog notes and the tarball.

If CI fails, nothing is released. A tag is never created for an unpublished version. If a tag
`vX.Y.Z` exists without the npm version, the workflow stops and asks for manual resolution.
