# Agent instructions

## Every merge to main is a release

`main` is what the plugins install, and `.github/workflows/release.yml` publishes `@codedroid/mcp`
to npm on every merge whose version npm does not have yet. CI (`release-rules` in `ci.yml`) fails a
pull request that changes what ships without a new version. Full procedure: the Release section of
`docs/reference.md`.

Before opening a pull request, and again before pushing to one that is open:

1. If the diff against `origin/main` touches `src/`, `skills/`, `package.json`, `.mcp.json`,
   `mcp_config.json`, or the `.claude-plugin`, `.codex-plugin` or `.antigravity-plugin` manifests,
   the pull request needs a new version. The exception: the user says this pull request is part of a
   change a later one releases. Then add the `no-release` label instead.
2. Fetch and merge `origin/main` first, then pick the version: one patch above the higher of
   `npm view @codedroid/mcp dist-tags.latest` and the version in `origin/main`'s `package.json`.
   Other workspaces release in parallel, so a version picked before the merge may already be taken.
3. Run `node scripts/set-version.mjs <x.y.z>`. It sets the version in every file that names it. Never
   edit version strings by hand. Then run `npm test`.
4. Commit as `Release <x.y.z>: <summary>` and title the pull request the same way.

If another pull request releases that version while yours is open, repeat steps 2-4.
