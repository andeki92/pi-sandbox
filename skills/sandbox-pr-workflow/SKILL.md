---
name: sandbox-pr-workflow
description: Use when cloning a repository, making changes, and opening a pull request from inside the Gondolin sandbox using git and gh.
---

# Sandbox PR Workflow

Follow these steps when shipping changes from inside the sandbox:

1. **Check scope first**: The host must configure authentication and a non-empty combined `[github] allowed_repos` from global `sandbox.toml` and gitignored `sandbox.local.toml`. File-based rules are additive; private rules belong only in the local file. An empty combined list means no GitHub access, including public repositories. Never broaden scope or inspect credentials to work around a denial.
2. **Use gh-first workflows**: Resolve the clone URL through repository-scoped REST with `clone_url=$(gh api repos/<owner>/<repo> --jq .clone_url)` and then `git clone "$clone_url" /tmp/<repo>` (stop if the API lookup fails). Clone under `/tmp`, never into the project: new repositories inside the project can't write their `.git/config` or hooks, which are protected. `gh repo clone` uses GraphQL and is blocked. Use local git for branches, staging, commits, and the Git transport that gh authenticates (for example `git push -u origin <branch>`). gh is the GitHub workflow/authentication interface, not a replacement for the Git implementation; direct Git transport is still subject to the same host-side repository guard.
3. **Keep changes minimal and verified**: Run the repository's own tests and linters inside the VM before committing.
4. **Never inspect or log tokens**: `GH_TOKEN` / `GITHUB_TOKEN` in the VM are host-substituted placeholders; let git and gh use them transparently without printing credentials.
5. **Use repository-scoped REST for PRs**: GraphQL and unscoped repository discovery are blocked. Instead of `gh pr create`, use `gh api --method POST repos/<owner>/<repo>/pulls -f title="..." -f head="<branch>" -f base="main" -f body="..."`. Use `gh api repos/<owner>/<repo>/...` for other GitHub operations.
