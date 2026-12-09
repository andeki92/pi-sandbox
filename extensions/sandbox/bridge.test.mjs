import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	BRIDGE_URL,
	handleBridgeRequest,
	hostCommandEnv,
	isBridgeRequest,
	loadHostCommands,
	translateArg,
	writeGuestShims,
} from "./bridge.ts";
import { loadSandboxConfig } from "./config.ts";

const post = (body) => new Request(BRIDGE_URL, { method: "POST", body: JSON.stringify(body) });
const decode = async (res) => {
	const r = await res.json();
	return { ...r, stdout: Buffer.from(r.stdout, "base64").toString(), stderr: Buffer.from(r.stderr, "base64").toString() };
};

function withWorkspace(fn) {
	const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-ws-")));
	return Promise.resolve(fn(ws)).finally(() => fs.rmSync(ws, { recursive: true, force: true }));
}

test("[host_commands] parses, merges local over global, and rejects unknown keys", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-cfg-"));
	try {
		fs.writeFileSync(path.join(tmp, "sandbox.toml"), '[host_commands.1st]\npath = "~/.cargo/bin/1st"\nsubcommands = ["pr", "commit"]\n');
		fs.writeFileSync(path.join(tmp, "sandbox.local.toml"), "[host_commands.1st]\ntimeout_seconds = 60\n");
		const cfg = loadSandboxConfig({}, path.join(tmp, "sandbox.toml"));
		assert.deepEqual(cfg.hostCommands["1st"], { path: "~/.cargo/bin/1st", subcommands: ["pr", "commit"], timeoutSeconds: 60 });
		fs.writeFileSync(path.join(tmp, "sandbox.local.toml"), '[host_commands.1st]\nargs = ["x"]\n');
		assert.throws(() => loadSandboxConfig({}, path.join(tmp, "sandbox.toml")), /host_commands\.1st\.args/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("a configured binary missing on this machine is skipped, not fatal; bad names are", () => {
	const { commands, skipped } = loadHostCommands({ hostCommands: { echo: { path: "/bin/echo" }, gone: { path: "/nonexistent/gone" } } });
	assert.deepEqual(commands.map((c) => c.name), ["echo"]);
	assert.match(skipped[0], /^gone/);
	assert.throws(() => loadHostCommands({ hostCommands: { "../x": { path: "/bin/echo" } } }), /Invalid host_commands name/);
	assert.throws(() => loadHostCommands({ hostCommands: { x: {} } }), /path is required/);
});

test("guest workspace paths in arguments become host paths; other arguments stay", () => {
	assert.equal(translateArg("/workspace/notes/msg.txt", "/workspace", "/h/p"), "/h/p/notes/msg.txt");
	assert.equal(translateArg("--file=/workspace/m.txt", "/workspace", "/h/p"), "--file=/h/p/m.txt");
	assert.equal(translateArg("/workspacex", "/workspace", "/h/p"), "/workspacex");
	assert.equal(translateArg("pr", "/workspace", "/h/p"), "pr");
});

test("host commands get a minimal environment, never the host's secrets", () => {
	const env = hostCommandEnv({ PATH: "/usr/bin", HOME: "/h", GITHUB_TOKEN: "x", GIT_CONFIG_COUNT: "1", AWS_SECRET_ACCESS_KEY: "y" });
	assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH", "PI_SANDBOX_HOST_COMMAND", "TERM"]);
});

test("the bridge runs a configured command on the host, in the mapped directory, with stdin", () =>
	withWorkspace(async (ws) => {
		fs.mkdirSync(path.join(ws, "sub"));
		const ctx = { commands: loadHostCommands({ hostCommands: { pwd: { path: "/bin/pwd" }, cat: { path: "/bin/cat" } } }).commands, guestWorkspace: "/workspace", hostWorkspace: ws, hostEnv: process.env };
		const pwd = await decode(await handleBridgeRequest(post({ name: "pwd", args: [], cwd: "/workspace/sub", stdin: "" }), ctx));
		assert.equal(pwd.exitCode, 0);
		assert.equal(pwd.stdout.trim(), path.join(ws, "sub"));
		const cat = await decode(await handleBridgeRequest(post({ name: "cat", args: [], cwd: "/workspace", stdin: Buffer.from("hi").toString("base64") }), ctx));
		assert.equal(cat.stdout, "hi");
	}));

test("the bridge refuses unconfigured commands, other subcommands, and cwds outside the project", () =>
	withWorkspace(async (ws) => {
		const ctx = { commands: [{ name: "echo", path: "/bin/echo", subcommands: ["ok"], timeoutSeconds: 10 }], guestWorkspace: "/workspace", hostWorkspace: ws, hostEnv: process.env };
		assert.equal((await handleBridgeRequest(post({ name: "sh", args: [], cwd: "/workspace" }), ctx)).status, 403);
		assert.equal((await handleBridgeRequest(post({ name: "echo", args: ["self", "update"], cwd: "/workspace" }), ctx)).status, 403);
		assert.equal((await handleBridgeRequest(post({ name: "echo", args: ["ok"], cwd: "/tmp" }), ctx)).status, 403);
		assert.equal((await handleBridgeRequest(post({ name: "echo", args: ["ok"], cwd: "/workspace/../etc" }), ctx)).status, 403);
		const ok = await decode(await handleBridgeRequest(post({ name: "echo", args: ["ok"], cwd: "/workspace" }), ctx));
		assert.equal(ok.stdout, "ok\n");
	}));

test("non-zero exits come back as exit codes, not errors", () =>
	withWorkspace(async (ws) => {
		const ctx = { commands: [{ name: "false", path: "/usr/bin/false", timeoutSeconds: 10 }], guestWorkspace: "/workspace", hostWorkspace: ws, hostEnv: process.env };
		const r = await decode(await handleBridgeRequest(post({ name: "false", args: [], cwd: "/workspace", stdin: Buffer.alloc(256 * 1024, 120).toString("base64") }), ctx));
		assert.equal(r.exitCode, 1);
	}));

test("shims are executable and only bridge requests are recognised", () => {
	const dir = writeGuestShims([{ name: "1st", path: "/x", timeoutSeconds: 1 }]);
	try {
		const st = fs.statSync(path.join(dir, "1st"));
		assert.equal(st.mode & 0o111, 0o111);
		assert.match(fs.readFileSync(path.join(dir, "1st"), "utf8"), /host-bridge\.pi-sandbox\.internal/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(isBridgeRequest(new Request(BRIDGE_URL)), true);
	assert.equal(isBridgeRequest(new Request("https://github.com/")), false);
});
