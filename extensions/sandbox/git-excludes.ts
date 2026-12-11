// The host's global gitignore, for the guest's git (#4).
//
// Without it, files the host ignores everywhere (.DS_Store, __pycache__/) show
// up as untracked in the guest, and `git add -A` there commits them. Only the
// ignore patterns cross over: the file is copied into a fresh host directory,
// mounted read-only at GUEST_GIT_EXCLUDES_DIR, and the guest's global git
// config points core.excludesFile at it. The rest of the host's git config
// stays on the host.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { overlappingCredentialPath } from "./mounts.ts";

export const GUEST_GIT_EXCLUDES_DIR = "/tmp/pi-sandbox-git";
export const GUEST_GIT_EXCLUDES_FILE = `${GUEST_GIT_EXCLUDES_DIR}/ignore`;
const MAX_BYTES = 1024 * 1024;

/**
 * Where the host's git reads its global excludes: core.excludesFile from the
 * global config (includes followed, ~ expanded), else git's default,
 * $XDG_CONFIG_HOME/git/ignore or ~/.config/git/ignore. Never repository config,
 * so the workspace can't choose which host file is copied.
 */
export function hostExcludesPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const home = env.HOME || os.homedir();
	let configured = "";
	try {
		configured = execFileSync("git", ["config", "--global", "--includes", "--type=path", "--get", "core.excludesFile"], {
			cwd: home,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		}).trim();
	} catch {
		// Unset (exit 1), or no git on the host: git's default below.
	}
	if (configured) return path.isAbsolute(configured) ? configured : undefined;
	const xdg = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config");
	return path.join(xdg, "git", "ignore");
}

export interface StagedExcludes {
	/** Host directory holding the copy as `ignore`, to mount read-only at GUEST_GIT_EXCLUDES_DIR. */
	dir?: string;
	/** The host file it was copied from. */
	source?: string;
	/** Why a global gitignore the host has was left out. */
	warning?: string;
}

/**
 * Copies the host's global gitignore into a fresh directory for the guest. No
 * file is no copy and no warning; a file that is not a small regular file, or
 * that is in or reached through a credential path, is refused with a warning.
 */
export function stageHostExcludes(env: NodeJS.ProcessEnv = process.env): StagedExcludes {
	const source = hostExcludesPath(env);
	if (!source) return {};
	let real: string;
	try {
		real = fs.realpathSync(source);
	} catch {
		return {};
	}
	const home = path.resolve(env.HOME || os.homedir());
	const realHome = fs.existsSync(home) ? fs.realpathSync(home) : home;
	const cred = overlappingCredentialPath(path.resolve(source), home) ?? overlappingCredentialPath(real, realHome);
	if (cred) {
		return { warning: `global gitignore ${source} not given to the guest: it is in the credential path ${cred}` };
	}
	const stat = fs.statSync(real);
	if (!stat.isFile()) return { warning: `global gitignore ${source} not given to the guest: not a regular file` };
	if (stat.size > MAX_BYTES) {
		return { warning: `global gitignore ${source} not given to the guest: larger than ${MAX_BYTES} bytes` };
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sandbox-git-"));
	fs.writeFileSync(path.join(dir, "ignore"), fs.readFileSync(real), { mode: 0o444 });
	return { dir, source };
}
