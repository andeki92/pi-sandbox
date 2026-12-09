import { loadSandboxConfig, type SandboxFileConfig } from "./config.ts";

/**
 * Default-deny egress allowlist: only package registries and repository-scoped GitHub hosts
 * are reachable over mediated HTTP(S). Internal/private/metadata IP ranges are
 * always blocked by Gondolin (`blockInternalRanges: true`).
 *
 * Configured via `~/.config/pi-sandbox/sandbox.toml` (+ optional `sandbox.local.toml`),
 * with environment variables taking highest precedence for one-off overrides.
 */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = [
	// Git hosts (HTTPS) & GitHub CLI APIs
	"github.com",
	"api.github.com",
	"uploads.github.com",
	"raw.githubusercontent.com",
	"objects.githubusercontent.com",
	"codeload.github.com",
	// JavaScript / Node registries
	"registry.npmjs.org",
	// Python registries
	"pypi.org",
	"files.pythonhosted.org",
	// Go module proxy & checksum DB
	"proxy.golang.org",
	"sum.golang.org",
	// Rust crates
	"crates.io",
	"static.crates.io",
	"index.crates.io",
	// JVM registries
	"repo1.maven.org",
	"plugins.gradle.org",
	// Alpine packages (guest OS)
	"dl-cdn.alpinelinux.org",
];

export interface EgressPolicy {
	allowedHosts: string[];
	allowedGitHubRepos: string[];
	source: string;
}

function parseCsvList(raw: string | undefined): string[] | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return [];
	return trimmed.split(",").map((entry) => entry.trim());
}

function isSafeHostPattern(pattern: string): boolean {
	return (
		pattern.length > 0 &&
		pattern !== "*" &&
		!/\s/.test(pattern) &&
		!pattern.includes("://") &&
		!pattern.includes("/")
	);
}

function isSafeRepoPattern(pattern: string): boolean {
	return /^[a-z0-9_.-]+\/[a-z0-9_.*-]+$/i.test(pattern);
}

/**
 * Validates and deduplicates host or repository restriction patterns.
 * Fails closed (throws) on any invalid entry so a malformed restriction can
 * NEVER silently broaden access. An empty repository list denies all access.
 */
function validateAndDedupe(
	values: readonly string[],
	validate: (v: string) => boolean,
	label: string,
): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of values) {
		const normalized = raw.trim().toLowerCase();
		if (!validate(normalized)) {
			throw new Error(
				`Invalid ${label} entry ${JSON.stringify(raw)}. Fix your sandbox.toml or environment override (fail-closed).`,
			);
		}
		if (!seen.has(normalized)) {
			seen.add(normalized);
			out.push(normalized);
		}
	}
	return out;
}

export function loadEgressPolicy(
	env: NodeJS.ProcessEnv = process.env,
	sandboxConfig?: SandboxFileConfig,
): EgressPolicy {
	const cfg = sandboxConfig ?? loadSandboxConfig(env);

	let hosts = [...DEFAULT_ALLOWED_HOSTS];
	let allowedGitHubRepos: string[] = [];
	let source = cfg.loadedFiles.length > 0 ? cfg.loadedFiles.join(" + ") : "default";

	if (cfg.network.allowedHosts !== undefined) {
		hosts = [...cfg.network.allowedHosts];
	}
	if (cfg.network.extraAllowedHosts.length > 0) {
		hosts = [...hosts, ...cfg.network.extraAllowedHosts];
	}
	if (cfg.github.allowedRepos !== undefined) {
		allowedGitHubRepos = [...cfg.github.allowedRepos];
	}

	const envReplace = parseCsvList(env.PI_SANDBOX_ALLOWED_HOSTS);
	if (envReplace !== undefined && envReplace.length > 0) {
		hosts = envReplace;
		source = "env:PI_SANDBOX_ALLOWED_HOSTS";
	}

	const envExtra = parseCsvList(env.PI_SANDBOX_EXTRA_ALLOWED_HOSTS);
	if (envExtra !== undefined && envExtra.length > 0) {
		hosts = [...hosts, ...envExtra];
		source = `${source}+env:PI_SANDBOX_EXTRA_ALLOWED_HOSTS`;
	}

	const envRepos = parseCsvList(env.PI_SANDBOX_GH_ALLOWED_REPOS);
	if (envRepos !== undefined) {
		allowedGitHubRepos = envRepos;
	}

	return {
		allowedHosts: validateAndDedupe(hosts, isSafeHostPattern, "allowed_hosts"),
		allowedGitHubRepos: validateAndDedupe(
			allowedGitHubRepos,
			isSafeRepoPattern,
			'github.allowed_repos (expected "owner/repo" or "owner/prefix-*")',
		),
		source,
	};
}
