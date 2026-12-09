// Write-protected workspace paths: files the host runs code from later — git
// hooks and config, editor tasks, shell startup files, agent and tool config.
// The guest can read them but not create, change, move or delete them.
// Modelled on Claude Code's sandbox protected paths and Codex's read-only .git.
import { ShadowProvider, type ShadowContext, type VirtualProvider } from "@earendil-works/gondolin";

/** Top-level directories protected with everything under them. */
export const PROTECTED_DIRS: readonly string[] = [
	".vscode", // tasks.json runs when the folder opens
	".idea", // run configurations
	".pi", // Pi project settings, extensions, MCP servers
	".claude",
	".codex",
	".cursor",
	".agents", // skills
];

/** Top-level files protected. */
export const PROTECTED_FILES: readonly string[] = [
	"HEAD", // with objects/ and refs/ it turns the folder into a bare repo with its own config
	".gitconfig",
	".mcp.json",
	"mise.toml", // mise hooks and env run on cd once a config is trusted
	".mise.toml",
	".bashrc",
	".bash_profile",
	".bash_login",
	".profile",
	".zshrc",
	".zshenv",
	".zprofile",
	".zlogin",
];

const WRITE_OPS = new Set(["mkdir", "rmdir", "unlink", "rename", "chmod", "symlink"]);

export function isWriteOp(ctx: Pick<ShadowContext, "op" | "flags">): boolean {
	if (ctx.op === "open") return /[wa+]/.test(ctx.flags ?? "r");
	return WRITE_OPS.has(ctx.op);
}

function segments(p: string): string[] {
	return p.split("/").filter(Boolean);
}

/** Whether a path, relative to the workspace root ("/" is the root), is protected. */
export function isProtectedPath(p: string, extra: readonly string[] = []): boolean {
	const segs = segments(p);
	if (segs.length === 0) return false;

	// Any .git (the repo, nested repos, a gitdir pointer file) can't be replaced
	// or redirected, and its hooks and config can't change. Submodules too.
	for (let i = 0; i < segs.length; i++) {
		if (segs[i] !== ".git") continue;
		if (i === segs.length - 1) return true;
		const inModules = segs[i + 1] === "modules";
		for (let j = i + 1; j < segs.length; j++) {
			const parentIsGitDir = segs[j - 1] === ".git" || (inModules && j > i + 2);
			if (!parentIsGitDir) continue;
			if (segs[j] === "hooks") return true;
			if (segs[j] === "config" && j === segs.length - 1) return true;
		}
	}

	const top = segs[0];
	if (PROTECTED_DIRS.includes(top)) return true;
	if (segs.length === 1 && PROTECTED_FILES.includes(top)) return true;

	const rel = segs.join("/");
	return extra.some((e) => {
		const clean = segments(e).join("/");
		return rel === clean || rel.startsWith(`${clean}/`);
	});
}

/** Wraps the workspace provider so writes to protected paths fail with EACCES. */
export function protectWorkspace(provider: VirtualProvider, extra: readonly string[] = []): VirtualProvider {
	return new ShadowProvider(provider, {
		shouldShadow: (ctx) =>
			isWriteOp(ctx) &&
			(isProtectedPath(ctx.path, extra) ||
				(ctx.oldPath !== undefined && isProtectedPath(ctx.oldPath, extra)) ||
				(ctx.newPath !== undefined && isProtectedPath(ctx.newPath, extra))),
		writeMode: "deny",
		// A symlink in the workspace that resolves into a protected path is checked as that path.
		denySymlinkBypass: true,
	});
}
