// End-to-end check that the guest grep and find honour .gitignore and stay fast on a
// tree with a large ignored directory (#6), driven over Pi's RPC mode with the
// scripted model in fixtures/probe.ts. Run by `pi-sandbox verify`.
//
// Usage: node guest-search.mjs <pi-binary> <workspace>
// The workspace is a git repository whose .gitignore lists ignored/, which holds
// many files containing SEARCH_NEEDLE; src/real.ts holds it once. Prints PASS:/FAIL: lines.
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const [piBin, workspace] = process.argv.slice(2);
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "probe.ts");
const BOUND_MS = 30_000;

const child = spawn(piBin, ["--mode", "rpc", "--no-session", "-e", fixture, "--model", "pi-sandbox-probe/probe"], {
	cwd: workspace,
	stdio: ["pipe", "pipe", "pipe"],
	env: process.env,
});
let stderr = "";
child.stderr.on("data", (d) => (stderr += d));

const waiters = [];
// A launcher that cannot start, or a Pi that exits, fails the pending call and every later one.
let gone;
const fail = (error) => {
	gone ??= error;
	for (const w of waiters.splice(0)) w.reject(gone);
};
child.on("error", fail);
child.stdin.on("error", fail);
child.on("close", (code, signal) => fail(new Error(`pi exited (${signal ?? code}); stderr=${stderr.slice(-500)}`)));
const starts = new Map();
const ends = [];
readline.createInterface({ input: child.stdout }).on("line", (line) => {
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	if (msg.type === "tool_execution_start") starts.set(msg.toolCallId, performance.now());
	// A call without its start event is not timed: Infinity fails the bound.
	if (msg.type === "tool_execution_end") {
		const start = starts.get(msg.toolCallId);
		ends.push({ ...msg, ms: start === undefined ? Infinity : performance.now() - start });
	}
	for (const w of [...waiters]) if (w.match(msg)) (waiters.splice(waiters.indexOf(w), 1), w.resolve(msg));
});
async function call(tool, args) {
	if (gone) throw gone;
	// Only this prompt's events count, so an earlier call's result or timing is never reused.
	const from = ends.length;
	const settled = new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error(`timeout; stderr=${stderr.slice(-500)}`)), 180_000);
		waiters.push({
			match: (m) => m.type === "agent_settled",
			resolve: (m) => (clearTimeout(t), resolve(m)),
			reject: (e) => (clearTimeout(t), reject(e)),
		});
	});
	child.stdin.write(`${JSON.stringify({ type: "prompt", message: `call ${tool} ${JSON.stringify(args)}` })}\n`);
	await settled;
	const end = ends.slice(from).findLast((e) => e.toolName === tool);
	return { text: (end?.result?.content ?? []).map((c) => c.text ?? "").join(""), ms: end?.ms ?? Infinity };
}
let failures = 0;
const check = (name, ok, detail) => {
	console.log(`${ok ? "PASS" : "FAIL"}: ${name}${ok ? "" : ` -> ${detail}`}`);
	if (!ok) failures++;
};

try {
	const grep = await call("grep", { pattern: "SEARCH_NEEDLE" });
	check("guest grep returns no match from a gitignored directory, and runs the image's rg, not a host-command shim", grep.text.trim() === "src/real.ts:1: SEARCH_NEEDLE", grep.text.slice(0, 300));
	check(`guest grep finishes within ${BOUND_MS / 1000}s on a tree with a large ignored directory`, grep.ms < BOUND_MS, `${grep.ms}ms`);

	const find = await call("find", { pattern: "*.txt" });
	check("guest find lists no file from a gitignored directory", find.text.trim() === "src/notes.txt", find.text.slice(0, 300));
	check(`guest find finishes within ${BOUND_MS / 1000}s on a tree with a large ignored directory`, find.ms < BOUND_MS, `${find.ms}ms`);
} catch (error) {
	check("guest search session ran", false, String(error));
} finally {
	child.kill("SIGTERM");
}
process.exit(failures ? 1 : 0);
