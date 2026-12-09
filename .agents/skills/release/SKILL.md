---
name: release
description: Use when cutting a pi-sandbox release, publishing or managing a version tag, or moving a consumer (such as andeki92/dotfiles' PI_SANDBOX_REF) to a new release. Runs scripts/release.mjs, which refuses unless main is green in CI, verify passes against a real VM, and the version and CHANGELOG are ready. Tags are permanent, so the publish step waits for the owner's go-ahead.
---

# Release pi-sandbox

A release is a `vX.Y.Z` tag on `main` plus a GitHub release. Consumers pin the
tag (`git:github.com/andeki92/pi-sandbox@vX.Y.Z`), so a tag is a promise about
exact code. The repository enforces that: only the owner can create `v*` tags,
and nobody can move or delete one, the owner included. A mistake is fixed by
the next release, never by rewriting a tag.

`scripts/release.mjs` holds every rule that a script can check. Run it; don't
retype its steps by hand.

## Procedure

1. **Pick the version.** Patch (`0.2.1`) for fixes only. Minor (`0.3.0`) for
   anything new, and, while below 1.0, for anything that changes behaviour a
   user relies on: a config key, a default, what the sandbox allows. Name the
   bump and why in one line to the user.

2. **Prepare it** from an up-to-date, clean `main`:

   ```bash
   node scripts/release.mjs prepare X.Y.Z
   ```

   This branches `release/vX.Y.Z`, sets the version in `package.json` and
   `package-lock.json`, and turns the CHANGELOG's `## Unreleased` entries into
   `## [X.Y.Z] - <today>`. It refuses an empty Unreleased section: write the
   entries first, in plain language, one per user-visible change. Push the
   branch and open a pull request titled `chore: release X.Y.Z`. `main` only
   accepts reviewed pull requests with green CI, so the owner merges it.

3. **Tag it** once that pull request has merged:

   ```bash
   git switch main && git pull --ff-only
   node scripts/release.mjs tag X.Y.Z
   ```

   `tag` first runs `check`, which refuses unless all of these hold:
   - `main` is clean and is exactly `origin/main`;
   - the version is newer than every existing tag and isn't taken;
   - `package.json`, `package-lock.json` and the CHANGELOG agree on it;
   - every CI check required by `main`'s ruleset passed on that commit;
   - `pi-sandbox verify` passes here, against a real VM (minutes; it needs
     this machine bootstrapped).

   Then it creates the annotated tag **locally only**.

4. **Stop and ask the owner** before publishing: the tag can't be taken back.
   Show the version, the commit, and the CHANGELOG section. Publish only on an
   explicit yes:

   ```bash
   node scripts/release.mjs publish X.Y.Z
   ```

   It pushes the tag and creates the GitHub release from the CHANGELOG
   section. If the release step fails after the tag went out, run the same
   command again: it sees the tag on origin and creates only the release.

5. **Move consumers on**, each through its own reviewed change. For
   andeki92/dotfiles:
   - set `PI_SANDBOX_REF="vX.Y.Z"` in `scripts/pi-setup.sh`;
   - open a pull request;
   - after it merges, run `scripts/pi-setup.sh` and `pi-sandbox verify` on
     each machine.

## When it refuses

Every refusal exits with code 3 and names the cause. Fix the cause and run the
same command again. Never work around one:
- no `git tag` or `gh release create` by hand;
- no `--no-verify`;
- no releasing from a branch;
- no skipping `verify` because it is slow.

A red CI run or a failing `verify` means the code isn't releasable. Fix it on
`main` through a pull request, then start again from step 3.

## Mistakes

- **Wrong version or wrong content published:** release the next patch with
  the fix and say in its CHANGELOG what it supersedes. Never reuse a version
  number.
- **A local tag made but not published:** `git tag -d vX.Y.Z` removes it.
  Local tags aren't protected, and nothing has seen it.
- **Something unsafe in a published release:** treat it as a security issue.
  Publish a fixed release, open a private security advisory for the affected
  versions (see SECURITY.md), and move consumers off the bad version.

## What this skill will not do

Merge pull requests, push to `main`, or edit the repository's rulesets. Those
belong to the owner.
