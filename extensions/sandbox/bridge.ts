// Host-command bridge: run named host binaries from inside the VM.
//
// For gateways that hold their own credentials and policy on the host (a forge
// CLI whose token lives in the Keychain, say), so the guest can use them
// without ever seeing the token. Each [host_commands.<name>] gets a shim in
// the guest at /usr/local/bin/<name>; the shim POSTs argv, cwd and stdin
// to a reserved hostname, which the HTTP hook answers on the host itself —
// the request never leaves the machine. The host runs only configured
// binaries, only from inside the workspace, with a minimal environment.
// Anything the guest can make such a command do, the sandboxed agent can do.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHomePath, type SandboxFileConfig } from "./config.ts";
import { isInsideHostPath } from "./mounts.ts";

export const BRIDGE_HOST = "host-bridge.pi-sandbox.internal";
export const BRIDGE_URL = `http://${BRIDGE_HOST}/v1/exec`;
/**
 * Where the shims are mounted. Empty in the pi-sandbox image and on PATH even
 * after a login shell's /etc/profile resets it; the read-only rootfs can't take
 * a new mount point. A custom image's own /usr/local/bin is hidden while host
 * commands are configured.
 */
export const GUEST_BIN_DIR = "/usr/local/bin";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEFAULT_TIMEOUT_SECONDS = 7200;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface HostCommand {
	name: string;
	/** Absolute host path of the binary. */
	path: string;
	/** When set, the first argument must be one of these. */
	subcommands?: string[];
	timeoutSeconds: number;
}

export interface HostCommandsResult {
	commands: HostCommand[];
	/** Configured commands left out, with why (binary missing, say). */
	skipped: string[];
}

/** Validates [host_commands]; a configured binary that doesn't exist on this machine is skipped, not fatal. */
export function loadHostCommands(cfg: Pick<SandboxFileConfig, "hostCommands">): HostCommandsResult {
	const commands: HostCommand[] = [];
	const skipped: string[] = [];
	for (const [name, spec] of Object.entries(cfg.hostCommands)) {
		if (!NAME_PATTERN.test(name)) throw new Error(`Invalid host_commands name ${JSON.stringify(name)}.`);
		if (!spec.path) throw new Error(`host_commands.${name}.path is required.`);
		if (spec.timeoutSeconds !== undefined && !(spec.timeoutSeconds > 0)) {
			throw new Error(`host_commands.${name}.timeout_seconds must be positive.`);
		}
		const resolved = expandHomePath(spec.path);
		try {
			fs.accessSync(resolved, fs.constants.X_OK);
		} catch {
			skipped.push(`${name} (${resolved} not found or not executable)`);
			continue;
		}
		commands.push({
			name,
			path: resolved,
			...(spec.subcommands ? { subcommands: spec.subcommands } : {}),
			timeoutSeconds: spec.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
		});
	}
	return { commands, skipped };
}

function shimSource(name: string): string {
	return `#!/usr/bin/env node
// pi-sandbox: runs "${name}" on the host (see [host_commands] in sandbox.toml).
const chunks = [];
if (!process.stdin.isTTY) for await (const c of process.stdin) chunks.push(c);
let res;
try {
	res = await fetch(${JSON.stringify(BRIDGE_URL)}, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: ${JSON.stringify(name)}, args: process.argv.slice(2), cwd: process.cwd(), stdin: Buffer.concat(chunks).toString("base64") }),
	});
} catch (e) {
	process.stderr.write("pi-sandbox: could not reach the host for ${name}: " + e.message + "\\n");
	process.exit(126);
}
if (!res.ok) {
	process.stderr.write("pi-sandbox: ${name} refused: " + (await res.text()) + "\\n");
	process.exit(126);
}
const r = await res.json();
process.stdout.write(Buffer.from(r.stdout, "base64"));
process.stderr.write(Buffer.from(r.stderr, "base64"));
process.exitCode = r.exitCode;
`;
}

/** Writes one executable shim per command into a fresh host directory, mounted read-only in the guest. */
export function writeGuestShims(commands: readonly HostCommand[]): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sandbox-bin-"));
	for (const c of commands) {
		fs.writeFileSync(path.join(dir, c.name), shimSource(c.name), { mode: 0o755 });
	}
	return dir;
}

/** Maps a guest path inside the workspace to the host; anything else is returned unchanged. */
export function toHostPath(p: string, guestWorkspace: string, hostWorkspace: string): string {
	if (p === guestWorkspace) return hostWorkspace;
	if (p.startsWith(`${guestWorkspace}/`)) return path.join(hostWorkspace, p.slice(guestWorkspace.length + 1));
	return p;
}

/** Translates guest workspace paths in an argument, alone or after `=` (`--file=/workspace/x`). */
export function translateArg(arg: string, guestWorkspace: string, hostWorkspace: string): string {
	const eq = arg.indexOf("=");
	if (eq > 0 && arg.startsWith("-")) {
		return `${arg.slice(0, eq + 1)}${toHostPath(arg.slice(eq + 1), guestWorkspace, hostWorkspace)}`;
	}
	return toHostPath(arg, guestWorkspace, hostWorkspace);
}

/** The only environment a host command gets: enough to find its tools and its own config. */
export function hostCommandEnv(hostEnv: NodeJS.ProcessEnv): Record<string, string> {
	const keep = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"];
	const env: Record<string, string> = { TERM: "dumb", PI_SANDBOX_HOST_COMMAND: "1" };
	for (const k of keep) if (hostEnv[k]) env[k] = hostEnv[k] as string;
	return env;
}

export interface BridgeContext {
	commands: readonly HostCommand[];
	guestWorkspace: string;
	hostWorkspace: string;
	hostEnv: NodeJS.ProcessEnv;
	onRun?: (name: string, args: string[]) => void;
}

const json = (status: number, body: unknown) =>
	new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "content-type": typeof body === "string" ? "text/plain" : "application/json" },
	});

export function isBridgeRequest(request: Request): boolean {
	try {
		return new URL(request.url).hostname === BRIDGE_HOST;
	} catch {
		return false;
	}
}

/** Answers a shim's request on the host. Refusals are 403 with the reason as text. */
export async function handleBridgeRequest(request: Request, ctx: BridgeContext): Promise<Response> {
	if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/exec") return json(404, "unknown bridge endpoint");
	let body: { name?: unknown; args?: unknown; cwd?: unknown; stdin?: unknown };
	try {
		body = await request.json();
	} catch {
		return json(400, "malformed request");
	}
	const command = ctx.commands.find((c) => c.name === body.name);
	if (!command) return json(403, `"${String(body.name)}" is not a configured host command`);
	if (!Array.isArray(body.args) || !body.args.every((a) => typeof a === "string")) return json(400, "args must be strings");
	if (typeof body.cwd !== "string") return json(400, "cwd missing");
	const args = body.args as string[];
	if (command.subcommands && !command.subcommands.includes(args[0] ?? "")) {
		return json(403, `${command.name} ${args[0] ?? ""} is not allowed here (allowed: ${command.subcommands.join(", ")})`);
	}
	const hostCwd = toHostPath(body.cwd, ctx.guestWorkspace, ctx.hostWorkspace);
	if (hostCwd === body.cwd || !isInsideHostPath(ctx.hostWorkspace, hostCwd)) {
		return json(403, `${command.name} runs only from inside the project (${ctx.guestWorkspace}), not ${body.cwd}`);
	}
	const hostArgs = args.map((a) => translateArg(a, ctx.guestWorkspace, ctx.hostWorkspace));
	ctx.onRun?.(command.name, args);
	const stdin = typeof body.stdin === "string" ? Buffer.from(body.stdin, "base64") : Buffer.alloc(0);

	const result = await new Promise<{ code: number; stdout: Buffer; stderr: Buffer }>((resolve) => {
		const child = execFile(
			command.path,
			hostArgs,
			{
				cwd: hostCwd,
				env: hostCommandEnv(ctx.hostEnv),
				encoding: "buffer",
				maxBuffer: MAX_OUTPUT_BYTES,
				timeout: command.timeoutSeconds * 1000,
			},
			(error, stdout, stderr) => {
				const code = error ? (typeof (error as any).code === "number" ? (error as any).code : 1) : 0;
				const extra = error && typeof (error as any).code !== "number" ? Buffer.from(`pi-sandbox: ${error.message}\n`) : Buffer.alloc(0);
				resolve({ code, stdout: stdout as Buffer, stderr: Buffer.concat([stderr as Buffer, extra]) });
			},
		);
		// A command that exits without reading stdin closes the pipe: EPIPE here must not
		// become an unhandled error in the Pi process.
		child.stdin?.on("error", () => {});
		child.stdin?.end(stdin);
	});
	return json(200, {
		exitCode: result.code,
		stdout: result.stdout.toString("base64"),
		stderr: result.stderr.toString("base64"),
	});
}
