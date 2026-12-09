// The guest environment: a strict allowlist, never the host environment.
import type { GitIdentity } from "./github.ts";

/** Clean guest-only PATH containing only standard Linux paths (no /mnt/c or host paths). */
export const GUEST_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

function sanitizeTerm(value: string | undefined): string {
	if (!value) return "xterm-256color";
	return /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : "xterm-256color";
}

export function buildGuestEnv(
	hostEnv: NodeJS.ProcessEnv = process.env,
	hookEnv: Record<string, string> = {},
	gitIdentity: GitIdentity = {},
): Record<string, string> {
	const env: Record<string, string> = {
		HOME: "/root",
		USER: "root",
		LOGNAME: "root",
		PATH: GUEST_PATH,
		TERM: sanitizeTerm(hostEnv.TERM),
		LANG: "C.UTF-8",
		LC_ALL: "C.UTF-8",
		GIT_TERMINAL_PROMPT: "0",
		GH_PROMPT_DISABLED: "1",
		GIT_SSL_CAINFO: "/run/gondolin/ca-certificates.crt",
	};

	if (hostEnv.COLORTERM === "truecolor" || hostEnv.COLORTERM === "24bit") {
		env.COLORTERM = hostEnv.COLORTERM;
	}
	if (hostEnv.NO_COLOR) {
		env.NO_COLOR = "1";
	}
	if (hostEnv.CI) {
		env.CI = "1";
	}

	if (gitIdentity.name) {
		env.GIT_AUTHOR_NAME = gitIdentity.name;
		env.GIT_COMMITTER_NAME = gitIdentity.name;
	}
	if (gitIdentity.email) {
		env.GIT_AUTHOR_EMAIL = gitIdentity.email;
		env.GIT_COMMITTER_EMAIL = gitIdentity.email;
	}

	for (const [key, value] of Object.entries(hookEnv)) {
		if (typeof value === "string") {
			env[key] = value;
		}
	}

	if (typeof hookEnv.GH_TOKEN === "string" && !env.GITHUB_TOKEN) {
		env.GITHUB_TOKEN = hookEnv.GH_TOKEN;
	}

	return env;
}
