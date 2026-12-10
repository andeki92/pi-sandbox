# Changelog

## Unreleased

- The guest image runs `sandboxd` under `tini`, which as PID 1 reaps orphaned processes. `sandboxd` waits only for the processes it starts, so every orphan stayed a zombie until the process table filled and nothing new could start; one `npm test` left about 440 (#15). Existing installs get it with `pi-sandbox build-image --force`; an image without `/sbin/tini` (the `alpine-base` fallback) behaves as before.
- `pi-sandbox verify` checks that 200 orphaned guest processes leave no zombies behind.

## [0.3.0] - 2026-12-09

- Add a `release` skill and `scripts/release.mjs`, with tests: releases come only from a green, verified `main`, and published tags are never moved.
- Run `pi-sandbox verify` in CI against a real VM on Linux.
- Guest `grep` and `find` run the image's ripgrep instead of walking every file through the VM's file API. They honour `.gitignore` as Pi's host tools do and skip `.git`, so a search no longer reads gitignored trees such as worktrees or build output (#6). Guest `grep`, like the host's, searches `node_modules` when `.gitignore` does not exclude it, which the old walk always skipped; `find` still leaves `node_modules` out, as Pi asks of every custom find.
- Guest `find` prints paths relative to the search directory; it printed them as `../../workspace/...` before.
- On an image without ripgrep (the `alpine-base` fallback), guest `grep` and `find` fail with an error naming `pi-sandbox build-image --force` instead of walking the tree.
- `pi-sandbox verify` checks that guest `grep` and `find` return nothing from a large gitignored directory, finish within 30 s, and run the image's ripgrep even when a host command is named `rg`.

## [0.2.0] - 2026-12-09

Moved out of andeki92/dotfiles into its own repository (history kept).

### Added
- `pi-sandbox` CLI: `bootstrap`, `update`, `build-image`, `check`, `verify`, `usage`.
- Default-deny host tools: `[tools]` allow/ask/deny (deny > ask > allow), unlisted tools hidden and blocked, nested `codemode`/`tool_search` calls included.
- Write-protected workspace paths: `.git` hooks/config and `.git` itself, editor tasks, agent config, `mise.toml`, shell startup files, top-level `HEAD`; `[workspace] protect` for more.
- Host-command bridge: `[host_commands.<name>]` runs a configured host binary from the VM without its credentials entering the VM.
- One credential-path list for the workspace guard and skill mounts (cloud, forge, registry, signing credentials, pi-sandbox's own token).
- macOS on Apple Silicon: Hypervisor.framework replaces the `/dev/kvm` check; `/Volumes` and `~/Library` are refused.
- Typecheck (`npm run typecheck`) and an end-to-end tool-policy check with a scripted model.

### Changed
- Pi is no longer pinned: `pi update` and `bootstrap` install the latest release through `pi-sandbox update`, which keeps the launcher's preflight.
- Config moved to `~/.config/pi-sandbox/` (`sandbox.toml`, `sandbox.local.toml`, `gh-token`); bootstrap migrates the old flat files.
- Unknown keys in `sandbox.toml` fail closed instead of being ignored.
- The launcher bakes in the package root instead of searching for it; `git:` package sources are recognised.
- The policy split into one module per concern; built-in tools register through Pi's tool definitions (keeping their renderers).

### Removed
- Personal defaults (`AGENTS.md`, `codemode`, `/diff-review`, third-party package pins, herdr integration) — `bootstrap --packages` takes pins from the caller.

## 0.1.x (in andeki92/dotfiles)

- Deny GitHub repository access by default, including public repositories; enforce local repository rules across Git, REST, raw files, and archives. Block unscoped discovery, GraphQL, and opaque object URLs; remove GitLab from default egress.
- Use gh-first GitHub workflows with repository-scoped REST PR creation, retaining gh-authenticated Git transport and local Git operations. Keep organization scopes in gitignored sandbox.local.toml.
- Aggregate and deduplicate global and local repository allowlists; explicitly permit the dotfiles repository in global config while keeping private organization rules local. An empty combined list still denies all access; the environment override remains a full replacement.
- Bump the managed Pi pin to 1.7.0 and remove the obsolete install telemetry setting from both fresh and existing bootstrap settings.
- Stop pinning Pi itself: `pi-self-update` installs the release `pi update` offers (or the latest, with `--sync`) and keeps writing the sandbox-preflight launcher; `piVersion` is gone from `pi-pin.json`. Third-party packages stay pinned.
- Support macOS on Apple Silicon: Hypervisor.framework (`kern.hv_support`) replaces the `/dev/kvm` check, and the workspace guard also refuses `/Volumes` and `~/Library`.

## [0.1.0] - 2026-11-25

### Added
- Fail-closed Gondolin micro-VM sandbox extension (`extensions/gondolin-sandbox/`) with strict env allowlist and default-deny HTTP(S) egress allowlist.
- Metadata-only local JSONL usage insights extension (`extensions/usage-insights/`) with versioned schema (`v1`) and OTLP sink seam.
- Sandbox PR workflow skill (`skills/sandbox-pr-workflow/`) and diff review prompt (`prompts/diff-review.md`).
- Team templates (`templates/AGENTS.md`, `templates/settings.template.json`, `templates/subagents.config.json`).
