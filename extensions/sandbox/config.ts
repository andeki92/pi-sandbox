// Loads ~/.config/pi-sandbox/sandbox.toml (+ sandbox.local.toml) into one validated config.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseToml, type TomlTable } from "./toml.ts";

export interface SandboxFileConfig {
	vm: {
		image?: string;
		vmm?: string;
		rootfs?: string;
	};
	network: {
		allowedHosts?: string[];
		extraAllowedHosts: string[];
	};
	github: {
		tokenFile?: string;
		useHostAuth?: boolean;
		allowedRepos?: string[];
	};
	git: {
		userName?: string;
		userEmail?: string;
	};
	/** Extra workspace paths (relative, with everything under them) the guest may read but not write. */
	workspace: {
		protect: string[];
	};
	/** [host_commands.<name>]: host binaries the guest may run through the bridge (bridge.ts). */
	hostCommands: Record<string, { path?: string; subcommands?: string[]; timeoutSeconds?: number }>;
	/** [image]: extra Alpine packages baked into the managed image (libexec/image-extras.mjs). Combined across files. */
	image: {
		packages: string[];
	};
	/** Host-side tools: deny > ask > allow; anything unlisted is denied. Combined across files. */
	tools: {
		allow: string[];
		ask: string[];
		deny: string[];
	};
	loadedFiles: string[];
}

/** Every section and key sandbox.toml accepts; anything else is a typo and fails closed. */
const KNOWN_KEYS: Record<string, readonly string[]> = {
	vm: ["image", "vmm", "rootfs"],
	network: ["allowed_hosts", "extra_allowed_hosts"],
	github: ["token_file", "use_host_auth", "allowed_repos"],
	git: ["user_name", "user_email"],
	tools: ["allow", "ask", "deny"],
	workspace: ["protect"],
	image: ["packages"],
	host_commands: [], // a table of commands, checked in mergeTomlIntoConfig
};
const HOST_COMMAND_KEYS = ["path", "subcommands", "timeout_seconds"];

/**
 * An [image] packages entry: an Alpine package name, from the image's own release, or
 * with "@edge/main", "@edge/community" or "@edge/testing" for one only Alpine's edge has.
 */
export const IMAGE_PACKAGE_PATTERN = /^[a-z0-9][a-z0-9+._-]*(@edge\/(main|community|testing))?$/;

function assertKnownKeys(table: TomlTable): void {
	for (const [section, value] of Object.entries(table)) {
		const known = KNOWN_KEYS[section];
		if (!known) {
			throw new Error(`Unknown section [${section}] in sandbox.toml (known: ${Object.keys(KNOWN_KEYS).join(", ")}).`);
		}
		if (section === "host_commands") continue;
		if (value && typeof value === "object" && !Array.isArray(value)) {
			for (const key of Object.keys(value)) {
				if (!known.includes(key)) {
					throw new Error(`Unknown key ${section}.${key} in sandbox.toml (known: ${known.join(", ")}).`);
				}
			}
		}
	}
}

/** `$PI_SANDBOX_CONFIG_DIR`, else `$XDG_CONFIG_HOME/pi-sandbox` (default `~/.config/pi-sandbox`). */
export function sandboxConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_SANDBOX_CONFIG_DIR?.trim();
	if (explicit) return expandHomePath(explicit);
	return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "pi-sandbox");
}

export function expandHomePath(raw: string, homeDir: string = os.homedir()): string {
	if (raw === "~") return homeDir;
	if (raw.startsWith("~/")) return path.join(homeDir, raw.slice(2));
	return path.resolve(raw);
}

function expectTable(val: unknown, label: string): TomlTable | undefined {
	if (val === undefined) return undefined;
	if (typeof val !== "object" || val === null || Array.isArray(val)) {
		throw new Error(`Invalid sandbox config: "${label}" must be a TOML table`);
	}
	return val as TomlTable;
}

function expectOptionalString(val: unknown, label: string): string | undefined {
	if (val === undefined) return undefined;
	if (typeof val !== "string") {
		throw new Error(`Invalid sandbox config: "${label}" must be a string`);
	}
	const trimmed = val.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function expectOptionalBoolean(val: unknown, label: string): boolean | undefined {
	if (val === undefined) return undefined;
	if (typeof val !== "boolean") {
		throw new Error(`Invalid sandbox config: "${label}" must be a boolean`);
	}
	return val;
}

function expectOptionalStringArray(val: unknown, label: string): string[] | undefined {
	if (val === undefined) return undefined;
	if (!Array.isArray(val)) {
		throw new Error(`Invalid sandbox config: "${label}" must be an array of strings`);
	}
	const out: string[] = [];
	for (const entry of val) {
		if (typeof entry !== "string") {
			throw new Error(`Invalid sandbox config: every entry in "${label}" must be a string`);
		}
		out.push(entry);
	}
	return out;
}

function mergeTomlIntoConfig(target: SandboxFileConfig, table: TomlTable): void {
	assertKnownKeys(table);
	const vm = expectTable(table.vm, "vm");
	if (vm) {
		const image = expectOptionalString(vm.image, "vm.image");
		const vmm = expectOptionalString(vm.vmm, "vm.vmm");
		const rootfs = expectOptionalString(vm.rootfs, "vm.rootfs");
		if (image !== undefined) target.vm.image = image;
		if (vmm !== undefined) target.vm.vmm = vmm;
		if (rootfs !== undefined) target.vm.rootfs = rootfs;
	}

	const network = expectTable(table.network, "network");
	if (network) {
		const allowed = expectOptionalStringArray(network.allowed_hosts, "network.allowed_hosts");
		const extra = expectOptionalStringArray(
			network.extra_allowed_hosts,
			"network.extra_allowed_hosts",
		);
		if (allowed !== undefined) target.network.allowedHosts = allowed;
		if (extra !== undefined) {
			target.network.extraAllowedHosts = [...target.network.extraAllowedHosts, ...extra];
		}
	}

	const github = expectTable(table.github, "github");
	if (github) {
		const tokenFile = expectOptionalString(github.token_file, "github.token_file");
		const useHostAuth = expectOptionalBoolean(github.use_host_auth, "github.use_host_auth");
		const repos = expectOptionalStringArray(github.allowed_repos, "github.allowed_repos");
		if (tokenFile !== undefined) target.github.tokenFile = tokenFile;
		if (useHostAuth !== undefined) target.github.useHostAuth = useHostAuth;
		if (repos !== undefined) {
			target.github.allowedRepos = [...(target.github.allowedRepos ?? []), ...repos];
		}
	}

	const git = expectTable(table.git, "git");
	if (git) {
		const userName = expectOptionalString(git.user_name, "git.user_name");
		const userEmail = expectOptionalString(git.user_email, "git.user_email");
		if (userName !== undefined) target.git.userName = userName;
		if (userEmail !== undefined) target.git.userEmail = userEmail;
	}

	const workspace = expectTable(table.workspace, "workspace");
	if (workspace) {
		const protect = expectOptionalStringArray(workspace.protect, "workspace.protect");
		for (const entry of protect ?? []) {
			const parts = entry.split("/").filter(Boolean);
			if (parts.length === 0 || parts.includes("..") || entry.startsWith("/") || entry.startsWith("~")) {
				throw new Error(`Invalid workspace.protect entry ${JSON.stringify(entry)}: use a path relative to the project.`);
			}
		}
		if (protect) target.workspace.protect = [...target.workspace.protect, ...protect];
	}

	const hostCommands = expectTable(table.host_commands, "host_commands");
	for (const [name, raw] of Object.entries(hostCommands ?? {})) {
		const spec = expectTable(raw, `host_commands.${name}`);
		if (!spec) throw new Error(`host_commands.${name} must be a table ([host_commands.${name}]).`);
		for (const key of Object.keys(spec)) {
			if (!HOST_COMMAND_KEYS.includes(key)) {
				throw new Error(`Unknown key host_commands.${name}.${key} in sandbox.toml (known: ${HOST_COMMAND_KEYS.join(", ")}).`);
			}
		}
		const timeout = spec.timeout_seconds;
		if (timeout !== undefined && typeof timeout !== "number") {
			throw new Error(`host_commands.${name}.timeout_seconds must be a number.`);
		}
		const prev = target.hostCommands[name] ?? {};
		const cmdPath = expectOptionalString(spec.path, `host_commands.${name}.path`);
		const subcommands = expectOptionalStringArray(spec.subcommands, `host_commands.${name}.subcommands`);
		target.hostCommands[name] = {
			...prev,
			...(cmdPath !== undefined ? { path: cmdPath } : {}),
			...(subcommands !== undefined ? { subcommands } : {}),
			...(timeout !== undefined ? { timeoutSeconds: timeout as number } : {}),
		};
	}

	const tools = expectTable(table.tools, "tools");
	if (tools) {
		for (const key of ["allow", "ask", "deny"] as const) {
			const list = expectOptionalStringArray(tools[key], `tools.${key}`);
			if (list !== undefined) target.tools[key] = [...target.tools[key], ...list];
		}
	}

	const image = expectTable(table.image, "image");
	if (image) {
		const packages = expectOptionalStringArray(image.packages, "image.packages");
		for (const entry of packages ?? []) {
			if (!IMAGE_PACKAGE_PATTERN.test(entry)) {
				throw new Error(
					`Invalid image.packages entry ${JSON.stringify(entry)}: use an Alpine package name, optionally with @edge/main, @edge/community or @edge/testing.`,
				);
			}
		}
		if (packages) target.image.packages = [...new Set([...target.image.packages, ...packages])];
	}
}

/**
 * Loads `sandbox.toml` from the config directory and merges optional `sandbox.local.toml`
 * on top (or a custom path via `PI_SANDBOX_CONFIG` / explicit `configPath`).
 */
export function loadSandboxConfig(
	env: NodeJS.ProcessEnv = process.env,
	configPath?: string,
	localConfigPath?: string,
): SandboxFileConfig {
	const configDir = sandboxConfigDir(env);
	const basePath =
		configPath ??
		(env.PI_SANDBOX_CONFIG?.trim()
			? expandHomePath(env.PI_SANDBOX_CONFIG.trim())
			: path.join(configDir, "sandbox.toml"));

	const resolvedLocalPath =
		localConfigPath ??
		(configPath || env.PI_SANDBOX_CONFIG?.trim()
			? path.join(
					path.dirname(basePath),
					path.basename(basePath).replace(/\.toml$/i, ".local.toml"),
				)
			: path.join(configDir, "sandbox.local.toml"));

	const config: SandboxFileConfig = {
		vm: {},
		network: { extraAllowedHosts: [] },
		github: {},
		git: {},
		workspace: { protect: [] },
		hostCommands: {},
		tools: { allow: [], ask: [], deny: [] },
		image: { packages: [] },
		loadedFiles: [],
	};

	for (const candidate of [basePath, resolvedLocalPath]) {
		if (!candidate || !fs.existsSync(candidate)) continue;
		const parsed = parseToml(fs.readFileSync(candidate, "utf8"));
		mergeTomlIntoConfig(config, parsed);
		config.loadedFiles.push(candidate);
	}

	return config;
}
