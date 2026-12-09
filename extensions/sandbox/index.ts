import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	BASE62_ALPHABET,
	createHttpHooks,
	HttpRequestBlockedError,
	makePlaceholderFunc,
	ReadonlyProvider,
	RealFSProvider,
	type VirtualProvider,
	VM,
} from "@earendil-works/gondolin";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import {
	executeGuestGrep,
	type GuestContext,
	guestBashOps,
	guestEditOps,
	guestFindOps,
	guestLsOps,
	guestReadOps,
	guestWriteOps,
	hasLocalGondolinImage,
} from "./guest-ops.ts";
import {
	assertSafeWorkspaceDir,
	type BackendConfig,
	buildGuestEnv,
	buildTrustedSkillMounts,
	evaluateGitHubRepoAccess,
	GITHUB_SECRET_HOSTS,
	loadEgressPolicy,
	loadSandboxConfig,
	type ReadOnlyHostMount,
	resolveBackendConfig,
	resolveGitHubAuth,
	resolveHostGitIdentity,
} from "./policy.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface SandboxStatePayload {
	active: boolean;
	escapeHatchUsed: boolean;
	backend: "krun" | "qemu" | null;
	rootfsMode: "readonly" | "cow" | null;
	guestWorkspace: string | null;
}


function failClosedExit(reason: string): never {
	process.stderr.write(
		[
			"",
			"[pi-sandbox] FATAL: Failed to start Gondolin micro-VM sandbox.",
			`[pi-sandbox] Reason: ${reason}`,
			"[pi-sandbox] Refusing to fall back to host tools (fail-closed).",
			"[pi-sandbox] If you explicitly intend to run unsandboxed, use: pi-unsafe",
			"",
		].join("\n"),
	);
	process.exit(2);
}

export default function (pi: ExtensionAPI) {
	const escapeHatchUsed = process.env.PI_SANDBOX_UNSAFE === "1";

	if (escapeHatchUsed) {
		const unsafeState: SandboxStatePayload = {
			active: false,
			escapeHatchUsed: true,
			backend: null,
			rootfsMode: null,
			guestWorkspace: null,
		};

		pi.events.on("pi-sandbox:query", () => {
			pi.events.emit("pi-sandbox:state", unsafeState);
		});

		pi.on("session_start", (_event, ctx) => {
			pi.events.emit("pi-sandbox:state", unsafeState);
			if (ctx.hasUI) {
				ctx.ui.setStatus("gondolin", ctx.ui.theme.fg("error", "SANDBOX OFF (pi-unsafe)"));
				ctx.ui.notify(
					"Gondolin sandbox is DISABLED via pi-unsafe. Built-in tools have direct host access.",
					"warning",
				);
			}
		});

		pi.registerCommand("sandbox", {
			description: "Show Gondolin sandbox status",
			handler: async (_args, ctx) => {
				ctx.ui.notify(
					"Gondolin sandbox is DISABLED (PI_SANDBOX_UNSAFE=1 / pi-unsafe). Tools run directly on the host.",
					"warning",
				);
			},
		});

		return;
	}

	const localCwd = process.cwd();
	const realLocalCwd = fs.existsSync(localCwd) ? fs.realpathSync(localCwd) : localCwd;

	let vm: VM | undefined;
	let vmStarting: Promise<VM> | undefined;
	let shellPath = "/bin/sh";
	let activeBackend: BackendConfig | undefined;
	let activeGuestEnv: Record<string, string> = {};
	let activeAllowedHosts: string[] = [];
	let activeAllowedRepos: string[] = [];
	let activeEgressSource = "default";
	let activeConfigFiles: string[] = [];
	let activeGhAuthSource: string | null = null;
	let activeSkillMounts: ReadOnlyHostMount[] = [];

	function currentState(): SandboxStatePayload {
		return {
			active: vm !== undefined,
			escapeHatchUsed: false,
			backend: activeBackend?.vmm ?? null,
			rootfsMode: activeBackend?.rootfsMode ?? null,
			guestWorkspace: activeBackend?.guestWorkspace ?? null,
		};
	}

	pi.events.on("pi-sandbox:query", () => {
		pi.events.emit("pi-sandbox:state", currentState());
	});

	function discoverTrustedSkillFiles(): string[] {
		try {
			return pi
				.getCommands()
				.filter((cmd) => cmd.source === "skill" && typeof cmd.sourceInfo?.path === "string")
				.map((cmd) => cmd.sourceInfo.path);
		} catch {
			return [];
		}
	}

	async function startVm(ctx?: ExtensionContext): Promise<VM> {
		assertSafeWorkspaceDir(realLocalCwd);
		const sandboxConfig = loadSandboxConfig(process.env);
		const backend = resolveBackendConfig(
			PACKAGE_ROOT,
			process.env,
			hasLocalGondolinImage,
			sandboxConfig,
		);
		const egress = loadEgressPolicy(process.env, sandboxConfig);
		const ghAuth = resolveGitHubAuth(process.env, sandboxConfig);
		const gitIdentity = resolveHostGitIdentity(realLocalCwd, process.env, sandboxConfig);
		const skillMounts = buildTrustedSkillMounts(
			discoverTrustedSkillFiles(),
			localCwd,
			realLocalCwd,
		);

		const { httpHooks, env: hookEnv } = createHttpHooks({
			allowedHosts: egress.allowedHosts,
			blockInternalRanges: true,
			...(ghAuth
				? {
						secrets: {
							GH_TOKEN: {
								hosts: [...GITHUB_SECRET_HOSTS],
								value: ghAuth.token,
								placeholder: makePlaceholderFunc({
									prefix: "ghp_",
									length: 36,
									alphabet: BASE62_ALPHABET,
								}),
							},
						},
					}
				: {}),
			onRequest: async (request: Request) => {
				const verdict = evaluateGitHubRepoAccess(request.url, egress.allowedGitHubRepos);
				if (!verdict.allowed) {
					throw new HttpRequestBlockedError(
						verdict.reason || "GitHub repository blocked by sandbox policy",
						403,
						"Forbidden",
					);
				}
			},
		});

		const guestEnv = buildGuestEnv(process.env, hookEnv, gitIdentity);

		ctx?.ui.setStatus(
			"gondolin",
			ctx.ui.theme.fg("accent", `Sandbox: starting (${backend.vmm})`),
		);

		const vfsMounts: Record<string, VirtualProvider> = {
			[backend.guestWorkspace]: new RealFSProvider(realLocalCwd),
		};
		for (const mount of skillMounts) {
			vfsMounts[mount.guestDir] = new ReadonlyProvider(new RealFSProvider(mount.realHostDir));
		}

		const created = await VM.create({
			sessionLabel: `pi ${path.basename(realLocalCwd)}`,
			sandbox: {
				vmm: backend.vmm,
				...(backend.imagePath ? { imagePath: backend.imagePath } : {}),
				...(backend.krunRunnerPath ? { krunRunnerPath: backend.krunRunnerPath } : {}),
				...(backend.qemuPath ? { qemuPath: backend.qemuPath } : {}),
			},
			rootfs: { mode: backend.rootfsMode },
			httpHooks,
			env: guestEnv,
			dns: { mode: "synthetic" },
			allowWebSockets: false,
			vfs: { mounts: vfsMounts },
		});

		const bashProbe = await created.exec(["/bin/sh", "-lc", "command -v bash || true"], {
			env: guestEnv,
		});
		shellPath = bashProbe.stdout.trim() || "/bin/sh";
		vm = created;
		activeBackend = backend;
		activeGuestEnv = guestEnv;
		activeAllowedHosts = egress.allowedHosts;
		activeAllowedRepos = egress.allowedGitHubRepos;
		activeEgressSource = egress.source;
		activeConfigFiles = sandboxConfig.loadedFiles;
		activeGhAuthSource = ghAuth?.source ?? null;
		activeSkillMounts = skillMounts;

		pi.events.emit("pi-sandbox:state", currentState());
		const ghBadge = activeGhAuthSource ? " +gh" : "";
		ctx?.ui.setStatus(
			"gondolin",
			ctx.ui.theme.fg("accent", `Sandbox: ${backend.vmm}${ghBadge} (${backend.guestWorkspace})`),
		);
		return created;
	}

	async function ensureVm(ctx?: ExtensionContext): Promise<VM> {
		if (vm) return vm;
		if (!vmStarting) {
			vmStarting = startVm(ctx).finally(() => {
				vmStarting = undefined;
			});
		}
		return vmStarting;
	}

	pi.on("session_start", async (_event, ctx) => {
		try {
			await ensureVm(ctx);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			failClosedExit(message);
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const activeVm = vm;
		vm = undefined;
		vmStarting = undefined;
		if (!activeVm) return;
		if (ctx.hasUI) {
			ctx.ui.setStatus("gondolin", ctx.ui.theme.fg("muted", "Sandbox: stopping"));
		}
		try {
			await activeVm.close();
		} finally {
			if (ctx.hasUI) {
				ctx.ui.setStatus("gondolin", undefined);
			}
		}
	});

	pi.on("tool_call", async (event) => {
		if (event.toolName === "powershell") {
			return {
				block: true,
				reason: "Blocked by pi-sandbox: Windows/PowerShell interop is disabled inside sandboxed sessions.",
			};
		}

		if (event.toolName === "subagent") {
			const input = event.input as Record<string, unknown> | undefined;
			if (input && input.async === false) {
				return {
					block: true,
					reason:
						"Blocked by pi-sandbox: foreground subagents (async: false) do not load ambient extensions and would bypass Gondolin. Run background subagents (async: true) instead.",
				};
			}
		}
	});

	pi.registerCommand("sandbox", {
		description: "Show Gondolin sandbox status, image, GitHub auth mode, and egress allowlist",
		handler: async (_args, ctx) => {
			const activeVm = await ensureVm(ctx);
			ctx.ui.notify(
				[
					`Gondolin VM: ${activeVm.id}`,
					`Config: ${activeConfigFiles.length > 0 ? activeConfigFiles.join(" + ") : "(defaults — create ~/.config/pi-sandbox/sandbox.toml)"}`,
					`Image: ${activeBackend?.imagePath ?? "alpine-base (run `pi-sandbox build-image` for git+gh)"}`,
					`Backend: ${activeBackend?.vmm ?? "unknown"} (rootfs: ${activeBackend?.rootfsMode ?? "unknown"})`,
					`Workspace mount: ${realLocalCwd} -> ${activeBackend?.guestWorkspace ?? "/workspace"}`,
					`Trusted skill mounts (ro): ${activeSkillMounts.length}`,
					`Guest shell: ${shellPath}`,
					`GitHub auth (host-substituted placeholder): ${activeGhAuthSource ?? "none (configure [github] in ~/.config/pi-sandbox/sandbox.toml or sandbox.local.toml)"}`,
					`GitHub repo allowlist: ${activeAllowedRepos.length > 0 ? activeAllowedRepos.join(", ") : "(empty — all GitHub repository access denied)"}`,
					`Egress policy (${activeEgressSource}): ${activeAllowedHosts.length} allowlisted host(s), internal ranges blocked, synthetic DNS`,
				].join("\n"),
				"info",
			);
		},
	});

	/** The guest operations for the current VM, starting it on first use. */
	async function guest(ctx?: ExtensionContext): Promise<GuestContext> {
		const activeVm = await ensureVm(ctx);
		return {
			vm: activeVm,
			localCwd,
			realLocalCwd,
			guestWorkspace: activeBackend!.guestWorkspace,
			skillMounts: activeSkillMounts,
			shellPath,
			guestEnv: activeGuestEnv,
		};
	}

	// Pi's built-in tools, re-registered under the same names with guest operations.
	// The host-side definition supplies name, schema and rendering; only execution moves.
	function route<P extends TSchema, D, S>(
		base: ToolDefinition<P, D, S>,
		inGuest: (g: GuestContext) => ToolDefinition<P, D, S>,
	): void {
		pi.registerTool<P, D, S>({
			...base,
			async execute(id, params, signal, onUpdate, ctx) {
				return inGuest(await guest(ctx)).execute(id, params, signal, onUpdate, ctx);
			},
		});
	}
	const noEnv = { exposeSessionEnvironment: false } as const;
	route(createReadToolDefinition(localCwd), (g) => createReadToolDefinition(g.guestWorkspace, { operations: guestReadOps(g) }));
	route(createWriteToolDefinition(localCwd), (g) => createWriteToolDefinition(g.guestWorkspace, { operations: guestWriteOps(g) }));
	route(createEditToolDefinition(localCwd), (g) => createEditToolDefinition(g.guestWorkspace, { operations: guestEditOps(g) }));
	route(createLsToolDefinition(localCwd), (g) => createLsToolDefinition(g.guestWorkspace, { operations: guestLsOps(g) }));
	route(createFindToolDefinition(localCwd), (g) => createFindToolDefinition(g.guestWorkspace, { operations: guestFindOps(g) }));
	route(createBashToolDefinition(localCwd, noEnv), (g) =>
		createBashToolDefinition(g.guestWorkspace, { ...noEnv, operations: guestBashOps(g) }),
	);
	// Pi's grep always runs host ripgrep, so it gets a guest implementation of its own.
	pi.registerTool({
		...createGrepToolDefinition(localCwd),
		async execute(_id, params, signal, _onUpdate, ctx) {
			return executeGuestGrep(await guest(ctx), params, signal);
		},
	});

	pi.on("user_bash", async (_event, ctx) => ({ operations: guestBashOps(await guest(ctx)) }));

	pi.on("before_agent_start", async (event, ctx) => {
		try {
			await ensureVm(ctx);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			failClosedExit(message);
		}
		const workspace = activeBackend?.guestWorkspace ?? "/workspace";
		if (event.systemPromptOptions) {
			const ghNote = activeGhAuthSource
				? "GitHub CLI (`gh`) and HTTPS `git` are authenticated via host-substituted secret placeholders (never print or attempt to extract real tokens; use `gh` for GitHub workflows and repository-scoped `gh api` REST calls; local git and gh-authenticated git transports remain available)."
				: "GitHub token injection is not enabled for this session (use gh for GitHub workflows; configure host-side authentication; `[github] allowed_repos` combines global and local config rules; an empty combined allowlist denies public and private repository access).";
			event.systemPromptOptions.sections = {
				...event.systemPromptOptions.sections,
				gondolin_sandbox: [
					`Built-in file and shell tools run inside an isolated Gondolin Linux micro-VM (${activeBackend?.vmm ?? "krun"}, image ${activeBackend?.imagePath ?? "alpine-base"}).`,
					`The project working directory is mounted read-write at ${workspace}.`,
					ghNote,
					"Use gh-first GitHub workflows. Repository access is host-enforced for every client; an empty combined allowed_repos denies all GitHub access. GraphQL and repository discovery are blocked; use repository-scoped gh api REST calls.",
					"Host files outside the project (~/.kube, ~/.oci, ~/.ssh, ~/.pi, ~/Library, /mnt/c, /Volumes), host environment variables, and non-allowlisted network hosts are unavailable inside the VM.",
				].join("\n"),
			};
		}
	});
}
