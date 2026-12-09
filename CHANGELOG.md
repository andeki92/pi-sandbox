# Changelog

## [0.1.0] - 2026-11-25

### Added
- Fail-closed Gondolin micro-VM sandbox extension (`extensions/gondolin-sandbox/`) with strict env allowlist and default-deny HTTP(S) egress allowlist.
- Metadata-only local JSONL usage insights extension (`extensions/usage-insights/`) with versioned schema (`v1`) and OTLP sink seam.
- Sandbox PR workflow skill (`skills/sandbox-pr-workflow/`) and diff review prompt (`prompts/diff-review.md`).
- Team templates (`templates/AGENTS.md`, `templates/settings.template.json`, `templates/subagents.config.json`).

## Unreleased

- Deny GitHub repository access by default, including public repositories; enforce local repository rules across Git, REST, raw files, and archives. Block unscoped discovery, GraphQL, and opaque object URLs; remove GitLab from default egress.
- Use gh-first GitHub workflows with repository-scoped REST PR creation, retaining gh-authenticated Git transport and local Git operations. Keep organization scopes in gitignored sandbox.local.toml.
- Aggregate and deduplicate global and local repository allowlists; explicitly permit the dotfiles repository in global config while keeping private organization rules local. An empty combined list still denies all access; the environment override remains a full replacement.
- Bump the managed Pi pin to 1.7.0 and remove the obsolete install telemetry setting from both fresh and existing bootstrap settings.
- Stop pinning Pi itself: `pi-self-update` installs the release `pi update` offers (or the latest, with `--sync`) and keeps writing the sandbox-preflight launcher; `piVersion` is gone from `pi-pin.json`. Third-party packages stay pinned.
- Support macOS on Apple Silicon: Hypervisor.framework (`kern.hv_support`) replaces the `/dev/kvm` check, and the workspace guard also refuses `/Volumes` and `~/Library`.
