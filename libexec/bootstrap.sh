#!/usr/bin/env bash
# pi-sandbox bootstrap: install Pi and this package, write the settings and the
# sandboxed launcher, and build the guest image. Idempotent; safe to re-run.
#
#   --packages FILE   JSON list of extra Pi package specs to pin and install,
#                     e.g. ["npm:pi-subagents@0.90.0"] (or {"packages": [...]})
set -euo pipefail

PI_SANDBOX_ROOT="${PI_SANDBOX_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)}"
export PI_SANDBOX_ROOT
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
BIN_DIR="${PI_BIN_DIR:-$HOME/.local/bin}"
CONFIG_DIR="${PI_SANDBOX_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/pi-sandbox}"
LIBEXEC="$PI_SANDBOX_ROOT/libexec"
export PATH="$BIN_DIR:$PATH"

log()  { printf '[pi-sandbox] %s\n' "$*"; }
warn() { printf '[pi-sandbox] WARN: %s\n' "$*" >&2; }
die()  { printf '[pi-sandbox] ERROR: %s\n' "$*" >&2; exit 1; }

PACKAGES_FILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --packages) PACKAGES_FILE="${2:?--packages needs a file}"; shift 2 ;;
    -h|--help) sed -n '2,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[[ -z "$PACKAGES_FILE" || -r "$PACKAGES_FILE" ]] || die "packages file not readable: $PACKAGES_FILE"

# 1. Prerequisites
for cmd in node npm curl git; do
  command -v "$cmd" >/dev/null 2>&1 || die "required command missing: $cmd"
done
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)' ||
  die "Pi and Gondolin need Node.js >= 22.19.0 (found $(node --version))"

# 2. This package's runtime dependencies (Gondolin + the platform's krun runner)
log "Installing package dependencies..."
(cd "$PI_SANDBOX_ROOT" && npm ci --ignore-scripts --include=optional --no-fund --no-audit --loglevel=error --progress=false)

# 3. The CLI on PATH
mkdir -p "$BIN_DIR"
if [[ -e "$BIN_DIR/pi-sandbox" && ! -L "$BIN_DIR/pi-sandbox" ]]; then
  warn "$BIN_DIR/pi-sandbox exists and is not a symlink; leaving it alone"
else
  ln -sfn "$PI_SANDBOX_ROOT/bin/pi-sandbox" "$BIN_DIR/pi-sandbox"
fi

# 4. Pi itself, plus the launcher that runs this package's preflight
log "Installing the latest Pi..."
"$LIBEXEC/self-update.sh" --sync

# 5. Config: ~/.config/pi-sandbox/, moving files from the old flat layout once
mkdir -p "$CONFIG_DIR"
migrate() { # old new
  local old="$1" new="$2"
  if [[ -f "$old" && ! -L "$old" && ! -e "$new" ]]; then
    mv "$old" "$new" && log "Moved $old -> $new"
  elif [[ -e "$old" && ! -e "$new" ]]; then
    warn "$old is from the old layout; pi-sandbox now reads $new"
  fi
}
LEGACY="${XDG_CONFIG_HOME:-$HOME/.config}"
migrate "$LEGACY/sandbox.toml" "$CONFIG_DIR/sandbox.toml"
migrate "$LEGACY/sandbox.local.toml" "$CONFIG_DIR/sandbox.local.toml"
migrate "$LEGACY/sandbox-gh-token" "$CONFIG_DIR/gh-token"
if [[ ! -e "$CONFIG_DIR/sandbox.toml" ]]; then
  cp "$PI_SANDBOX_ROOT/config/sandbox.toml" "$CONFIG_DIR/sandbox.toml"
  log "Wrote default $CONFIG_DIR/sandbox.toml"
fi

# 6. Pi settings: this package (and any pinned extras) loaded, updates through
# pi-sandbox, project trust asked for. Personal settings are kept as they are.
mkdir -p "$AGENT_DIR"
node - "$AGENT_DIR" "$PI_SANDBOX_ROOT" "$BIN_DIR/pi-sandbox" "$HOME" "$PACKAGES_FILE" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const [agentDir, root, cli, home, packagesFile] = process.argv.slice(2);
const settingsPath = path.join(agentDir, "settings.json");
const settings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, "utf8")) : {};

// How Pi should load this package: as the git source it was installed from, or
// (a development checkout) by its path.
function selfSource() {
  const gitRoot = path.join(fs.realpathSync(agentDir), "git") + path.sep;
  if (root.startsWith(gitRoot)) {
    const repo = root.slice(gitRoot.length).split(path.sep).join("/");
    const git = (args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    let ref;
    try { ref = git(["describe", "--tags", "--exact-match"]); } catch { ref = git(["rev-parse", "HEAD"]); }
    return `git:${repo}@${ref}`;
  }
  const rel = path.relative(home, root);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join("/")}` : root;
}

// Identity: npm by name, git by repo, local by path. Old pi-team-package and
// any other pi-sandbox location count as this package, so only one loads.
function identity(entry) {
  const src = typeof entry === "string" ? entry : entry?.source;
  if (typeof src !== "string") return "";
  const base = src.replace(/\\/g, "/").replace(/\/+$/, "").replace(/@[^/]*$/, "").replace(/\.git$/, "").split("/").pop();
  if (base === "pi-sandbox" || base === "pi-team-package") return "self";
  if (src.startsWith("npm:")) { const r = src.slice(4); const i = r.lastIndexOf("@"); return `npm:${i > 0 ? r.slice(0, i) : r}`; }
  if (src.startsWith("git:")) return src.replace(/@[^/]*$/, "");
  return src;
}

let extras = [];
if (packagesFile) {
  const raw = JSON.parse(fs.readFileSync(packagesFile, "utf8"));
  extras = Array.isArray(raw) ? raw : raw.packages ?? raw.thirdPartyPackages ?? [];
}
const desired = [selfSource(), ...extras];
const desiredIds = new Set(desired.map(identity));
const kept = (Array.isArray(settings.packages) ? settings.packages : []).filter((p) => !desiredIds.has(identity(p)) && identity(p) !== "self");

const merged = {
  ...settings,
  defaultProjectTrust: "ask",
  selfUpdateCommand: [cli, "update", "{packageName}", "{version}", "{installSpec}"],
  packages: [...desired, ...kept],
};
delete merged.enableInstallTelemetry; // removed in Pi 1.7
fs.writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
console.log(`[pi-sandbox] Settings: loading ${desired[0]}${extras.length ? ` + ${extras.length} pinned package(s)` : ""}`);
NODE

# pi-subagents' foreground children skip ambient extensions, so they would run
# unsandboxed; force them into the background, where they load pi-sandbox.
mkdir -p "$AGENT_DIR/extensions/subagent"
node - "$AGENT_DIR/extensions/subagent/config.json" <<'NODE'
const fs = require("node:fs");
const [dest] = process.argv.slice(2);
const existing = fs.existsSync(dest) ? JSON.parse(fs.readFileSync(dest, "utf8")) : {};
fs.writeFileSync(dest, `${JSON.stringify({ ...existing, forceTopLevelAsync: true, asyncByDefault: true }, null, 2)}\n`, { mode: 0o600 });
NODE

# 7. Pinned extras: `pi update --extensions` leaves exact npm pins alone, so
# install each one that is missing or at another version.
if [[ -n "$PACKAGES_FILE" ]]; then
  while IFS= read -r spec; do
    [[ -n "$spec" ]] || continue
    if [[ "$spec" == npm:* ]]; then
      rest="${spec#npm:}"; name="${rest%@*}"; want="${rest##*@}"
      have="$(node -e 'try{process.stdout.write(require(process.argv[1]).version)}catch{}' "$AGENT_DIR/npm/node_modules/$name/package.json")"
      [[ "$have" == "$want" ]] && { log "  ✓ $spec"; continue; }
    fi
    log "  Installing $spec..."
    pi install "$spec"
  done < <(node -e '
    const raw = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    for (const p of Array.isArray(raw) ? raw : raw.packages ?? raw.thirdPartyPackages ?? []) console.log(p);
  ' "$PACKAGES_FILE")
fi

# 8. Guest image (git, gh, ripgrep, jq, node, python3, uv)
if command -v brew >/dev/null 2>&1; then
  # Homebrew's e2fsprogs is keg-only, so mke2fs is never on PATH by itself.
  e2fs_prefix="$(brew --prefix e2fsprogs 2>/dev/null || true)"
  [[ -n "$e2fs_prefix" && -d "$e2fs_prefix/sbin" ]] && export PATH="$e2fs_prefix/sbin:$PATH"
fi
if command -v cpio >/dev/null 2>&1 && command -v lz4 >/dev/null 2>&1 &&
   { command -v mke2fs >/dev/null 2>&1 || command -v mkfs.ext4 >/dev/null 2>&1 || [[ -x /usr/sbin/mke2fs ]]; }; then
  "$LIBEXEC/build-image.sh"
else
  warn "Skipping the guest image (needs cpio, lz4, e2fsprogs); then run: pi-sandbox build-image"
fi

# 9. Hardware virtualization; pi refuses to start without it.
case "$(uname -s)" in
  Darwin)
    if [[ "$(sysctl -n kern.hv_support 2>/dev/null)" == 1 ]]; then
      log "Hypervisor.framework available (krun ready)."
    else
      warn "Hypervisor.framework unavailable (kern.hv_support != 1): pi won't start. In a macOS VM, enable nested virtualization."
    fi
    runner="$PI_SANDBOX_ROOT/node_modules/@earendil-works/gondolin-krun-runner-darwin-$(uname -m)/bin/gondolin-krun-runner"
    if [[ ! -x "$runner" ]]; then
      warn "No krun runner for this Mac (Intel has none): set vmm = \"qemu\" in $CONFIG_DIR/sandbox.local.toml"
    elif ! codesign -d --entitlements - "$runner" 2>/dev/null | grep -q com.apple.security.hypervisor; then
      warn "The krun runner lacks the com.apple.security.hypervisor entitlement, so VMs won't boot."
    fi
    ;;
  Linux)
    me="$(id -un)"
    is_wsl=0
    if [[ -e /proc/sys/fs/binfmt_misc/WSLInterop || -n "${WSL_DISTRO_NAME:-}" ]] || grep -qi microsoft /proc/version 2>/dev/null; then
      is_wsl=1
    fi
    relogin=0
    if [[ -r /dev/kvm && -w /dev/kvm ]]; then
      log "/dev/kvm is readable and writable (krun ready)."
    elif [[ ! -e /dev/kvm ]]; then
      warn "/dev/kvm doesn't exist, so pi won't start."
      if (( is_wsl )); then
        warn "  WSL: remove nestedVirtualization=false from %UserProfile%\\.wslconfig, turn on"
        warn "  virtualization in the firmware, then run 'wsl --shutdown'. Until then: pi-unsafe."
      else
        warn "  Turn on VT-x/AMD-V in the firmware and load kvm_intel or kvm_amd."
      fi
    else
      kvm_group="$(stat -c %G /dev/kvm)"
      if [[ "$kvm_group" == root ]]; then
        warn "/dev/kvm belongs to group root, so no group can grant access: check the udev rules."
      elif id -nG "$me" | tr ' ' '\n' | grep -qx "$kvm_group"; then
        relogin=1
      elif sudo usermod -aG "$kvm_group" "$me"; then
        log "Added $me to $kvm_group, which owns /dev/kvm."
        relogin=1
      else
        warn "Couldn't add $me to $kvm_group. Run: sudo usermod -aG $kvm_group \"\$USER\""
      fi
    fi
    if (( relogin )); then
      warn "Group membership applies to new logins only; this shell still can't open /dev/kvm."
      (( is_wsl )) && warn "  Run 'wsl --shutdown' and open a new terminal" || warn "  Log out and in again"
      warn "  (and restart long-lived parents such as herdr). Meanwhile: sg $kvm_group -c pi"
    fi
    ;;
esac

# The install is whole now: an interrupted automatic update no longer applies.
PI_CODING_AGENT_DIR="$AGENT_DIR" node "$LIBEXEC/upgrade.mjs" --clear-journal ||
  warn "Couldn't clear pi-sandbox's update journal; the next launch may resume an old update."

log "Done: Pi $(pi --version 2>/dev/null || echo '?'), package at $PI_SANDBOX_ROOT"
log "Check it with: pi-sandbox verify"
