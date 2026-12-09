// End-to-end check of the default-deny tool policy, driven over Pi's RPC mode
// with the scripted model in fixtures/probe.ts. Run by `pi-sandbox verify`.
//
// Usage: node tool-policy.mjs <pi-binary> <workspace> <marker-file>
// The caller sets PI_CODING_AGENT_DIR / PI_SANDBOX_CONFIG_DIR (with [tools]
// allow = ["host_probe_allowed"], ask = ["host_probe_ask"]) and
// PI_SANDBOX_PROBE_MARKER=<marker-file>. Prints PASS:/FAIL: lines.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const [piBin, workspace, marker] = process.argv.slice(2);
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "probe.ts");

const child = spawn(piBin, ["--mode", "rpc", "--no-session", "-e", fixture, "--model", "pi-sandbox-probe/probe"], {
	cwd: workspace,
	stdio: ["pipe", "pipe", "pipe"],
	env: process.env,
});
let stderr = "";
child.stderr.on("data", (d) => (stderr += d));

const waiters = [];
let uiAnswer = "Deny";
const uiAsked = [];
const toolEnds = [];
readline.createInterface({ input: child.stdout }).on("line", (line) => {
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	if (msg.type === "extension_ui_request" && msg.method === "select") {
		uiAsked.push(msg.title ?? "");
		child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: msg.id, value: uiAnswer })}\n`);
	}
	if (msg.type === "tool_execution_end") toolEnds.push(msg);
	for (const w of [...waiters]) if (w.match(msg)) (waiters.splice(waiters.indexOf(w), 1), w.resolve(msg));
});
const waitFor = (match, ms = 60000) =>
	new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error(`timeout; stderr=${stderr.slice(-500)}`)), ms);
		waiters.push({ match, resolve: (m) => (clearTimeout(t), resolve(m)) });
	});
async function prompt(text) {
	const settled = waitFor((m) => m.type === "agent_settled");
	child.stdin.write(`${JSON.stringify({ type: "prompt", message: text })}\n`);
	await settled;
}
const ran = () => (fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim().split("\n").filter(Boolean) : []);
const resultText = (m) => JSON.stringify(m?.result ?? "");
let failures = 0;
const check = (name, ok, detail) => {
	console.log(`${ok ? "PASS" : "FAIL"}: ${name}${ok ? "" : ` -> ${detail}`}`);
	if (!ok) failures++;
};

try {
	await prompt("call host_probe {}");
	let end = toolEnds.at(-1);
	check(
		"unlisted host tool is hidden from the model and never runs",
		!ran().includes("host_probe") && /not found|Blocked by pi-sandbox/.test(resultText(end)),
		resultText(end),
	);

	await prompt("call host_probe_allowed {}");
	check("host tool in [tools] allow runs", ran().includes("host_probe_allowed"), JSON.stringify(ran()));

	uiAnswer = "Deny";
	await prompt("call host_probe_ask {}");
	check("host tool in [tools] ask prompts, and a denial blocks it", uiAsked.length === 1 && !ran().includes("host_probe_ask"), `asked=${uiAsked.length} ran=${ran()}`);

	uiAnswer = "Allow once";
	await prompt("call host_probe_ask {}");
	check("an approval in the prompt lets it run once", uiAsked.length === 2 && ran().includes("host_probe_ask"), `asked=${uiAsked.length} ran=${ran()}`);

	const before = ran().length;
	await prompt(`call codemode ${JSON.stringify({ code: "try { await tools.host_probe_deferred({}); text('ran'); } catch (e) { text('blocked: ' + e.message); }" })}`);
	end = toolEnds.find((m) => m.toolName === "codemode") ?? toolEnds.at(-1);
	check("a deferred host tool called from codemode is blocked by the gate", ran().length === before && /blocked: .*Blocked by pi-sandbox/s.test(resultText(end)), resultText(end));
} catch (error) {
	check("tool policy session ran", false, String(error));
} finally {
	child.kill("SIGTERM");
}
process.exit(failures ? 1 : 0);
