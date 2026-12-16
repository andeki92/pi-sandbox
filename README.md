# pi-sandbox

Run the [Pi coding agent](https://pi.dev)'s tools inside a [Gondolin](https://github.com/earendil-works/gondolin) micro-VM, fail-closed:

- **File and shell tools run in a Linux VM** that sees only the current project, a scrubbed environment and an allowlisted network.
- **Host-side tools are default-deny.** Any tool not routed into the VM (extension tools, MCP tools, Pi's `powershell`) is blocked unless you allow it, or asks first.
- **The host's code-execution paths are write-protected.** The VM can read but not change git hooks and config, editor tasks, agent config or shell startup files, so it can't plant code your host runs later.
- **Credentials stay on the host.** The VM gets a random placeholder; the host swaps in the real GitHub token only for repositories you allow. Gateways such as a forge CLI can be bridged in without their token entering the VM.
- **Fail-closed.** If the VM, its image, its config or the extension can't load, Pi refuses to start rather than falling back to host tools.

Runs on Linux x86_64 and WSL2 (KVM) and on Apple Silicon Macs (Hypervisor.framework), with krun and no QEMU needed.

## How it works

Pi itself stays on the host: your terminal, provider logins, sessions and extensions. The `sandbox` extension re-registers Pi's built-in `read`, `write`, `edit`, `bash`, `grep`, `find` and `ls` tools and `!` commands under the same names. Each call then executes in the VM instead, with the project mounted at `/workspace`. `grep` and `find` run ripgrep from `/usr/bin/rg` in the guest image, so they honour `.gitignore` as on the host. The `pi-sandbox` image provides it; a custom image needs it at that path. The guest's git also honours your global gitignore. At VM start the host's `core.excludesFile` (or git's default, `~/.config/git/ignore`) is copied into the guest, mounted read-only at `/tmp/pi-sandbox-git/ignore`, and set as the guest's `core.excludesFile`, so `git add -A` there leaves out what the host leaves out. None of the rest of your git config goes with it. A file in or reached through a credential store is refused, and so is a setting made inside the project. Everything else goes through one gate:

| Layer | What it enforces |
|---|---|
| Launcher (`~/.pi/agent/bin/pi`) | Runs `preflight.mjs` before Pi starts and refuses to start on any problem. Only `pi-unsafe` (`PI_SANDBOX_UNSAFE=1`) skips it |
| Tool gate (`tool_call`) | Host-side tools: deny, then ask, then allow, with anything unlisted denied. Covers calls nested in `codemode` and `tool_search` |
| Workspace mount | Read-write, except the protected paths. Refused outright from `$HOME`, `/`, host drives, or anything overlapping a credential store |
| Network (host-side HTTP hooks) | Allowlisted hosts only, internal ranges blocked, synthetic DNS, no WebSockets or raw TCP/UDP. GitHub limited to `allowed_repos`; GraphQL blocked |
| Environment | A fixed allowlist (`HOME`, `PATH`, `TERM`, locale), never the host's. `GH_TOKEN` is a placeholder |

This is tool isolation, not process isolation: Pi and its extensions run on the host with your permissions, and the tool gate is what keeps their tools in check. See [What it doesn't protect](#what-it-doesnt-protect).

## Install

Needs Node.js ≥ 22.19, `git`, `curl`, and for the guest image `e2fsprogs`, `lz4` and `cpio`:

- **macOS:** `brew install e2fsprogs lz4` (`cpio` ships with macOS).
- **Debian/Ubuntu:** `apt install e2fsprogs lz4 cpio`.

Linux needs read-write `/dev/kvm`; the bootstrap adds you to its group.

`pi-sandbox verify` runs the unit tests, which need ripgrep (`rg`) on your machine's `PATH`, not only in the guest image.

```bash
git clone https://github.com/andeki92/pi-sandbox ~/.pi/agent/git/github.com/andeki92/pi-sandbox
~/.pi/agent/git/github.com/andeki92/pi-sandbox/bin/pi-sandbox bootstrap
pi-sandbox verify
```

`bootstrap` is idempotent. It:
- installs the package's dependencies and puts `pi-sandbox` in `~/.local/bin`;
- installs the latest Pi from its official release lockfile and writes the launcher;
- creates `~/.config/pi-sandbox/sandbox.toml` if missing;
- sets `defaultProjectTrust: "ask"` and routes `pi update` through `pi-sandbox update`;
- registers itself in Pi's settings as `git:github.com/andeki92/pi-sandbox@<tag>`, so Pi keeps it at that ref;
- builds the `pi-sandbox:latest` guest image (Alpine with git, gh, ripgrep, jq, node, python3, uv, and tini as PID 1 to reap orphaned processes).

`--packages FILE` also pins and installs extra Pi packages from a JSON list.

From a clone anywhere else (for development), `bin/pi-sandbox bootstrap` registers that checkout by path instead.

### Updates

Installed this way, pi-sandbox keeps itself on its latest release. Before a session starts, the `pi` launcher asks GitHub for the latest release, at most once an hour. If it's newer than the installed version, the launcher installs it, then starts the session:

- **Which release:** GitHub's latest, never a draft or a prerelease. Its tag must be annotated, on `main`, and name the version `package.json` gives at that tag. Anything else is refused and the installed version stays.
- **What happens:** the checkout moves to the tag and Pi's settings point at it. Then the dependencies are installed (the old ones kept aside), the launcher is refreshed, and the preflight runs. The guest image is rebuilt when its recipe (`image/`, and the [`[image] packages`](#image-packages) the config adds) differs from the one it was built from, which takes a few minutes. An image named by `PI_SANDBOX_IMAGE` or `[vm] image`, other than `pi-sandbox:latest`, is never rebuilt.
- **When something fails:** a failed step tries to restore the previous version, with the dependencies it had. An update cut short (a crash, a closed terminal) is carried on by the next launch. If restoring fails too, `pi-sandbox upgrade` exits 4, the launcher says so, and the next launch tries again; `pi-sandbox bootstrap` repairs it at once. A launch that has waited 15 minutes for another update still running doesn't start. Without network, the session starts on the installed version with a warning, and the check is tried again after ten minutes.
- **Where it keeps its state:** `~/.pi/agent/pi-sandbox/`, which the sandbox never mounts, so nothing in a guest can steer an update. One lock serialises updates, so a launch waits out one in progress.
- **Doing it by hand:** `pi-sandbox upgrade` updates now. `pi-sandbox upgrade --check` only reports. `PI_SANDBOX_AUTO_UPGRADE=0` turns the launcher's check off.

A development checkout is never upgraded. An install made before updates existed moves onto the first release that has them by hand, once: check out that tag in `~/.pi/agent/git/github.com/andeki92/pi-sandbox` and run `bin/pi-sandbox bootstrap` there.

## Commands

| Command | |
|---|---|
| `pi-sandbox bootstrap [--packages FILE]` | Set everything up (re-run after moving or updating the package) |
| `pi-sandbox update [--version X.Y.Z]` | Install the latest (or a given) Pi; `pi update` calls this |
| `pi-sandbox upgrade [--check]` | Install the latest pi-sandbox release now (the launcher does this hourly); `--check` only reports |
| `pi-sandbox build-image [--force]` | Build the guest image |
| `pi-sandbox check` | Run the launch preflight in the current directory |
| `pi-sandbox verify` | End-to-end checks against a real VM, about 50 of them, with decoy credentials |
| `pi-sandbox usage [--days N] [--json]` | Summarise the local usage log |

`pi-unsafe`, an alias you define, runs Pi with `PI_SANDBOX_UNSAFE=1`: no VM, and the footer says so.

## Configuration

`~/.config/pi-sandbox/sandbox.toml`, plus `sandbox.local.toml` next to it for machine-local or private settings. Lists combine across the two files; scalars in the local file win. Unknown sections or keys are errors, not silently ignored. [`config/sandbox.toml`](config/sandbox.toml) documents every key; the highlights:

```toml
[github]
allowed_repos = ["me/dotfiles", "my-org/*"]   # empty = no GitHub access at all
use_host_auth = true                           # or token_file / PI_SANDBOX_GH_TOKEN

[network]
extra_allowed_hosts = ["registry.internal.example"]

[tools]
allow = ["todo", "subagent*"]                  # host tools that may run
ask = ["web_search", "fetch_content"]          # prompt each call (blocked without a UI)
deny = ["mcp__*"]                              # wins over ask and allow

[workspace]
protect = ["Makefile"]                         # more read-only paths

[image]
packages = ["shellcheck", "lefthook@edge/testing"]   # baked into the guest image

[host_commands.mytool]                         # run a host binary from the VM
path = "~/.local/bin/mytool"
subcommands = ["status", "open"]
```

The `/sandbox` command in Pi shows the active policy.

### Tools

Pi's file and shell tools and the `codemode`/`tool_search` meta-tools are always allowed. Codemode scripts run in QuickJS with no file system or network, and each tool they call is gated again. Every other tool runs on the host, so `[tools]` decides:

- **Order:** `deny`, then `ask`, then `allow`; the first list with a match wins. Names match exactly, or with `*` globs.
- **Unlisted tools:** denied, and hidden from the model.
- **`ask`:** offers *Allow once*, *Allow for this session* or *Deny*.
- **`allow = ["*"]`:** refused, since it would switch the gate off.

### Protected paths

The VM can read but not create, change, move or delete these (`EACCES`):
- `.git/hooks` and `.git/config`, and `.git` itself, in any repository in the project, submodules included;
- top-level `.vscode`, `.idea`, `.pi`, `.claude`, `.codex`, `.cursor` and `.agents`;
- top-level `HEAD` (the bare-repository trick), `.gitconfig`, `.mcp.json`, `mise.toml`, `.mise.toml` and shell startup files;
- anything in `[workspace] protect`.

`git commit`, branches and the rest of `.git` work as usual. Two consequences:
- **No new repositories inside the project.** `git init` or `git clone` there fails (clone under `/tmp`).
- **Deletion isn't prevented.** The VM can still delete or rewrite every other file, git history included. Push what matters, or protect `.git/objects` and `.git/refs` (commits in the VM then fail).

The list follows Claude Code's sandbox; Codex instead makes all of `.git` read-only.

### Image packages

`[image] packages` adds Alpine packages to the managed `pi-sandbox:latest` image, for the tools a project's own checks need in the guest: linters, git hooks, secret scanners. The guest's root filesystem is read-only, so they can't be installed in a session.

- **From the release:** a plain name (`"shellcheck"`) comes from the image's Alpine release, `main` or `community`, with its dependencies.
- **From edge:** `"lefthook@edge/testing"` (or `@edge/main`, `@edge/community`) is for a package only Alpine's edge has. Its `.apk` is downloaded and copied into the image, and its dependencies come from the release; one that needs libraries the release doesn't provide is refused. Best for self-contained binaries, such as Go tools.
- **Fails closed:** a name that isn't in the index, or a download whose size doesn't match it, stops the build; nothing is silently left out.
- **Rebuilds:** the list is part of the image recipe, so changing it rebuilds the image at the next hourly check, or now with `pi-sandbox upgrade` (or `pi-sandbox build-image --force`). A custom `[vm] image` is left alone.
- **One image per machine:** `pi-sandbox:latest` holds the packages of the config it was last built with. Configs that differ in `[image] packages` (another `PI_SANDBOX_CONFIG`, say) share it, so the last one to rebuild wins. Give such a setup its own image, built with `pi-sandbox build-image --tag`, and name it in its `[vm] image`.

### Host commands

`[host_commands.<name>]` puts a shim at `/usr/local/bin/<name>` in the VM. Running it sends argv, cwd and stdin to the host, which runs the configured binary in the matching project directory. It only runs from inside the project, guest paths in arguments become host paths, and the environment is just `PATH`, `HOME`, `USER`, `LANG` and `TMPDIR`. The request is answered by the host's own HTTP hook, so it never leaves the machine.

This is meant for gateways that keep their own credentials and policy, such as a forge CLI with its token in the Keychain. The binary is trusted with whatever the agent asks of it, so limit `subcommands` to what the agent should do.

### Environment overrides

For one-off runs:
- **GitHub:** `PI_SANDBOX_GH_TOKEN`, `PI_SANDBOX_GH_USE_HOST_AUTH`, `PI_SANDBOX_GH_ALLOWED_REPOS` (which replaces the file lists; empty revokes all).
- **Network:** `PI_SANDBOX_EXTRA_ALLOWED_HOSTS`.
- **VM:** `PI_SANDBOX_IMAGE`, `PI_SANDBOX_VMM`, `PI_SANDBOX_ROOTFS`.
- **Config location:** `PI_SANDBOX_CONFIG` (a file) and `PI_SANDBOX_CONFIG_DIR`.

## What it doesn't protect

- **Pi and extensions on the host.** Pi, its provider logins (`~/.pi/agent/auth.json`), sessions and every extension's code run as you. The tool gate covers the *tools* extensions register, not code they run on their own (event handlers, background work), nor MCP servers' processes. Review packages before installing them.
- **Allowed host tools and host commands.** Whatever you `allow`, approve under `ask`, or bridge with `[host_commands]` runs with your permissions and network.
- **The project's contents.** The VM can change any unprotected file, and the next build, test or `npm install` you run on the host executes that code. Review the diff like an untrusted pull request.
- **Exfiltration through allowed hosts.** Package registries and allowed GitHub repositories can receive data.
- **Subagents.** `pi-subagents` foreground children don't load extensions, so they're blocked; background children load pi-sandbox unless an agent definition sets `extensions: []`.

For full process isolation (extensions, MCP, hooks), run Pi entirely inside a VM or container ([Pi's containerization guide](https://pi.dev/docs/latest/containerization)).

## Usage log

At the end of each session, `extensions/usage-insights` appends one metadata-only event to `${XDG_STATE_HOME:-~/.local/state}/pi/usage.jsonl` (mode 0600). The event records models, token counts, cost, tool call counts, extension and skill names, and whether the sandbox was active. It never records prompts, outputs, file contents, commands or paths. `pi-sandbox usage` summarises it.

## Development

`npm test` needs ripgrep (`rg`) on `PATH`: the guest search tests run it in place of the image's.

```bash
npm ci && npm test && npm run typecheck
bin/pi-sandbox bootstrap   # point Pi at this checkout
bin/pi-sandbox verify
```

Layout:
- `extensions/sandbox/`, one module per concern: `config`, `egress`, `github`, `env`, `mounts`, `backend`, `tools`, `protect`, `bridge`, `guest-ops`;
- `libexec/`: the CLI's scripts;
- `image/`: the guest image;
- `test/`: verify's fixtures.

## License

MIT
