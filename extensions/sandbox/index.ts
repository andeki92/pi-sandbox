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
	expandHomePath,
	GITHUB_SECRET_HOSTS,
	loadEgressPolicy,
	loadSandboxConfig,
	type ReadOnlyHostMount,
	resolveBackendConfig,
	resolveGitHubAuth,
	resolveHostGitIdentity,
	sandboxConfigDir,
} from "./policy.ts";
import { GUEST_BIN_DIR, handleBridgeRequest, isBridgeRequest, loadHostCommands, writeGuestShims } from "./bridge.ts";
import { GUEST_GIT_EXCLUDES_DIR, GUEST_GIT_EXCLUDES_FILE, guestGitConfigArgv, stageHostExcludes } from "./git-excludes.ts";
import { protectWorkspace } from "./protect.ts";
import { decideTool, loadToolPolicy, type ToolPolicy } from "./tools.ts";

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
	let activeHostCommands: string[] = [];
	let shimDir: string | undefined;
	let excludesDir: string | undefined;
	let activeGitExcludes: string | null = null;
	// Deny every host tool until the config has loaded.
	let activeToolPolicy: ToolPolicy = { allow: [], ask: [], deny: [] };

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
		activeToolPolicy = loadToolPolicy(sandboxConfig);
		const hostCommands = loadHostCommands(sandboxConfig);
		if (hostCommands.skipped.length > 0) {
			ctx?.ui.notify(`pi-sandbox: host commands not available: ${hostCommands.skipped.join("; ")}`, "warning");
		}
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
				// Host-command shims inside the VM: answered here, never sent anywhere.
				if (isBridgeRequest(request)) {
					return handleBridgeRequest(request, {
						commands: hostCommands.commands,
						guestWorkspace: backend.guestWorkspace,
						hostWorkspace: realLocalCwd,
						hostEnv: process.env,
					});
				}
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
		if (hostCommands.commands.length > 0) {
			shimDir = writeGuestShims(hostCommands.commands);
		}

		ctx?.ui.setStatus(
			"gondolin",
			ctx.ui.theme.fg("accent", `Sandbox: starting (${backend.vmm})`),
		);

		const vfsMounts: Record<string, VirtualProvider> = {
			// Read-write, except paths the host later runs code from (protect.ts).
			[backend.guestWorkspace]: protectWorkspace(new RealFSProvider(realLocalCwd), sandboxConfig.workspace.protect),
		};
		for (const mount of skillMounts) {
			vfsMounts[mount.guestDir] = new ReadonlyProvider(new RealFSProvider(mount.realHostDir));
		}
		if (shimDir) vfsMounts[GUEST_BIN_DIR] = new ReadonlyProvider(new RealFSProvider(shimDir));
		// The host's global gitignore, read-only; the rest of its git config stays on the host.
		// This start owns the copy until the VM is up, and removes it if the start fails.
		const excludes = stageHostExcludes(process.env, {
			projectDir: realLocalCwd,
			credentialPaths: [
				sandboxConfigDir(process.env),
				...(sandboxConfig.github.tokenFile ? [expandHomePath(sandboxConfig.github.tokenFile)] : []),
				...(process.env.GH_CONFIG_DIR ? [path.resolve(process.env.GH_CONFIG_DIR)] : []),
			],
		});
		if (excludes.warning) ctx?.ui.notify(`pi-sandbox: ${excludes.warning}`, "warning");
		if (excludes.dir) vfsMounts[GUEST_GIT_EXCLUDES_DIR] = new ReadonlyProvider(new RealFSProvider(excludes.dir));
		const dropExcludes = () => {
			if (!excludes.dir) return;
			try {
				fs.rmSync(excludes.dir, { recursive: true, force: true });
			} catch {
				// Never hide the boot error behind a temp dir that won't go.
			}
		};

		let created: VM;
		let gitExcludes: string | null = null;
		try {
			created = await VM.create({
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
			if (excludes.dir) {
				// /root is the guest's tmpfs home, so this is its global config, and the agent can still add to it.
				const set = await created
					.exec(guestGitConfigArgv(), { env: guestEnv })
					.catch((error: unknown) => ({ exitCode: -1, stderr: String(error) }));
				gitExcludes = `${excludes.source} -> ${GUEST_GIT_EXCLUDES_FILE}`;
				if (set.exitCode !== 0) {
					// Still mounted and readable, so say so rather than "none".
					gitExcludes += " (mounted, but the guest's core.excludesFile is not set)";
					ctx?.ui.notify(`pi-sandbox: could not set the guest's core.excludesFile: ${set.stderr.trim()}`, "warning");
				}
			}
		} catch (error) {
			dropExcludes();
			throw error;
		}
		if (excludesDir) fs.rmSync(excludesDir, { recursive: true, force: true });
		excludesDir = excludes.dir;
		activeGitExcludes = gitExcludes;
		vm = created;
		activeBackend = backend;
		activeGuestEnv = guestEnv;
		activeAllowedHosts = egress.allowedHosts;
		activeAllowedRepos = egress.allowedGitHubRepos;
		activeEgressSource = egress.source;
		activeConfigFiles = sandboxConfig.loadedFiles;
		activeGhAuthSource = ghAuth?.source ?? null;
		activeSkillMounts = skillMounts;
		activeHostCommands = hostCommands.commands.map((c) => c.name);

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
		try {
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
		} finally {
			// After the VM is down, and never in its way: what's left behind is only a temp dir.
			for (const dir of [shimDir, excludesDir]) {
				if (!dir) continue;
				try {
					fs.rmSync(dir, { recursive: true, force: true });
				} catch {}
			}
			shimDir = undefined;
			excludesDir = undefined;
		}
	});

	// Host-side tools: deny > ask > allow, anything unlisted denied (see tools.ts).
	// Nested calls (codemode, tool_search) come through here too.
	const approvedForSession = new Set<string>();
	pi.on("tool_call", async (event, ctx) => {
		const name = event.toolName;
		if (name === "subagent") {
			const input = event.input as Record<string, unknown> | undefined;
			if (input && input.async === false) {
				return {
					block: true,
					reason:
						"Blocked by pi-sandbox: foreground subagents (async: false) do not load ambient extensions and would bypass the sandbox. Run background subagents (async: true) instead.",
				};
			}
		}

		const verdict = decideTool(name, activeToolPolicy);
		if (verdict.decision === "allow") return undefined;
		if (verdict.decision === "ask") {
			if (approvedForSession.has(name)) return undefined;
			if (!ctx.hasUI) {
				return { block: true, reason: `Blocked by pi-sandbox: "${name}" runs on the host and needs approval, but there is no UI to ask.` };
			}
			const preview = JSON.stringify(event.input ?? {}).slice(0, 400);
			const once = "Allow once";
			const session = `Allow ${name} for this session`;
			const choice = await ctx.ui.select(`"${name}" runs on the host, outside the sandbox.\n\n${preview}`, [once, session, "Deny"]);
			if (choice === once) return undefined;
			if (choice === session) {
				approvedForSession.add(name);
				return undefined;
			}
			return { block: true, reason: `Blocked by pi-sandbox: the user declined running "${name}" on the host.` };
		}
		const why = verdict.rule === "default" ? "host tools are denied unless listed" : `denied by "${verdict.rule}"`;
		return {
			block: true,
			reason: `Blocked by pi-sandbox: "${name}" runs on the host, outside the sandbox (${why}). It can be allowed under [tools] in ~/.config/pi-sandbox/sandbox.toml; do not retry it.`,
		};
	});

	// Keep denied host tools out of the model's tool list (the gate above still applies).
	function hideDeniedTools(): void {
		const active = pi.getActiveTools();
		const visible = active.filter((n) => decideTool(n, activeToolPolicy).decision !== "deny");
		if (visible.length !== active.length) pi.setActiveTools(visible);
	}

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
					`Global gitignore (ro): ${activeGitExcludes ?? "none"}`,
					`Guest shell: ${shellPath}`,
					`GitHub auth (host-substituted placeholder): ${activeGhAuthSource ?? "none (configure [github] in ~/.config/pi-sandbox/sandbox.toml or sandbox.local.toml)"}`,
					`GitHub repo allowlist: ${activeAllowedRepos.length > 0 ? activeAllowedRepos.join(", ") : "(empty — all GitHub repository access denied)"}`,
					`Host commands (bridge): ${activeHostCommands.join(", ") || "none"}`,
					`Host tools: allow ${activeToolPolicy.allow.join(", ") || "-"}; ask ${activeToolPolicy.ask.join(", ") || "-"}; deny ${activeToolPolicy.deny.join(", ") || "-"} (everything else denied)`,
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
		inGuest: (g: GuestContext, signal?: AbortSignal) => ToolDefinition<P, D, S>,
	): void {
		pi.registerTool<P, D, S>({
			...base,
			async execute(id, params, signal, onUpdate, ctx) {
				return inGuest(await guest(ctx), signal).execute(id, params, signal, onUpdate, ctx);
			},
		});
	}
	const noEnv = { exposeSessionEnvironment: false } as const;
	route(createReadToolDefinition(localCwd), (g) => createReadToolDefinition(g.guestWorkspace, { operations: guestReadOps(g) }));
	route(createWriteToolDefinition(localCwd), (g) => createWriteToolDefinition(g.guestWorkspace, { operations: guestWriteOps(g) }));
	route(createEditToolDefinition(localCwd), (g) => createEditToolDefinition(g.guestWorkspace, { operations: guestEditOps(g) }));
	route(createLsToolDefinition(localCwd), (g) => createLsToolDefinition(g.guestWorkspace, { operations: guestLsOps(g) }));
	route(createFindToolDefinition(localCwd), (g, signal) => createFindToolDefinition(g.guestWorkspace, { operations: guestFindOps(g, signal) }));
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
		hideDeniedTools();
		const workspace = activeBackend?.guestWorkspace ?? "/workspace";
		if (event.systemPromptOptions) {
			const ghNote = activeGhAuthSource
				? "GitHub CLI (`gh`) and HTTPS `git` are authenticated via host-substituted secret placeholders (never print or attempt to extract real tokens; use `gh` for GitHub workflows and repository-scoped `gh api` REST calls; local git and gh-authenticated git transports remain available)."
				: "GitHub token injection is not enabled for this session (use gh for GitHub workflows; configure host-side authentication; `[github] allowed_repos` combines global and local config rules; an empty combined allowlist denies public and private repository access).";
			event.systemPromptOptions.sections = {
				...event.systemPromptOptions.sections,
				gondolin_sandbox: [
					`Built-in file and shell tools run inside an isolated Gondolin Linux micro-VM (${activeBackend?.vmm ?? "krun"}, image ${activeBackend?.imagePath ?? "alpine-base"}).`,
					`The project working directory is mounted read-write at ${workspace}, except paths the host runs code from: .git/hooks, .git/config and the .git directory itself, .vscode, .idea, .pi, .claude, .agents, .mcp.json, mise.toml and shell startup files are read-only (writes fail with EACCES). Ask the user to change those; clone other repositories under /tmp, not into the project.`,
					ghNote,
					...(activeHostCommands.length > 0
						? [`These commands run on the host through pi-sandbox, from inside the project only: ${activeHostCommands.join(", ")}. Use them in place of direct alternatives where they exist.`]
						: []),
					"Use gh-first GitHub workflows. Repository access is host-enforced for every client; an empty combined allowed_repos denies all GitHub access. GraphQL and repository discovery are blocked; use repository-scoped gh api REST calls.",
					"Tools other than the built-in file and shell tools run on the host; the sandbox blocks those not allowed in its [tools] policy. A blocked tool stays blocked: do not retry it or work around it.",
					"Host files outside the project (credential stores such as ~/.ssh, ~/.aws, ~/.config/gh, ~/.pi, macOS ~/Library, and host drives), host environment variables, and non-allowlisted network hosts are unavailable inside the VM.",
				].join("\n"),
			};
		}
	});
}
