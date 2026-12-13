// The host's global gitignore, for the guest's git (#4).
//
// Without it, files the host ignores everywhere (.DS_Store, __pycache__/) show
// up as untracked in the guest, and `git add -A` there commits them. Only the
// ignore patterns cross over: the file is copied into a fresh host directory,
// mounted read-only at GUEST_GIT_EXCLUDES_DIR, and the guest's global git
// config points core.excludesFile at it. The rest of the host's git config
// stays on the host.
//
// The copy is a read of a host file into the guest, so the guest must never be
// able to choose which file, and the file must never be a credential: every
// path on the way to it is checked, symlinks resolved, and the checks hold for
// the file descriptor the bytes are read from.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHomePath, sandboxConfigDir } from "./config.ts";
import { CREDENTIAL_PATHS, isInsideHostPath } from "./mounts.ts";

export const GUEST_GIT_EXCLUDES_DIR = "/tmp/pi-sandbox-git";
export const GUEST_GIT_EXCLUDES_FILE = `${GUEST_GIT_EXCLUDES_DIR}/ignore`;
const MAX_BYTES = 1024 * 1024;

/**
 * The guest command that points its git at the copy. By absolute path: a
 * [host_commands.git] shim sits ahead of /usr/bin on the guest PATH.
 */
/**
 * pi-sandbox's own credential locations, wherever they are: its config dir, the
 * token file auth reads (token_file, else gh-token in the config dir), and gh's
 * relocated config dir. Each is resolved when checked, so a symlinked token
 * file protects its target.
 */
export function hostCredentialPaths(env: NodeJS.ProcessEnv, github: { tokenFile?: string }): string[] {
	const configDir = sandboxConfigDir(env);
	return [
		configDir,
		github.tokenFile ? expandHomePath(github.tokenFile, env.HOME || os.homedir()) : path.join(configDir, "gh-token"),
		...(env.GH_CONFIG_DIR ? [path.resolve(env.GH_CONFIG_DIR)] : []),
	];
}

export function guestGitConfigArgv(): string[] {
	return ["/usr/bin/git", "config", "--global", "core.excludesFile", GUEST_GIT_EXCLUDES_FILE];
}
const MAX_SYMLINK_HOPS = 40;
/** Room for any real global config; past it, listing fails and the copy is refused. */
const GIT_OUTPUT_MAX = 64 * 1024 * 1024;

export interface ExcludesSource {
	/** The host file git reads its global excludes from. */
	file: string;
	/** The config file that set core.excludesFile; absent for git's default path. */
	origin?: string;
	/** Every config file the global config is read from, includes and include targets too; null when they couldn't be listed. */
	configFiles?: string[] | null;
}

/** The files global config is read from: each entry's origin, and every include target; null if git can't list them. */
function globalConfigFiles(env: NodeJS.ProcessEnv, cwd: string): string[] | null {
	let out = "";
	try {
		out = execFileSync("git", ["config", "--global", "--includes", "--show-origin", "--null", "--list"], {
			cwd,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
			maxBuffer: GIT_OUTPUT_MAX,
		});
	} catch {
		return null;
	}
	const files = new Set<string>();
	const fields = out.split("\0");
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const origin = path.resolve(cwd, fields[i].replace(/^file:/, ""));
		files.add(origin);
		const nl = fields[i + 1].indexOf("\n");
		const key = fields[i + 1].slice(0, nl).toLowerCase();
		if (nl > 0 && /^include(if\..*)?\.path$/.test(key)) {
			files.add(path.resolve(path.dirname(origin), expandTilde(fields[i + 1].slice(nl + 1), env)));
		}
	}
	return [...files];
}

function expandTilde(p: string, env: NodeJS.ProcessEnv): string {
	return p === "~" || p.startsWith("~/") ? path.join(env.HOME || os.homedir(), p.slice(1)) : p;
}

/**
 * Where the host's git reads its global excludes for the project: core.excludesFile
 * from the global config (includes followed, includeIf evaluated for the project,
 * ~ expanded; a relative path is the project's, as git reads it there), else git's
 * default, $XDG_CONFIG_HOME/git/ignore or ~/.config/git/ignore. Never repository
 * config, so the repository can't choose which host file is copied.
 */
export function hostExcludesPath(env: NodeJS.ProcessEnv = process.env, projectDir?: string): ExcludesSource | undefined {
	const home = env.HOME || os.homedir();
	// git reports a relative origin (a relative GIT_CONFIG_GLOBAL, say) against the directory it runs in.
	const cwd = projectDir && fs.existsSync(projectDir) ? projectDir : home;
	let out = "";
	try {
		out = execFileSync(
			"git",
			["config", "--global", "--includes", "--show-origin", "--null", "--type=path", "--get", "core.excludesFile"],
			{
				cwd,
				env,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 2000,
				maxBuffer: GIT_OUTPUT_MAX,
			},
		);
	} catch {
		// Unset (exit 1), or no git on the host: git's default below.
	}
	if (out) {
		const [origin = "", value = ""] = out.split("\0");
		if (!value) return undefined;
		const file = path.isAbsolute(value) ? value : projectDir ? path.resolve(projectDir, value) : undefined;
		if (!file) return undefined;
		return { file, origin: path.resolve(cwd, origin.replace(/^file:/, "")), configFiles: globalConfigFiles(env, cwd) };
	}
	const xdg = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config");
	return { file: path.join(xdg, "git", "ignore") };
}

function realOrSelf(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return p;
	}
}

/** A directory as written and as resolved, so a symlinked root still matches. */
function bothForms(dirs: readonly string[]): string[] {
	return [...new Set(dirs.flatMap((d) => [path.resolve(d), realOrSelf(path.resolve(d))]))];
}

/**
 * Every path the file is reached through: each symlink hop as written and with
 * its parent resolved, so a hop through a credential directory, or a directory
 * symlink into one, is seen even when the chain ends somewhere else.
 */
function pathsTo(file: string): string[] {
	const seen: string[] = [];
	let current = path.resolve(file);
	for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
		seen.push(current);
		let viaParent: string;
		try {
			viaParent = path.join(fs.realpathSync(path.dirname(current)), path.basename(current));
		} catch {
			break;
		}
		seen.push(viaParent);
		let target: string;
		try {
			if (!fs.lstatSync(viaParent).isSymbolicLink()) break;
			target = fs.readlinkSync(viaParent);
		} catch {
			break;
		}
		current = path.resolve(path.dirname(viaParent), target);
	}
	return seen;
}

const insideAny = (roots: readonly string[], p: string) => roots.find((root) => isInsideHostPath(root, p));

export interface StageOptions {
	/** The host project directory mounted as the guest workspace. */
	projectDir?: string;
	/** More credential locations than CREDENTIAL_PATHS: pi-sandbox's own token file and config dir. */
	credentialPaths?: readonly string[];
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
 * file is no copy and no warning. Refused with a warning, and never thrown: a
 * file in or reached through a credential path; a file chosen by config inside
 * the project, or reached through the project but lying outside it (the guest
 * can write there); anything not a small regular file the host can read.
 */
export function stageHostExcludes(env: NodeJS.ProcessEnv = process.env, options: StageOptions = {}): StagedExcludes {
	// The copy is optional: nothing here may stop a sandbox that could otherwise start.
	try {
		return stage(env, options);
	} catch (error) {
		return { warning: `global gitignore not given to the guest: ${(error as Error).message}` };
	}
}

function stage(env: NodeJS.ProcessEnv, options: StageOptions): StagedExcludes {
	const found = hostExcludesPath(env, options.projectDir);
	if (!found) return {};
	const source = found.file;
	const refuse = (why: string): StagedExcludes => ({ warning: `global gitignore ${source} not given to the guest: ${why}` });

	const home = env.HOME || os.homedir();
	const xdg = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config");
	const credentialRoots = bothForms([
		...CREDENTIAL_PATHS.map((p) => path.join(home, p)),
		...CREDENTIAL_PATHS.map((p) => path.join(realOrSelf(home), p)),
		// git's credential-store file beside git/ignore; the file alone, so git/ignore stays eligible.
		path.join(xdg, "git", "credentials"),
		path.join(home, ".config", "git", "credentials"),
		...(options.credentialPaths ?? []),
	]);
	const projectRoots = options.projectDir ? bothForms([options.projectDir]) : [];

	/** Why the file, reached from source and resolved to real, may not be copied. */
	const unsafe = (real: string): string | undefined => {
		const hops = [...pathsTo(source), real];
		for (const hop of hops) {
			const cred = insideAny(credentialRoots, hop);
			if (cred) return `it is in or reached through the credential path ${cred}`;
		}
		if (projectRoots.length > 0) {
			if (found.origin && insideAny(projectRoots, realOrSelf(found.origin))) {
				return `core.excludesFile is set inside the project, in ${found.origin}`;
			}
			// An include on the way could steer which file outside sets it; unlisted is unchecked, so refused.
			if (found.origin && found.configFiles === null) return "could not list the global git config to check its includes";
			const steering = (found.configFiles ?? []).find((f) => insideAny(projectRoots, f) || insideAny(projectRoots, realOrSelf(f)));
			if (steering) return `the global git config reads ${steering}, inside the project`;
			if (hops.some((hop) => insideAny(projectRoots, hop)) && !insideAny(projectRoots, real)) {
				return "it leads out of the project through a path the guest can write";
			}
		}
		return undefined;
	};

	let real: string;
	try {
		real = fs.realpathSync(source);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		return refuse(`could not read it (${(error as Error).message})`);
	}
	const before = unsafe(real);
	if (before) return refuse(before);

	// Read from one descriptor, then check again that the path still leads to that
	// very file and is still allowed: a guest sharing the project could swap a
	// directory on the way between the checks above and the open.
	let bytes: Buffer;
	let fd: number | undefined;
	try {
		const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
		fd = fs.openSync(real, flags);
		const stat = fs.fstatSync(fd);
		const after = fs.realpathSync(source);
		const now = fs.statSync(after);
		if (now.dev !== stat.dev || now.ino !== stat.ino) return refuse("it changed while it was read");
		const changed = unsafe(after);
		if (changed) return refuse(changed);
		if (!stat.isFile()) return refuse("not a regular file");
		if (stat.nlink > 1) return refuse("it has another hard link, whose name can't be checked");
		if (stat.size > MAX_BYTES) return refuse(`larger than ${MAX_BYTES} bytes`);
		const buffer = Buffer.alloc(MAX_BYTES + 1);
		const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
		if (n > MAX_BYTES) return refuse(`larger than ${MAX_BYTES} bytes`);
		bytes = buffer.subarray(0, n);
	} catch (error) {
		return refuse(`could not read it (${(error as Error).message})`);
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}

	let dir: string | undefined;
	try {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sandbox-git-"));
		fs.writeFileSync(path.join(dir, "ignore"), bytes, { mode: 0o444 });
	} catch (error) {
		if (dir) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// Only a temp dir left behind; the refusal below is what matters.
			}
		}
		return refuse(`could not copy it (${(error as Error).message})`);
	}
	return { dir, source };
}
