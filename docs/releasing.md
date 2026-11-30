# Releasing

Two kinds of release, with one rule between them: **only stable versions are
committed to `main`.**

## Stable

```sh
git switch main && git pull --ff-only
bun run release:patch   # or release:minor / release:major
```

`bumpx` bumps every workspace package, regenerates `CHANGELOG.md`, commits
`chore: release vX.Y.Z`, tags it and pushes both. The tag triggers
`.github/workflows/release.yml`, which compiles the platform binaries, publishes
the platform packages and then `@vuact/rpx`, and creates the GitHub release.

`release:patch` on a prerelease version (`0.12.1-alpha.0`) produces the stable
version (`0.12.1`), so promoting a prerelease needs no manual edit.

## Prerelease

```sh
bun run release:alpha   # or release:beta
```

`scripts/release-prerelease.ts` does the bump on a throwaway branch instead of
on `main`:

1. it refuses to run unless the tree is clean and `main` matches `origin/main`;
2. it creates `prerelease/<preid>-<timestamp>` from `main`;
3. `bumpx` bumps, regenerates the changelog and tags **on that branch**;
4. it pushes the tag, so the tag keeps the commit alive;
5. it returns to `main` and deletes the branch.

`main` never sees the version bump, so its history stays a straight line of
features plus one `chore: release` per shipped stable version.

Prereleases publish under their own dist-tag — `-alpha.N` → `alpha`, any other
prerelease → `next`, stable → `latest` — so `npm i @vuact/rpx` never picks up an
unfinished build.

### Version numbering

The number comes from the tags, not from `main`. `main` always advertises the
last stable version, so bumpx alone would produce the same `0.12.2-alpha.0`
every time; the script reads the highest existing `v<next>-<preid>.N` tag and
tells bumpx to continue after it (`alpha.0` → `alpha.1`).

### Interrupted runs

The tag push is retried with backoff, because a dropped connection must not
abort a release half-way. If a run dies after the tag was created but before it
reached origin, running `bun run release:alpha` again finds that tag and pushes
it instead of cutting a second version. `main` is untouched either way.

## Why the split is enforced

`release.yml` fails the run when the tag and the branch disagree:

- a **stable** tag must point at a commit on `main`;
- a **prerelease** tag must **not** point at a commit on `main`.

That second check is what stops a prerelease bump from being merged back into
`main` by accident, which is how `0.12.1-alpha.0` once ended up advertised in
`main`'s history.

## Notes

- Tags are the record of what shipped. A prerelease tag points at a commit that
  only the tag keeps alive; that is intended.
- Re-pushing a tag is safe: published versions are skipped and the GitHub
  release is updated in place instead of failing.
- The npm publish uses Trusted Publishing (OIDC), so no token is stored.
