import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFindToolDefinition } from "@earendil-works/pi-coding-agent";
import { GUEST_PATH } from "./env.ts";
import {
	createRgGrepCollector,
	executeGuestGrep,
	guestFindOps,
	matchesFindPattern,
	RG_MISSING_MESSAGE,
	runGuestRg,
} from "./guest-ops.ts";

// A stand-in for the Gondolin VM that runs each exec on this machine, so the real
// ripgrep, the pid-and-kill stop and the exit-127 path are all exercised.
function localVm() {
	return {
		fs: {
			stat: (p) => fs.promises.stat(p),
			access: (p) => fs.promises.access(p),
		},
		exec(argv, opts = {}) {
			const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
			const queue = [];
			let wake;
			let open = 2;
			const push = (stream) => (data) => {
				queue.push({ stream, data, text: data.toString() });
				wake?.();
			};
			const end = () => {
				open--;
				wake?.();
			};
			child.stdout.on("data", push("stdout")).on("end", end);
			child.stderr.on("data", push("stderr")).on("end", end);
			const done = new Promise((resolve, reject) => {
				child.on("error", reject);
				child.on("close", (code, signal) => resolve({ exitCode: code ?? 128, signal }));
			});
			return {
				async *output() {
					while (true) {
						if (queue.length) yield queue.shift();
						else if (open === 0) return;
						else await new Promise((r) => (wake = r));
					}
				},
				then: (a, b) => done.then(a, b),
				catch: (b) => done.catch(b),
			};
		},
	};
}

function workspace() {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guest-ops-")));
	const write = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text);
	};
	execFileSync("git", ["init", "-q", dir]);
	write(".gitignore", "ignored/\nscratch.ts\n");
	write("src/app.ts", "const a = 1;\nenum ProposalKind {}\nconst b = 2;\n");
	write("src/Readme.MD", "proposalkind in prose\n");
	write(".github/ci.yml", "enum ProposalKind\n");
	write("ignored/copy.ts", "enum ProposalKind {}\n");
	write("scratch.ts", "enum ProposalKind {}\n");
	write(".git/stray.txt", "enum ProposalKind\n");
	return { dir, write };
}

function guest(dir, env = { PATH: GUEST_PATH }) {
	return {
		vm: localVm(),
		localCwd: dir,
		realLocalCwd: dir,
		guestWorkspace: dir,
		skillMounts: [],
		shellPath: "/bin/sh",
		guestEnv: env,
	};
}

const text = (result) => result.content.map((c) => c.text).join("");

test("grep leaves out gitignored files and .git, and prints paths relative to the search root", async () => {
	const { dir } = workspace();
	const out = text(await executeGuestGrep(guest(dir), { pattern: "enum ProposalKind" }));
	assert.deepEqual(out.split("\n").sort(), [".github/ci.yml:1: enum ProposalKind", "src/app.ts:2: enum ProposalKind {}"]);
});

test("grep maps literal, ignoreCase, glob and context onto rg", async () => {
	const { dir } = workspace();
	const g = guest(dir);
	assert.equal(
		text(await executeGuestGrep(g, { pattern: "proposalkind", ignoreCase: true, glob: "*.MD" })),
		"src/Readme.MD:1: proposalkind in prose",
	);
	assert.equal(text(await executeGuestGrep(g, { pattern: "a.=", literal: true })), "No matches found");
	assert.equal(
		text(await executeGuestGrep(g, { pattern: "ProposalKind", glob: "./src/*.ts", context: 1 })),
		"src/app.ts-1- const a = 1;\nsrc/app.ts:2: enum ProposalKind {}\nsrc/app.ts-3- const b = 2;",
	);
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", path: "src/app.ts" })), "app.ts:2: enum ProposalKind {}");
});

test("grep stops at the limit and says so", async () => {
	const { dir, write } = workspace();
	write("many.txt", "hit\n".repeat(50));
	const result = await executeGuestGrep(guest(dir), { pattern: "hit", limit: 3 });
	assert.equal(
		text(result),
		"many.txt:1: hit\nmany.txt:2: hit\nmany.txt:3: hit\n\n[3 matches limit reached. Use limit=6 for more, or refine pattern]",
	);
	assert.equal(result.details.matchLimitReached, 3);
});

test("grep reports a missing path and a bad pattern", async () => {
	const { dir } = workspace();
	await assert.rejects(executeGuestGrep(guest(dir), { pattern: "x", path: "nope" }), /Path not found/);
	await assert.rejects(executeGuestGrep(guest(dir), { pattern: "(" }), /regex parse error/);
});

test("an image without rg gets an error naming build-image", async () => {
	const { dir } = workspace();
	await assert.rejects(executeGuestGrep(guest(dir, { PATH: "/nonexistent" }), { pattern: "x" }), {
		message: RG_MISSING_MESSAGE,
	});
});

test("stopping early and aborting both end rg instead of leaving it running", async () => {
	const { dir } = workspace();
	const g = guest(dir);
	// Without a stop this search never ends.
	const endless = ["--text", "--line-buffered", "--no-filename", ".", "/dev/urandom"];
	const stopped = await runGuestRg(g.vm, endless, { cwd: dir, env: g.guestEnv }, () => false);
	assert.equal(stopped.stopped, true);

	const controller = new AbortController();
	setTimeout(() => controller.abort(), 200);
	await assert.rejects(
		runGuestRg(g.vm, endless, { cwd: dir, env: g.guestEnv, signal: controller.signal }, () => true),
		/Operation aborted/,
	);
});

test("the collector keeps the last match's trailing context, as Pi's host grep does", () => {
	const lines = [];
	const collector = createRgGrepCollector({ limit: 1, context: 1, formatPath: (p) => p });
	const ev = (type, n, t) => JSON.stringify({ type, data: { path: { text: "f" }, line_number: n, lines: { text: `${t}\n` } } });
	for (const l of [ev("match", 1, "a"), ev("context", 2, "b"), ev("match", 3, "c")]) lines.push(collector.onLine(l));
	assert.deepEqual(lines, [true, true, false]);
	assert.equal(text(collector.result()), "f:1: a\nf-2- b\n\n[1 matches limit reached. Use limit=2 for more, or refine pattern]");
});

test("find matches fd's glob rules: name or anchored path, dotfiles, smart case", () => {
	assert.equal(matchesFindPattern("a/b/c.ts", "/w/a/b/c.ts", "*.ts"), true);
	assert.equal(matchesFindPattern(".github/ci.yml", "/w/.github/ci.yml", "**/*.yml"), true);
	assert.equal(matchesFindPattern(".env", "/w/.env", "*"), true);
	assert.equal(matchesFindPattern(".env", "/w/.env", ".env"), true);
	assert.equal(matchesFindPattern("src/a.ts", "/w/src/a.ts", "./src/*.ts"), true);
	assert.equal(matchesFindPattern("pkg/src/a.ts", "/w/pkg/src/a.ts", "src/*.ts"), false);
	assert.equal(matchesFindPattern("pkg/src/a.ts", "/w/pkg/src/a.ts", "/w/**/a.ts"), true);
	assert.equal(matchesFindPattern("README.md", "/w/README.md", "readme.md"), true);
	assert.equal(matchesFindPattern("readme.md", "/w/readme.md", "README.md"), false);
});

test("find leaves out gitignored files, even ones its pattern matches", async () => {
	const { dir } = workspace();
	const find = createFindToolDefinition(dir, { operations: guestFindOps(guest(dir)) });
	const run = async (params) => text(await find.execute("id", params, undefined, undefined, undefined));
	assert.deepEqual((await run({ pattern: "*.ts" })).split("\n"), ["src/app.ts"]);
	assert.deepEqual((await run({ pattern: "*" })).split("\n").sort(), [".github/ci.yml", ".gitignore", "src/Readme.MD", "src/app.ts"]);
	assert.equal(await run({ pattern: "*", path: "src", limit: 1 }).then((o) => o.split("\n\n")[1]), "[1 results limit reached]");
	// A file as the search root never reaches rg, whose shell would exit 127 on the chdir.
	await assert.doesNotReject(run({ pattern: "app.ts", path: "src/app.ts" }));
});

test("find honours .gitignore outside a git repository too", async () => {
	const { dir } = workspace();
	fs.rmSync(path.join(dir, ".git"), { recursive: true });
	const results = await guestFindOps(guest(dir)).glob("*.ts", dir, { ignore: [], limit: 10 });
	assert.deepEqual(results, [path.join(dir, "src/app.ts")]);
});
