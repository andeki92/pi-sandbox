import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSandboxConfig } from "./config.ts";
import { decideTool, loadToolPolicy } from "./tools.ts";

const policy = (allow = [], ask = [], deny = []) => ({ allow, ask, deny });

test("tools routed into the VM and the codemode meta-tools are allowed without config", () => {
	for (const name of ["read", "write", "edit", "bash", "grep", "find", "ls", "codemode", "tool_search"]) {
		assert.equal(decideTool(name, policy()).decision, "allow", name);
	}
});

test("every other tool runs on the host and is denied by default", () => {
	for (const name of ["web_search", "powershell", "mcp__github__create_issue", "todo"]) {
		const verdict = decideTool(name, policy());
		assert.equal(verdict.decision, "deny", name);
		assert.equal(verdict.rule, "default");
	}
});

test("deny beats ask beats allow, whatever the order or specificity", () => {
	const p = policy(["web_*", "mcp__*"], ["web_search"], ["web_search", "mcp__evil__*"]);
	assert.equal(decideTool("web_search", p).decision, "deny");
	assert.equal(decideTool("web_fetch", p).decision, "allow");
	assert.equal(decideTool("mcp__evil__run", p).decision, "deny");
	assert.equal(decideTool("mcp__github__get_issue", p).decision, "allow");
	assert.equal(decideTool("fetch_content", policy([], ["fetch_content"])).decision, "ask");
});

test("deny can also switch off a routed tool", () => {
	assert.equal(decideTool("bash", policy([], [], ["bash"])).decision, "deny");
});

test("globs match whole names only", () => {
	const p = policy(["web_*"]);
	assert.equal(decideTool("web_search", p).decision, "allow");
	assert.equal(decideTool("my_web_search", p).decision, "deny");
	assert.equal(decideTool("plannotator_submit_plan", policy(["plannotator_*"])).decision, "allow");
});

test("[tools] lists from sandbox.toml and sandbox.local.toml are combined", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tools-"));
	try {
		fs.writeFileSync(path.join(tmp, "sandbox.toml"), '[tools]\nallow = ["todo"]\nask = ["web_search"]\n');
		fs.writeFileSync(path.join(tmp, "sandbox.local.toml"), '[tools]\nallow = ["subagent"]\ndeny = ["web_search"]\n');
		const cfg = loadSandboxConfig({}, path.join(tmp, "sandbox.toml"));
		const p = loadToolPolicy(cfg);
		assert.deepEqual(p, { allow: ["todo", "subagent"], ask: ["web_search"], deny: ["web_search"] });
		assert.equal(decideTool("subagent", p).decision, "allow");
		assert.equal(decideTool("web_search", p).decision, "deny");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("an allow-everything rule or a malformed name fails closed", () => {
	for (const bad of [["*"], ["**"], ["web search"], [""], ["a/b"]]) {
		assert.throws(() => loadToolPolicy({ tools: { allow: bad, ask: [], deny: [] } }), /tools\.allow/, JSON.stringify(bad));
	}
	// Asking for or denying everything is fine.
	assert.doesNotThrow(() => loadToolPolicy({ tools: { allow: [], ask: ["*"], deny: ["*"] } }));
});

test("unknown sections and keys in sandbox.toml fail closed instead of being ignored", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tools-"));
	try {
		const file = path.join(tmp, "sandbox.toml");
		fs.writeFileSync(file, "[github]\nalowed_repos = []\n");
		assert.throws(() => loadSandboxConfig({}, file), /github\.alowed_repos/);
		fs.writeFileSync(file, "[tool]\nallow = []\n");
		assert.throws(() => loadSandboxConfig({}, file), /\[tool\]/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
