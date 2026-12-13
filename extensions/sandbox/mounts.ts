// Host paths: the workspace guard, read-only skill mounts, and host-to-guest path mapping.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ReadOnlyHostMount {
	hostDir: string;
	realHostDir: string;
	guestDir: string;
}

export function stripAtPrefix(value: string): string {
	return value.startsWith("@") ? value.slice(1) : value;
}

export function toPosix(value: string): string {
	return value.split(path.sep).join(path.posix.sep);
}

export function isInsideHostPath(root: string, candidate: string): boolean {
	const relativePath = path.relative(root, candidate);
	// Only a ".." step leaves root: a child named "..rules" is still inside.
	const leaves = relativePath === ".." || relativePath.startsWith(`..${path.sep}`);
	return relativePath === "" || (!leaves && !path.isAbsolute(relativePath));
}

/** Host drive mount roots: WSL's /mnt (Windows drives) and macOS's /Volumes. */
function isHostDrivePath(resolved: string): boolean {
	return ["/mnt", "/Volumes"].some((root) => resolved === root || resolved.startsWith(`${root}/`));
}

/**
 * Host paths that hold credentials, relative to $HOME. Never mounted into the
 * VM: a workspace or skill directory may not be one of them, sit inside one, or
 * contain one.
 */
export const CREDENTIAL_PATHS: readonly string[] = [
	".ssh",
	".gnupg",
	".kube",
	".oci",
	".aws",
	".azure",
	".config/gcloud",
	".docker",
	".config/gh",
	".config/glab-cli",
	".config/pi-sandbox", // its own gh-token
	".config/sandbox-gh-token", // the same, from the old layout
	".netrc",
	".git-credentials",
	".npmrc",
	".pypirc",
	".cargo/credentials.toml",
	".password-store",
	".local/share/keyrings",
	".pi", // Pi's auth.json and sessions (skill dirs under ~/.pi/agent are allowed, see below)
	"Library", // macOS: Keychains, browser cookies, every app's private data
];

/** The first credential path the directory overlaps, in either direction. */
function overlappingCredentialPath(dir: string, home: string): string | undefined {
	return CREDENTIAL_PATHS.map((p) => path.join(home, p)).find(
		(cred) => isInsideHostPath(dir, cred) || isInsideHostPath(cred, dir),
	);
}

export function assertSafeWorkspaceDir(localCwd: string, homeDir: string = os.homedir()): void {
	const resolvedCwd = path.resolve(localCwd);
	const resolvedHome = path.resolve(homeDir);

	if (resolvedCwd === "/" || resolvedCwd === resolvedHome) {
		throw new Error(
			`Refusing to mount "${resolvedCwd}" into the sandbox: it holds host credentials. cd into a project directory first.`,
		);
	}
	if (isHostDrivePath(resolvedCwd)) {
		throw new Error(`Refusing to mount host drive path "${resolvedCwd}" into the sandbox.`);
	}
	const cred = overlappingCredentialPath(resolvedCwd, resolvedHome);
	if (cred) {
		throw new Error(`Refusing to mount "${resolvedCwd}" into the sandbox: it overlaps the credential path "${cred}".`);
	}
}

/**
 * Whether a trusted skill directory may be mounted read-only into the VM: not
 * /, $HOME, a host drive, or anything overlapping a credential path, except
 * package and skill directories under ~/.pi/agent (never ~/.pi/agent itself,
 * which holds auth.json and sessions).
 */
export function isSafeReadOnlySkillDir(skillDir: string, homeDir: string = os.homedir()): boolean {
	const resolved = path.resolve(skillDir);
	const resolvedHome = path.resolve(homeDir);
	if (resolved === "/" || resolved === resolvedHome) return false;
	if (isHostDrivePath(resolved)) return false;

	const piAgentRoot = path.join(resolvedHome, ".pi", "agent");
	if (isInsideHostPath(piAgentRoot, resolved) && resolved !== piAgentRoot) {
		return !["auth.json", "sessions"].some((p) => isInsideHostPath(path.join(piAgentRoot, p), resolved));
	}
	return overlappingCredentialPath(resolved, resolvedHome) === undefined;
}

/**
 * Builds deduplicated read-only guest mounts for trusted skill directories that
 * live outside the project workspace so the model can `read` SKILL.md and
 * supporting files through the sandbox without any host-read fallback.
 */
export function buildTrustedSkillMounts(
	skillFilePaths: readonly string[],
	localCwd: string,
	realLocalCwd: string,
	homeDir: string = os.homedir(),
): ReadOnlyHostMount[] {
	const mounts: ReadOnlyHostMount[] = [];
	const seenRealDirs = new Set<string>();

	for (const rawFilePath of skillFilePaths) {
		if (!rawFilePath) continue;
		const hostDir = path.resolve(path.dirname(rawFilePath));
		let realHostDir: string;
		try {
			realHostDir = fs.realpathSync(hostDir);
			if (!fs.statSync(realHostDir).isDirectory()) continue;
		} catch {
			continue;
		}

		// Skip skills already inside the mounted project workspace.
		if (
			isInsideHostPath(localCwd, hostDir) ||
			isInsideHostPath(realLocalCwd, realHostDir)
		) {
			continue;
		}

		if (
			!isSafeReadOnlySkillDir(hostDir, homeDir) ||
			!isSafeReadOnlySkillDir(realHostDir, homeDir)
		) {
			continue;
		}

		if (seenRealDirs.has(realHostDir)) continue;
		seenRealDirs.add(realHostDir);

		const safeBase =
			path
				.basename(realHostDir)
				.replace(/[^A-Za-z0-9_.-]/g, "_")
				.slice(0, 48) || "skill";
		const guestDir = `/tmp/pi-skills/${mounts.length}-${safeBase}`;
		mounts.push({ hostDir, realHostDir, guestDir });
	}

	return mounts;
}

export function toGuestPath(
	localCwd: string,
	guestWorkspace: string,
	inputPath: string,
	realLocalCwd?: string,
	extraMounts: readonly ReadOnlyHostMount[] = [],
): string {
	const trimmed = stripAtPrefix(inputPath.trim());
	if (!trimmed) return guestWorkspace;

	if (trimmed === "~") return "/root";
	if (trimmed.startsWith("~/")) {
		return path.posix.resolve("/root", toPosix(trimmed.slice(2)));
	}

	if (path.isAbsolute(trimmed)) {
		for (const base of realLocalCwd && realLocalCwd !== localCwd ? [localCwd, realLocalCwd] : [localCwd]) {
			if (isInsideHostPath(base, trimmed)) {
				const rel = path.relative(base, trimmed);
				return rel ? path.posix.join(guestWorkspace, toPosix(rel)) : guestWorkspace;
			}
		}

		// Translate paths inside explicitly mounted read-only trusted skill directories.
		for (const mount of extraMounts) {
			for (const base of mount.realHostDir !== mount.hostDir
				? [mount.hostDir, mount.realHostDir]
				: [mount.hostDir]) {
				if (isInsideHostPath(base, trimmed)) {
					const rel = path.relative(base, trimmed);
					return rel ? path.posix.join(mount.guestDir, toPosix(rel)) : mount.guestDir;
				}
			}
		}

		// Any other absolute path resolves inside the guest root, where host
		// ~/.kube, ~/.oci, ~/.ssh, ~/Library, /mnt/c, and /Volumes do not exist.
		return path.posix.resolve("/", toPosix(trimmed));
	}

	return path.posix.resolve(guestWorkspace, toPosix(trimmed));
}
