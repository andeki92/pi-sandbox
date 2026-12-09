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
	GUEST_RG_PATH,
	guestFindOps,
	matchesFindPattern,
	RG_MISSING_MESSAGE,
	rgGrepArgs,
	runGuestRg,
} from "./guest-ops.ts";

// The tests run this machine's ripgrep (CI installs it), standing in for the image's.
const HOST_RG = (() => {
	try {
		return execFileSync("sh", ["-c", "command -v rg"], { encoding: "utf8" }).trim();
	} catch {
		throw new Error("these tests need ripgrep (rg) on PATH");
	}
})();

// A stand-in for the Gondolin VM that runs each exec on this machine, so the real
// ripgrep, the pid-and-kill stop and the exit-127 path are all exercised. Like
// Gondolin, aborting an exec only ends its output and rejects it on the host side:
// the process keeps running. Every kill the runner sends is recorded in `kills`;
// `kill: "fail"` or `kill: "hang"` stands in for a kill that cannot be delivered.
const children = new Set();
test.after(() => {
	for (const child of children) child.kill("SIGKILL");
});

function localVm({ kill, rgExit, onRgStart } = {}) {
	const kills = [];
	const rgPaths = [];
	const vm = {
		kills,
		rgPaths,
		killCutOff: false,
		fs: {
			stat: (p) => fs.promises.stat(p),
			access: (p) => fs.promises.access(p),
		},
		exec(argv, opts = {}) {
			if (argv[0] === "/bin/sh" && argv[2] === 'kill "$1"') {
				kills.push(argv[4]);
				if (kill === "fail") return Promise.resolve({ exitCode: 1 });
				if (kill === "hang") {
					return new Promise((_, reject) =>
						opts.signal?.addEventListener("abort", () => {
							vm.killCutOff = true;
							reject(new Error("exec aborted"));
						}),
					);
				}
			}
			// The runner asks for the image's rg; this machine's stands in for it.
			const runsRg = argv[0] === "/bin/sh" && argv[2].includes('exec "$0"');
			if (runsRg) {
				rgPaths.push(argv[3]);
				if (argv[3] === GUEST_RG_PATH) argv = [...argv.slice(0, 3), HOST_RG, ...argv.slice(4)];
				queueMicrotask(() => onRgStart?.());
			}
			const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
			children.add(child);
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
			child.stderr.on("data", push("stderr")).on("end", () => {
				// A forced exit stands in for a file rg could not read, with the message rg gives.
				if (runsRg && rgExit !== undefined) push("stderr")(Buffer.from("rg: ./locked: Permission denied\n"));
				end();
			});
			const done = new Promise((resolve, reject) => {
				child.on("error", reject);
				child.on("close", (code, signal) => {
					children.delete(child);
					resolve({ exitCode: runsRg && rgExit !== undefined ? rgExit : (code ?? 128), signal });
				});
				opts.signal?.addEventListener("abort", () => {
					open = 0;
					wake?.();
					reject(new Error("exec aborted"));
				});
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
	return vm;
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

function guest(dir, { env = { PATH: GUEST_PATH }, rgPath, vm = localVm() } = {}) {
	return {
		vm,
		rgPath,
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

test("rg stops reading a file one match past the limit", () => {
	const args = rgGrepArgs({ pattern: "x" }, ".", true, 2);
	assert.deepEqual(args.slice(args.indexOf("--max-count"), args.indexOf("--max-count") + 2), ["--max-count", "3"]);
});

test("a huge grep limit still gives rg a --max-count it accepts", async () => {
	const { dir } = workspace();
	assert.equal(text(await executeGuestGrep(guest(dir), { pattern: "enum ProposalKind {}", literal: true, limit: 1e21 })), "src/app.ts:2: enum ProposalKind {}");
});

test("a callback that throws stops rg first, then fails with its own error", async () => {
	const { dir, write } = workspace();
	write("big.txt", "line\n".repeat(20_000));
	const vm = localVm();
	const boom = new Error("pattern is too long");
	await assert.rejects(
		runGuestRg(vm, ["--no-filename", ".", "big.txt"], { cwd: dir, env: { PATH: GUEST_PATH } }, () => {
			throw boom;
		}),
		(error) => error === boom,
	);
	assert.equal(vm.kills.length, 1);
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
	await assert.rejects(executeGuestGrep(guest(dir, { rgPath: "/nonexistent/rg" }), { pattern: "x" }), {
		message: RG_MISSING_MESSAGE,
	});
});

test("stopping early and aborting both kill rg in the guest", async () => {
	const { dir, write } = workspace();
	write("big.txt", "line\n".repeat(20_000));
	// rg blocks opening a FIFO nothing writes to, so only a kill ends this search.
	const fifo = path.join(dir, "blocked");
	execFileSync("mkfifo", [fifo]);
	const blocked = ["--no-filename", ".", fifo];
	const opts = { cwd: dir, env: { PATH: GUEST_PATH }, rgPath: HOST_RG };
	const isPid = (pid) => /^\d+$/.test(pid);

	let vm = localVm();
	assert.equal((await runGuestRg(vm, ["--no-filename", ".", "big.txt"], opts, () => false)).stopped, true);
	assert.equal(vm.kills.length, 1);
	assert.ok(isPid(vm.kills[0]));

	vm = localVm();
	const late = new AbortController();
	setTimeout(() => late.abort(), 200);
	await assert.rejects(runGuestRg(vm, blocked, { ...opts, signal: late.signal }, () => true), /Operation aborted/);
	assert.equal(vm.kills.length, 1);

	// An abort before rg's pid has been read still kills it once the pid arrives.
	vm = localVm();
	const early = new AbortController();
	const pending = runGuestRg(vm, blocked, { ...opts, signal: early.signal }, () => true);
	early.abort();
	await assert.rejects(pending, /Operation aborted/);
	assert.equal(vm.kills.length, 1);

	// A kill that fails, or never answers, cuts the exec off rather than waiting on rg forever.
	for (const kill of ["fail", "hang"]) {
		vm = localVm({ kill });
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 100);
		const started = Date.now();
		await assert.rejects(runGuestRg(vm, blocked, { ...opts, signal: abort.signal, stopGraceMs: 300 }, () => true), /Operation aborted/);
		assert.equal(vm.kills.length, 1, kill);
		assert.ok(Date.now() - started < 5_000, kill);
		// The deadline lets go of the kill exec too, not only of the search.
		if (kill === "hang") assert.equal(vm.killCutOff, true);
	}
});

test("a kill still pending when rg exits on its own is let go, without waiting for the deadline", async () => {
	const { dir, write } = workspace();
	write("big.txt", "line\n".repeat(20_000));
	const vm = localVm({ kill: "hang" });
	const opts = { cwd: dir, env: { PATH: GUEST_PATH }, stopGraceMs: 60_000 };
	const started = Date.now();
	assert.equal((await runGuestRg(vm, ["--no-filename", ".", "big.txt"], opts, () => false)).stopped, true);
	assert.equal(vm.killCutOff, true);
	assert.ok(Date.now() - started < 30_000);
});

test("the kill is the guest shell's builtin, never a same-name host-command shim on PATH", async () => {
	const { dir } = workspace();
	const fifo = path.join(dir, "blocked");
	execFileSync("mkfifo", [fifo]);
	const shims = fs.mkdtempSync(path.join(os.tmpdir(), "shims-"));
	const marker = path.join(shims, "ran");
	fs.writeFileSync(path.join(shims, "kill"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
	const abort = new AbortController();
	setTimeout(() => abort.abort(), 200);
	const opts = { cwd: dir, env: { PATH: `${shims}:${GUEST_PATH}` }, rgPath: HOST_RG, signal: abort.signal, stopGraceMs: 60_000 };
	// The real kill must end rg: a shim would leave it blocked until the long grace period.
	await assert.rejects(runGuestRg(localVm(), ["--no-filename", ".", fifo], opts, () => true), /Operation aborted/);
	assert.equal(fs.existsSync(marker), false);
});

test("a record split across many chunks arrives whole", async () => {
	const { dir, write } = workspace();
	const long = "x".repeat(4 * 1024 * 1024);
	write("long.txt", `${long}\nshort\n`);
	const records = [];
	await runGuestRg(localVm(), ["--no-filename", "--no-line-number", ".", "long.txt"], { cwd: dir, env: {}, rgPath: HOST_RG }, (r) => {
		records.push(r);
		return true;
	});
	assert.deepEqual(records.map((r) => r.length), [long.length, 5]);
});

test("the image's ripgrep runs by absolute path, never a same-name host-command shim on PATH", async () => {
	assert.equal(GUEST_RG_PATH, "/usr/bin/rg");
	const { dir } = workspace();
	const shims = fs.mkdtempSync(path.join(os.tmpdir(), "shims-"));
	fs.writeFileSync(path.join(shims, "rg"), "#!/bin/sh\necho SHIM\n", { mode: 0o755 });
	const g = guest(dir, { env: { PATH: `${shims}:${GUEST_PATH}` } });
	assert.match(text(await executeGuestGrep(g, { pattern: "enum ProposalKind" })), /src\/app\.ts:2:/);
	// No override: the runner itself asks for the image's rg by its absolute path.
	assert.deepEqual(g.vm.rgPaths, [GUEST_RG_PATH]);
});

test("an including grep glob never brings back gitignored files or .git", async () => {
	const { dir } = workspace();
	const g = guest(dir);
	const out = text(await executeGuestGrep(g, { pattern: "enum ProposalKind", glob: "**" }));
	assert.deepEqual(out.split("\n").sort(), [".github/ci.yml:1: enum ProposalKind", "src/app.ts:2: enum ProposalKind {}"]);
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", glob: "*.ts" })), "src/app.ts:2: enum ProposalKind {}");
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", glob: "!*.ts" })), ".github/ci.yml:1: enum ProposalKind");
	// A searched file is matched by its name, as rg does.
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", path: "src/app.ts", glob: "*.md" })), "No matches found");
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", path: "src/app.ts", glob: "*.ts" })), "app.ts:2: enum ProposalKind {}");
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", path: "src/app.ts", glob: "!*.ts" })), "No matches found");
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", path: "src/app.ts", glob: "!*.md" })), "app.ts:2: enum ProposalKind {}");
	// ...and only once, so an absolute glob that names it still finds it.
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", path: "src/app.ts", glob: `${dir}/src/*.ts` })), "app.ts:2: enum ProposalKind {}");
});

test("a grep glob with a leading slash is anchored at the search root, as in rg", async () => {
	const { dir } = workspace();
	const g = guest(dir);
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", glob: "/src/*.ts" })), "src/app.ts:2: enum ProposalKind {}");
	assert.equal(text(await executeGuestGrep(g, { pattern: "ProposalKind", glob: "/*.ts" })), "No matches found");
});

test("grep matches at the end of a line in CRLF and LF files alike", async () => {
	const { dir, write } = workspace();
	write("crlf.txt", "needle\r\nother\r\n");
	write("lf.txt", "needle\nother\n");
	const out = text(await executeGuestGrep(guest(dir), { pattern: "needle$" }));
	assert.deepEqual(out.split("\n").sort(), ["crlf.txt:1: needle", "lf.txt:1: needle"]);
});

test("a file rg cannot read keeps the matches from the rest, and says so", async () => {
	const { dir, write } = workspace();
	const partial = await executeGuestGrep(guest(dir, { vm: localVm({ rgExit: 2 }) }), { pattern: "enum ProposalKind {}", literal: true });
	assert.equal(text(partial), "src/app.ts:2: enum ProposalKind {}\n\n[Some files could not be searched: rg: ./locked: Permission denied]");
	// A read error is kept when grep also stops at its limit.
	// One file with several matches, so which file rg's threads report first doesn't matter.
	write("many.txt", "hit\n".repeat(5));
	const both = text(await executeGuestGrep(guest(dir, { vm: localVm({ rgExit: 2 }) }), { pattern: "^hit$", limit: 1 }));
	assert.equal(
		both,
		"many.txt:1: hit\n\n[1 matches limit reached. Use limit=2 for more, or refine pattern]\n\n[Some files could not be searched: rg: ./locked: Permission denied]",
	);
	// With nothing found, the error is the result.
	await assert.rejects(executeGuestGrep(guest(dir, { vm: localVm({ rgExit: 2 }) }), { pattern: "absent" }), /Permission denied/);
});

test("grep cancelled while it checks the search path says so, not that the path is missing", async () => {
	const { dir } = workspace();
	const controller = new AbortController();
	const vm = localVm();
	vm.fs.stat = async () => {
		controller.abort();
		throw new Error("file stat aborted");
	};
	await assert.rejects(executeGuestGrep(guest(dir, { vm }), { pattern: "x" }, controller.signal), /Operation aborted/);
});

test("grep keeps a directory whose name starts with two dots", async () => {
	const { dir, write } = workspace();
	write("..cache/sub/z.txt", "dotdot\n");
	assert.equal(text(await executeGuestGrep(guest(dir), { pattern: "dotdot" })), "..cache/sub/z.txt:1: dotdot");
});

test("grep honours .gitignore outside a git repository too", async () => {
	const { dir } = workspace();
	fs.rmSync(path.join(dir, ".git"), { recursive: true });
	assert.equal(text(await executeGuestGrep(guest(dir), { pattern: "enum ProposalKind {}", literal: true })), "src/app.ts:2: enum ProposalKind {}");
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
	assert.equal(await run({ pattern: "app.ts", path: "src/app.ts" }), "app.ts");
});

test("find prints paths relative to the search root when Pi resolves it on the host", async () => {
	const { dir } = workspace();
	// Pi resolves the search path against the session's host directory, not the guest's.
	const hostCwd = "/host/project";
	const g = { ...guest(dir), localCwd: hostCwd, realLocalCwd: hostCwd };
	const find = createFindToolDefinition(dir, { operations: guestFindOps(g) });
	const run = async (params) => text(await find.execute("id", params, undefined, undefined, { cwd: hostCwd }));
	assert.equal(await run({ pattern: "*.ts" }), "src/app.ts");
	assert.equal(await run({ pattern: "*.ts", path: "src" }), "app.ts");
});

test("a find rg could not finish fails, rather than passing part of the tree off as all of it", async () => {
	const { dir } = workspace();
	const ops = guestFindOps(guest(dir, { vm: localVm({ rgExit: 2 }) }));
	await assert.rejects(ops.glob("*", dir, { ignore: [], limit: 10 }), /Permission denied/);
});

test("find honours .gitignore outside a git repository too", async () => {
	const { dir } = workspace();
	fs.rmSync(path.join(dir, ".git"), { recursive: true });
	const results = await guestFindOps(guest(dir)).glob("*.ts", dir, { ignore: [], limit: 10 });
	assert.deepEqual(results, ["src/app.ts"]);
});

test("find keeps a file name with a newline in it whole", async () => {
	const { dir, write } = workspace();
	write("src/a\nphantom.ts", "x\n");
	const results = await guestFindOps(guest(dir)).glob("*.ts", path.join(dir, "src"), { ignore: [], limit: 10 });
	assert.deepEqual(results.sort(), ["a\nphantom.ts", "app.ts"]);
});

test("find stops rg when its call is aborted", async () => {
	const { dir } = workspace();
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(guestFindOps(guest(dir), controller.signal).glob("*", dir, { ignore: [], limit: 10 }), /Operation aborted/);
	// Cancelled once rg is listing, the signal reaches the runner, which kills rg.
	const later = new AbortController();
	const vm = localVm({ onRgStart: () => later.abort() });
	await assert.rejects(guestFindOps(guest(dir, { vm }), later.signal).glob("*", dir, { ignore: [], limit: 10 }), /Operation aborted/);
	assert.equal(vm.kills.length, 1);
	// A file as the search root never reaches rg, so it checks the signal itself.
	const file = path.join(dir, "src/app.ts");
	await assert.rejects(guestFindOps(guest(dir), controller.signal).glob("*", file, { ignore: [], limit: 10 }), /Operation aborted/);
});
