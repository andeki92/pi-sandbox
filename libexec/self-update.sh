#!/usr/bin/env bash
# Pi's self-update command (`PI_SELF_UPDATE_COMMAND` / `selfUpdateCommand`)
# and the managed installer `scripts/pi-bootstrap.sh` runs.
#
# Pi follows upstream: `pi update` passes the release pi.dev offers, and
# `--sync` installs the latest (https://pi.dev/api/latest-version). What this
# wrapper adds over Pi's own updater is the managed launcher it writes at
# ~/.pi/agent/bin/pi, which runs the Gondolin sandbox preflight before Pi;
# Pi's stock launcher would not. Installs use Pi's official release manifests
# (`package.json` + `package-lock.json`) under `~/.pi/agent/install/`.

set -euo pipefail

PI_PACKAGE="@earendil-works/pi-coding-agent"
PI_INSTALLER_API_BASE="${PI_INSTALLER_API_BASE:-https://pi.dev/api/installer/releases}"
PI_LATEST_VERSION_URL="${PI_LATEST_VERSION_URL:-https://pi.dev/api/latest-version}"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
MANAGED_ROOT="$AGENT_DIR/install"
BIN_DIR="${PI_BIN_DIR:-$HOME/.local/bin}"
PI_SANDBOX_ROOT="${PI_SANDBOX_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)}"

FORCE=0
LAUNCHER_ONLY=0
REQUESTED_VERSION=""
OFFERED_VERSION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --sync)
      # Install the latest release (also the default when no version is given).
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --launcher-only)
      # Rewrite the managed launcher for the installed release, and nothing else:
      # never download or install Pi, never touch the bin link (pi-sandbox upgrade).
      LAUNCHER_ONLY=1
      shift
      ;;
    --version)
      REQUESTED_VERSION="${2:-}"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: pi-sandbox update [--sync] [--force] [--version X.Y.Z] [packageName version installSpec]

Installs Pi from its official release lockfile and writes the sandboxed
managed launcher (~/.pi/agent/bin/pi).
- `pi update` invokes it with the release pi.dev offers (selfUpdateCommand).
- `--sync` (scripts/pi-bootstrap.sh) installs the latest release.
- `--version X.Y.Z` installs that exact release (e.g. to roll back).
- `--launcher-only --version X.Y.Z` only rewrites the launcher, for the managed
  release X.Y.Z already installed; it fails rather than install anything.
EOF
      exit 0
      ;;
    *)
      # Arguments from Pi's selfUpdateCommand placeholders: {packageName} {version} {installSpec}
      if [[ -z "$OFFERED_VERSION" && "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
        OFFERED_VERSION="$1"
      fi
      shift
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf 'pi-self-update: required command not found: %s\n' "$1" >&2
    exit 1
  fi
}

require_cmd node
require_cmd npm
require_cmd curl

if ! node -e 'const [maj,min] = process.versions.node.split(".").map(Number); process.exit(maj > 22 || (maj === 22 && min >= 19) ? 0 : 1)'; then
  printf 'pi-self-update: Pi requires Node.js >= 22.19.0 (found %s)\n' "$(node --version)" >&2
  exit 1
fi

if [[ "$LAUNCHER_ONLY" -eq 1 && -z "$REQUESTED_VERSION" ]]; then
  printf 'pi-self-update: --launcher-only needs --version (the installed Pi release)\n' >&2
  exit 2
fi
TARGET_VERSION="${REQUESTED_VERSION:-$OFFERED_VERSION}"
if [[ -z "$TARGET_VERSION" ]]; then
  if ! TARGET_VERSION="$(curl -fsSL --max-time 15 -H 'accept: application/json' "$PI_LATEST_VERSION_URL" |
    node -e '
let raw = "";
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  const data = JSON.parse(raw);
  if (typeof data.version !== "string") throw new Error("no version in response");
  process.stdout.write(data.version.trim());
});
' 2>/dev/null)"; then
    printf 'pi-self-update: could not resolve the latest Pi version from %s\n' "$PI_LATEST_VERSION_URL" >&2
    exit 1
  fi
fi
if [[ ! "$TARGET_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  printf 'pi-self-update: invalid Pi version "%s"\n' "$TARGET_VERSION" >&2
  exit 1
fi

CURRENT_VERSION=""
if [[ -r "$MANAGED_ROOT/current-version" ]]; then
  CURRENT_VERSION="$(tr -d '[:space:]' < "$MANAGED_ROOT/current-version")"
elif command -v pi >/dev/null 2>&1; then
  CURRENT_VERSION="$(pi --version 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
fi

write_managed_launcher() {
  local launcher="$AGENT_DIR/bin/pi"
  local launcher_tmp="$launcher.tmp.$$"
  mkdir -p "$AGENT_DIR/bin"
  cat > "$launcher_tmp" <<'EOF'
#!/bin/sh
case "$0" in
  */*) pi_launcher="$0" ;;
  *) pi_launcher=$(command -v "$0") || exit 127 ;;
esac
while [ -L "$pi_launcher" ]; do
  pi_link=$(readlink "$pi_launcher") || exit 1
  case "$pi_link" in
    /*) pi_launcher="$pi_link" ;;
    *) pi_launcher=${pi_launcher%/*}/$pi_link ;;
  esac
done
# Written by pi-sandbox: the package whose preflight gates every session.
pi_sandbox_root=@PI_SANDBOX_ROOT@
pi_bin_dir=${pi_launcher%/*}
pi_agent_dir=${pi_bin_dir%/*}
pi_current_file=$pi_agent_dir/install/current-version
if ! IFS= read -r pi_current_version < "$pi_current_file"; then
  printf 'Could not read managed Pi version from %s.\n' "$pi_current_file" >&2
  exit 1
fi
pi_release_bin=$pi_agent_dir/install/releases/$pi_current_version/node_modules/.bin/pi
if [ ! -x "$pi_release_bin" ]; then
  printf 'Managed Pi executable is missing: %s\n' "$pi_release_bin" >&2
  exit 1
fi

# Mandatory external sandbox preflight for coding sessions.
# Runs BEFORE exec'ing Pi so a broken/missing Gondolin import or extension
# cannot be swallowed by Pi's extension loader and fall back to host tools.
# Bypassed ONLY for non-session CLI subcommands or explicit `PI_SANDBOX_UNSAFE=1` (`pi-unsafe`).
if [ "${PI_SANDBOX_UNSAFE:-0}" != "1" ]; then
  case "${1:-}" in
    install|remove|uninstall|update|list|config|auth|mcp|-v|--version|-h|--help|--list-models)
      ;;
    *)
      # Stay on the latest pi-sandbox release: at most one check an hour, and a
      # failed check or update carries on with the version installed.
      pi_upgrade=${PI_SANDBOX_ROOT:-$pi_sandbox_root}/libexec/upgrade.mjs
      if [ "${PI_SANDBOX_AUTO_UPGRADE:-1}" != "0" ] && [ -r "$pi_upgrade" ]; then
        pi_upgrade_status=0
        PI_CODING_AGENT_DIR=${PI_CODING_AGENT_DIR:-$pi_agent_dir} node "$pi_upgrade" --if-due || pi_upgrade_status=$?
        case "$pi_upgrade_status" in
          0) ;;
          4) printf '[pi-sandbox] WARN: pi-sandbox is half-updated and needs repair (see above); the preflight decides whether this session can start.\n' >&2 ;;
          5) printf '[pi-sandbox] Not starting while another pi-sandbox update is still installing; try again in a few minutes.\n' >&2
             exit 1 ;;
          *) printf '[pi-sandbox] Continuing with the installed pi-sandbox.\n' >&2 ;;
        esac
      fi
      pi_preflight=${PI_SANDBOX_ROOT:-$pi_sandbox_root}/extensions/sandbox/preflight.mjs
      if [ ! -r "$pi_preflight" ]; then
        printf '[pi-sandbox] FATAL: Mandatory sandbox preflight missing: %s\n' "$pi_preflight" >&2
        printf '[pi-sandbox] Refusing to start Pi with host tools (fail-closed).\n' >&2
        printf '[pi-sandbox] Run pi-sandbox bootstrap, or use pi-unsafe if you explicitly intend to run unsandboxed.\n' >&2
        exit 2
      fi
      PI_CODING_AGENT_DIR=${PI_CODING_AGENT_DIR:-$pi_agent_dir} node "$pi_preflight" "$@" || exit $?
      ;;
  esac
fi

# Node.js installed by the Pi installer is not added to shell profiles, so put
# it on PATH for pi's shebang and child processes, as Pi's stock launcher does.
pi_node_bin=${XDG_DATA_HOME:-$HOME/.local/share}/pi-node/current/bin
if [ -x "$pi_node_bin/node" ]; then
  PATH=$pi_node_bin:$PATH
  export PATH
fi

PI_MANAGED_INSTALL_ROOT=$pi_agent_dir/install
export PI_MANAGED_INSTALL_ROOT
exec "$pi_release_bin" "$@"
EOF
  # Bake this package's root in, shell-quoted (single quotes, embedded ones escaped).
  local quoted_root
  quoted_root="'$(printf '%s' "$PI_SANDBOX_ROOT" | sed "s/'/'\\\\''/g")'"
  ROOT_LITERAL="$quoted_root" perl -0pi -e 's/\@PI_SANDBOX_ROOT\@/$ENV{ROOT_LITERAL}/' "$launcher_tmp"
  chmod 0755 "$launcher_tmp"
  mv -f "$launcher_tmp" "$launcher"
}

MANAGED_RELEASE_BIN="$MANAGED_ROOT/releases/$TARGET_VERSION/node_modules/.bin/pi"

if [[ "$LAUNCHER_ONLY" -eq 1 ]]; then
  if [[ "$CURRENT_VERSION" != "$TARGET_VERSION" || ! -x "$MANAGED_RELEASE_BIN" ]]; then
    printf 'pi-self-update: Pi %s is not the managed release installed under %s; repair it with: pi-sandbox update\n' "$TARGET_VERSION" "$MANAGED_ROOT" >&2
    exit 1
  fi
  write_managed_launcher
  printf 'Sandboxed launcher refreshed for Pi %s.\n' "$TARGET_VERSION"
  exit 0
fi

if [[ "$FORCE" -eq 0 && "$CURRENT_VERSION" == "$TARGET_VERSION" && -x "$MANAGED_RELEASE_BIN" && -L "$BIN_DIR/pi" ]]; then
  # Keep the managed launcher script in sync even when the Pi version itself did not change.
  write_managed_launcher
  printf 'Pi %s is already installed (sandboxed launcher refreshed).\n' "$TARGET_VERSION"
  exit 0
fi

download_artifact() {
  local url="$1" dest="$2" label="$3" status
  status="$(curl -fsSL -w '%{http_code}' -o "$dest" "$url" || true)"
  if [[ "$status" != "200" ]]; then
    rm -f "$dest"
    printf 'pi-self-update: failed to fetch %s from %s (HTTP %s)\n' "$label" "$url" "${status:-err}" >&2
    exit 1
  fi
}

mkdir -p "$MANAGED_ROOT/staging" "$MANAGED_ROOT/releases" "$AGENT_DIR/bin" "$BIN_DIR"

STAGE_DIR="$MANAGED_ROOT/staging/install-$$-$(date +%s)"
trap 'rm -rf "$STAGE_DIR"' EXIT
mkdir -p "$STAGE_DIR"

printf 'Installing Pi %s from official release lockfile...\n' "$TARGET_VERSION"
download_artifact "$PI_INSTALLER_API_BASE/$TARGET_VERSION/package.json" "$STAGE_DIR/package.json" "package.json"
download_artifact "$PI_INSTALLER_API_BASE/$TARGET_VERSION/package-lock.json" "$STAGE_DIR/package-lock.json" "package-lock.json"

# Validate downloaded release artifacts against the target version.
node - "$STAGE_DIR/package.json" "$STAGE_DIR/package-lock.json" "$PI_PACKAGE" "$TARGET_VERSION" <<'NODE'
const fs = require("node:fs");
const [pkgPath, lockPath, piPkg, version] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
const root = lock.packages?.[""];
const piEntry = lock.packages?.[`node_modules/${piPkg}`];
if (pkg.version !== version || pkg.dependencies?.[piPkg] !== version) {
  throw new Error(`package.json does not match ${piPkg}@${version}`);
}
if (lock.lockfileVersion !== 3 || root?.dependencies?.[piPkg] !== version || piEntry?.version !== version) {
  throw new Error(`package-lock.json does not match ${piPkg}@${version}`);
}
NODE

(
  cd "$STAGE_DIR"
  npm ci --ignore-scripts --min-release-age=0 --omit=dev --include=optional --no-fund --no-audit --loglevel=error --progress=false
)

STAGED_BIN="$STAGE_DIR/node_modules/.bin/pi"
if [[ ! -x "$STAGED_BIN" ]]; then
  printf 'pi-self-update: staged Pi binary missing at %s\n' "$STAGED_BIN" >&2
  exit 1
fi

VERIFIED_VERSION="$("$STAGED_BIN" --version | head -n 1 | tr -d '[:space:]')"
if [[ "$VERIFIED_VERSION" != "$TARGET_VERSION" ]]; then
  printf 'pi-self-update: smoke test returned %s, expected %s\n' "$VERIFIED_VERSION" "$TARGET_VERSION" >&2
  exit 1
fi

RELEASE_DIR="$MANAGED_ROOT/releases/$TARGET_VERSION"
if [[ -d "$RELEASE_DIR" ]]; then
  rm -rf "$RELEASE_DIR"
fi
mv "$STAGE_DIR" "$RELEASE_DIR"

# Write managed-install.json marker (compatible with Pi's official installer layout).
MARKER_TMP="$MANAGED_ROOT/managed-install.json.tmp.$$"
node - "$MARKER_TMP" "$BIN_DIR/pi" <<'NODE'
const fs = require("node:fs");
const [markerPath, entryPath] = process.argv.slice(2);
fs.writeFileSync(
  markerPath,
  `${JSON.stringify(
    {
      kind: "pi-managed-install",
      schemaVersion: 1,
      layout: "releases-v1",
      entrypoint: { type: "symlink", path: entryPath },
    },
    null,
    2,
  )}\n`,
);
NODE
mv -f "$MARKER_TMP" "$MANAGED_ROOT/managed-install.json"

# Write managed launcher script at ~/.pi/agent/bin/pi.
write_managed_launcher
LAUNCHER="$AGENT_DIR/bin/pi"

# Activate current version and link ~/.local/bin/pi -> ~/.pi/agent/bin/pi.
CUR_TMP="$MANAGED_ROOT/current-version.tmp.$$"
printf '%s\n' "$TARGET_VERSION" > "$CUR_TMP"
mv -f "$CUR_TMP" "$MANAGED_ROOT/current-version"

if [[ -e "$BIN_DIR/pi" && ! -L "$BIN_DIR/pi" ]]; then
  printf 'pi-self-update: refusing to overwrite non-symlink %s\n' "$BIN_DIR/pi" >&2
  exit 1
fi
ln -sfn "$LAUNCHER" "$BIN_DIR/pi"

printf 'Installed Pi %s at %s\n' "$TARGET_VERSION" "$BIN_DIR/pi"
