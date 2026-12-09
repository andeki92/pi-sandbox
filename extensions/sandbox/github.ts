// GitHub: host-side token resolution, the repository allowlist, and commit identity.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHomePath, loadSandboxConfig, type SandboxFileConfig } from "./config.ts";

/** Hosts permitted to receive host-substituted GitHub token headers. */
export const GITHUB_SECRET_HOSTS: readonly string[] = [
	"github.com",
	"api.github.com",
	"uploads.github.com",
];

export interface GitHubAuthConfig {
	token: string;
	source: "env:PI_SANDBOX_GH_TOKEN" | "file:token_file" | "host:gh-cli";
}

export interface GitIdentity {
	name?: string;
	email?: string;
}

/**
 * Resolves a GitHub token strictly on the host for Gondolin's placeholder
 * substitution (NEVER passed directly into the guest VM).
 */
export function resolveGitHubAuth(
	env: NodeJS.ProcessEnv = process.env,
	sandboxConfig?: SandboxFileConfig,
	hostGhTokenFetcher?: () => string | null,
): GitHubAuthConfig | null {
	const cfg = sandboxConfig ?? loadSandboxConfig(env);

	const envToken = env.PI_SANDBOX_GH_TOKEN?.trim();
	if (envToken) {
		return { token: envToken, source: "env:PI_SANDBOX_GH_TOKEN" };
	}

	const xdgConfig = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
	const tokenFileSetting = cfg.github.tokenFile ?? path.join(xdgConfig, "sandbox-gh-token");
	const resolvedTokenFile = expandHomePath(tokenFileSetting);

	if (fs.existsSync(resolvedTokenFile)) {
		const stat = fs.statSync(resolvedTokenFile);
		if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
			throw new Error(
				`Refusing to read "${resolvedTokenFile}": permissions are too open (${(stat.mode & 0o777).toString(8)}). Fix with: chmod 600 "${resolvedTokenFile}"`,
			);
		}
		const fileToken = fs.readFileSync(resolvedTokenFile, "utf8").trim();
		if (fileToken) {
			return { token: fileToken, source: "file:token_file" };
		}
	}

	const useHostAuth =
		env.PI_SANDBOX_GH_USE_HOST_AUTH !== undefined
			? env.PI_SANDBOX_GH_USE_HOST_AUTH === "1"
			: Boolean(cfg.github.useHostAuth);

	if (useHostAuth) {
		const fetched = hostGhTokenFetcher
			? hostGhTokenFetcher()
			: (() => {
					try {
						return execFileSync("gh", ["auth", "token"], {
							encoding: "utf8",
							stdio: ["ignore", "pipe", "ignore"],
							timeout: 5000,
						}).trim();
					} catch {
						return null;
					}
				})();
		if (fetched) {
			return { token: fetched, source: "host:gh-cli" };
		}
		throw new Error(
			"GitHub host auth is enabled (`use_host_auth = true` / `PI_SANDBOX_GH_USE_HOST_AUTH=1`), but `gh auth token` failed on the host. Run `gh auth login` or configure `token_file` / `PI_SANDBOX_GH_TOKEN`.",
		);
	}

	return null;
}

export function isGitHubRepoAllowed(repoSlug: string, allowedPatterns: readonly string[]): boolean {
	if (allowedPatterns.length === 0) return false;
	const normalized = repoSlug.trim().toLowerCase().replace(/\.git$/, "");
	for (const pattern of allowedPatterns) {
		const p = pattern.trim().toLowerCase().replace(/\.git$/, "");
		if (p === normalized) return true;
		if (p.includes("*")) {
			const regex = new RegExp(
				`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`,
			);
			if (regex.test(normalized)) return true;
		}
	}
	return false;
}

/**
 * Host-side repository guard, applied regardless of client or authentication.
 * Only explicitly scoped GitHub routes are permitted. GraphQL, repository
 * discovery, and opaque object URLs cannot be safely scoped and fail closed.
 */
export function evaluateGitHubRepoAccess(
	urlString: string,
	allowedRepos: readonly string[],
): { allowed: boolean; reason?: string } {
	let url: URL;
	try {
		url = new URL(urlString);
	} catch {
		return { allowed: false, reason: "Invalid request URL" };
	}

	const host = url.hostname.toLowerCase();
	const githubHosts = new Set([
		...GITHUB_SECRET_HOSTS,
		"raw.githubusercontent.com",
		"codeload.github.com",
		"objects.githubusercontent.com",
	]);
	if (!githubHosts.has(host)) return { allowed: true };
	if (allowedRepos.length === 0) {
		return { allowed: false, reason: "GitHub access denied: allowed_repos is empty" };
	}

	const deny = (reason: string) => ({ allowed: false, reason });
	let segments: string[];
	try {
		segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
	} catch {
		return deny("Invalid GitHub request path");
	}
	if (segments.some((part) => /[\\/\x00-\x1f\x7f%]/.test(part) || part === "." || part === "..")) {
		return deny("Ambiguous GitHub request path");
	}
	let owner: string | undefined;
	let repo: string | undefined;
	if (host === "api.github.com" || host === "uploads.github.com") {
		if (segments[0] === "graphql") {
			return deny("GitHub GraphQL is blocked: use repository-scoped gh api REST calls");
		}
		if (segments[0] === "repos") [, owner, repo] = segments;
	} else if (host !== "objects.githubusercontent.com") {
		[owner, repo] = segments;
	}
	if (!owner || !repo) {
		return deny("GitHub endpoint cannot be scoped to allowed_repos");
	}
	const slug = `${owner}/${repo.replace(/\.git$/i, "")}`;
	if (!isGitHubRepoAllowed(slug, allowedRepos)) {
		return deny(`GitHub repository "${slug}" is not in allowed_repos`);
	}
	return { allowed: true };
}

export function resolveHostGitIdentity(
	localCwd: string,
	env: NodeJS.ProcessEnv = process.env,
	sandboxConfig?: SandboxFileConfig,
): GitIdentity {
	const cfg = sandboxConfig ?? loadSandboxConfig(env);

	const name =
		env.PI_SANDBOX_GIT_USER_NAME?.trim() ||
		cfg.git.userName ||
		(() => {
			try {
				return execFileSync("git", ["-C", localCwd, "config", "--get", "user.name"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
					timeout: 2000,
				}).trim();
			} catch {
				return "";
			}
		})();

	const email =
		env.PI_SANDBOX_GIT_USER_EMAIL?.trim() ||
		cfg.git.userEmail ||
		(() => {
			try {
				return execFileSync("git", ["-C", localCwd, "config", "--get", "user.email"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
					timeout: 2000,
				}).trim();
			} catch {
				return "";
			}
		})();

	return {
		...(name ? { name } : {}),
		...(email ? { email } : {}),
	};
}
