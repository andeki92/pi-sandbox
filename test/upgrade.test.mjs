// libexec/upgrade.mjs against a throwaway install: a bare "origin" reached through a
// GitHub-looking URL, pi-sandbox cloned into a Pi agent dir as Pi installs a git
// package, the latest release read from a file, and each install step stood in for.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertSafeWorkspaceDir } from "../extensions/sandbox/mounts.ts";
import { stateDir } from "../libexec/image-hash.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "libexec", "upgrade.mjs");
const URL_ = "https://github.com/acme/pi-sandbox";

// Logs each step. FAIL_STEP fails that step every time, FAIL_ONCE_STEP the first time
// only, KILL_AT_STEP kills the updater there once (as a crash would), SLEEP_STEP makes
// that step take a second, and BREAK_JOURNAL_AT turns the journal into a directory at
// that step, so it can't be written. "image-present" answers no when IMAGE_MISSING is set.
// PACKAGES_LOG records the [image] packages snapshot each step is handed.
const FAKE_STEP = `#!/bin/sh
if [ "$1" = image-present ]; then [ -n "\${IMAGE_MISSING:-}" ] && exit 1; exit 0; fi
printf '%s\\n' "$1" >> "$STEP_LOG"
[ -n "\${PACKAGES_LOG:-}" ] && printf '%s %s\\n' "$1" "\${PI_SANDBOX_IMAGE_PACKAGES:-}" >> "$PACKAGES_LOG"
[ -n "\${PATHS_LOG:-}" ] && printf '%s %s %s %s %s %s %s\\n' "$1" "\${PI_CODING_AGENT_DIR:-}" "\${PI_BIN_DIR:-}" "\${PI_SANDBOX_CONFIG:-}" "\${PI_SANDBOX_CONFIG_DIR:-}" "\${PI_SANDBOX_QEMU_PATH:-}" "\${GONDOLIN_KRUN_RUNNER:-}" >> "$PATHS_LOG"
if [ "$1" = "\${BREAK_JOURNAL_AT:-}" ]; then rm -f "$JOURNAL"; mkdir "$JOURNAL"; echo "$1 broke" >&2; exit 1; fi
[ "$1" = "\${SLEEP_STEP:-}" ] && sleep 1
[ "$1" = "\${FAIL_STEP:-}" ] && { echo "$1 broke" >&2; exit 1; }
if [ "$1" = "\${FAIL_ONCE_STEP:-}" ] && [ ! -e "$STEP_LOG.failed" ]; then touch "$STEP_LOG.failed"; echo "$1 broke" >&2; exit 1; fi
if [ "$1" = "\${KILL_AT_STEP:-}" ] && [ ! -e "$STEP_LOG.killed" ]; then touch "$STEP_LOG.killed"; kill -9 $PPID; fi
exit 0
`;

function sh(cwd, cmd, args) {
	const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}
/** A pid no process has any more. */
const deadPid = () => spawnSync("true").pid;

function setup({ imageRecorded = true } = {}) {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "upgrade-test-")));
	const remote = path.join(tmp, "remote.git");
	const work = path.join(tmp, "work");
	sh(tmp, "git", ["init", "-q", "--bare", "-b", "main", remote]);
	sh(tmp, "git", ["init", "-q", "-b", "main", work]);
	const g = (...a) => sh(work, "git", a);
	for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["commit.gpgsign", "false"], ["tag.gpgsign", "false"]]) g("config", k, v);
	g("remote", "add", "origin", remote);
	const write = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
		fs.writeFileSync(path.join(work, rel), text);
	};
	const release = (version, { image } = {}) => {
		write("package.json", `${JSON.stringify({ name: "pi-sandbox", version }, null, 2)}\n`);
		if (image) write("image/build-config.json", image);
		g("add", ".");
		g("commit", "-q", "-m", `release ${version}`);
		g("tag", "-a", `v${version}`, "-m", version);
		g("push", "-q", "origin", "main", `v${version}`);
	};
	release("0.3.0", { image: "{}\n" });

	// Pi's clone of the package, at the release it was installed from.
	const agent = path.join(tmp, "agent");
	const root = path.join(agent, "git", "github.com", "acme", "pi-sandbox");
	fs.mkdirSync(path.dirname(root), { recursive: true });
	sh(tmp, "git", ["-c", `url.${remote}.insteadOf=${URL_}`, "clone", "-q", URL_, root]);
	sh(root, "git", ["config", `url.${remote}.insteadOf`, URL_]);
	sh(root, "git", ["-c", "advice.detachedHead=false", "checkout", "-q", "v0.3.0"]);
	const settingsFile = path.join(agent, "settings.json");
	const settingsAs = (packages) => fs.writeFileSync(settingsFile, JSON.stringify({ theme: "dark", packages }));
	settingsAs(["git:github.com/acme/pi-sandbox@v0.3.0", { source: "npm:other@1.0.0" }]);
	fs.mkdirSync(path.join(agent, "install"), { recursive: true });
	fs.writeFileSync(path.join(agent, "install", "current-version"), "1.8.0\n");
	const config = path.join(tmp, "config");
	fs.mkdirSync(config);

	const state = path.join(agent, "pi-sandbox");
	const latestFile = path.join(tmp, "latest.json");
	const latest = (tag, extra = {}) => fs.writeFileSync(latestFile, JSON.stringify({ tag_name: tag, draft: false, prerelease: false, ...extra }));
	latest("v0.3.0");
	const stepFile = path.join(tmp, "step");
	fs.writeFileSync(stepFile, FAKE_STEP, { mode: 0o755 });
	const stepLog = path.join(tmp, "steps.log");
	// Where the updater keeps this checkout's journal (keyed by the checkout's path).
	const journalPath = path.join(state, `upgrade-${crypto.createHash("sha256").update(root).digest("hex").slice(0, 16)}.json`);

	const environmentFor = (extraEnv) => {
		const inherited = { ...process.env };
		for (const k of ["PI_SANDBOX_IMAGE", "PI_SANDBOX_CONFIG", "PI_SANDBOX_STATE_DIR", "PI_SANDBOX_AUTO_UPGRADE", "PI_SANDBOX_IMAGE_PACKAGES"]) delete inherited[k];
		return {
			...inherited,
			PI_SANDBOX_ROOT: root,
			PI_CODING_AGENT_DIR: agent,
			PI_SANDBOX_CONFIG_DIR: config,
			PI_SANDBOX_RELEASES_URL: pathToFileURL(latestFile).href,
			PI_SANDBOX_UPGRADE_STEP: stepFile,
			STEP_LOG: stepLog,
			JOURNAL: journalPath,
			...extraEnv,
		};
	};
	const upgrade = (args = [], extraEnv = {}, { cwd } = {}) => {
		const r = spawnSync("node", [SCRIPT, ...args], { encoding: "utf8", env: environmentFor(extraEnv), cwd });
		return { code: r.status, out: r.stdout + r.stderr };
	};
	// For runs that must wait on something the test does meanwhile.
	const upgradeLater = (args = [], extraEnv = {}) => {
		const child = spawn("node", [SCRIPT, ...args], { env: environmentFor(extraEnv) });
		let out = "";
		const seen = [];
		const onOutput = (d) => {
			out += d;
			for (const w of [...seen]) if (out.includes(w.text)) (seen.splice(seen.indexOf(w), 1), w.resolve());
		};
		child.stdout.on("data", onOutput);
		child.stderr.on("data", onOutput);
		const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
		// Resolves once the run has printed `text`: a readiness signal, not a guess at timing.
		const printed = (text) =>
			new Promise((resolve, reject) => {
				if (out.includes(text)) return resolve();
				const timer = setTimeout(() => reject(new Error(`never printed ${JSON.stringify(text)}: ${out}`)), 20_000);
				seen.push({ text, resolve: () => (clearTimeout(timer), resolve()) });
			});
		return { child, done, printed };
	};

	const steps = () => (fs.existsSync(stepLog) ? fs.readFileSync(stepLog, "utf8").trim().split("\n").filter(Boolean) : []);
	const head = () => sh(root, "git", ["describe", "--tags", "--exact-match"]);
	const settings = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"));
	const version = () => JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
	const recipeFile = path.join(state, "image-recipe.sha256");
	const recordedHash = () => (fs.existsSync(recipeFile) ? fs.readFileSync(recipeFile, "utf8").trim() : undefined);
	/** The recipe hash for this install as it now is, with its config as the updater reads it: its [image] packages count. */
	const imageHash = () => {
		const env = { ...process.env, PI_SANDBOX_CONFIG_DIR: config };
		for (const k of ["PI_SANDBOX_CONFIG", "PI_SANDBOX_IMAGE_PACKAGES"]) delete env[k];
		const r = spawnSync("node", [path.join(path.dirname(SCRIPT), "image-hash.mjs"), root], { cwd: tmp, encoding: "utf8", env });
		if (r.status !== 0) throw new Error(`image-hash.mjs: ${r.stderr}`);
		return r.stdout.trim();
	};
	const recordImage = () => {
		fs.mkdirSync(state, { recursive: true });
		const hash = imageHash();
		fs.writeFileSync(recipeFile, `${hash}\n`);
		return hash;
	};
	if (imageRecorded) recordImage();
	const journalFile = () => {
		const name = fs.existsSync(state) && fs.readdirSync(state).find((f) => /^upgrade-[0-9a-f]+\.json$/.test(f));
		return name ? path.join(state, name) : undefined;
	};
	const journal = () => JSON.parse(fs.readFileSync(journalFile(), "utf8"));
	const modules = path.join(root, "node_modules");
	const kept = path.join(root, ".node_modules.previous");
	// Stands in for the installed dependencies: rollback must bring this file back.
	const installedModules = () => {
		fs.mkdirSync(modules, { recursive: true });
		fs.writeFileSync(path.join(modules, "installed.txt"), "0.3.0");
	};
	const lockDir = path.join(state, "upgrade.lock");
	const holdLock = (pid, { step } = {}) => {
		fs.mkdirSync(lockDir, { recursive: true });
		fs.writeFileSync(path.join(lockDir, "owner"), JSON.stringify({ pid, token: `test-${pid}` }));
		if (step) fs.writeFileSync(path.join(lockDir, "step"), String(step));
	};
	const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
	return {
		tmp, work, root, agent, state, config, g, write, release, latest, upgrade, upgradeLater, steps, head, settings, settingsAs,
		version, recordedHash, imageHash, recordImage, journal, journalFile, modules, kept, installedModules, lockDir, holdLock, cleanup,
	};
}

/** Run `fn` against a fresh install, cleaning up after. */
async function withInstall(options, fn) {
	if (typeof options === "function") [options, fn] = [{}, options];
	const t = setup(options);
	try {
		await fn(t);
	} finally {
		t.cleanup();
	}
}

test("--check reports an installable release, changes nothing, and leaves the launcher's throttle alone", () =>
	withInstall((t) => {
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade(["--check"]);
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /installed 0\.3\.0, latest 0\.4\.0: run pi-sandbox upgrade/);
		assert.equal(t.head(), "v0.3.0");
		assert.deepEqual(t.steps(), []);
		// The launcher's hourly check right after still installs it.
		assert.equal(t.upgrade(["--if-due"]).code, 0);
		assert.equal(t.head(), "v0.4.0");
	}));

test("--check says a release would be refused, rather than offering it", () =>
	withInstall((t) => {
		t.write("package.json", `${JSON.stringify({ name: "pi-sandbox", version: "0.4.0" })}\n`);
		t.g("commit", "-qam", "0.4.0");
		t.g("tag", "v0.4.0");
		t.g("push", "-q", "origin", "main", "v0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade(["--check"]);
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /REFUSED: v0\.4\.0 is not an annotated tag/);
		assert.doesNotMatch(r.out, /run pi-sandbox upgrade/);
		assert.equal(t.head(), "v0.3.0");
	}));

test("a newer release moves the checkout and Pi's settings, then installs, checks and keeps the image", () =>
	withInstall((t) => {
		t.installedModules();
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade();
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /Updating pi-sandbox 0\.3\.0 → 0\.4\.0/);
		assert.equal(t.head(), "v0.4.0");
		assert.equal(t.version(), "0.4.0");
		// Only our entry moves; other packages and settings stay as they were.
		assert.deepEqual(t.settings(), { theme: "dark", packages: ["git:github.com/acme/pi-sandbox@v0.4.0", { source: "npm:other@1.0.0" }] });
		assert.deepEqual(t.steps(), ["dependencies", "launcher", "check"]);
		assert.equal(fs.existsSync(t.kept), false);
		assert.equal(t.journal().pending, null);
		assert.equal(t.journal().installed, "0.4.0");
	}));

test("the managed image is rebuilt when its recipe changed or was never recorded; a custom one never", async () => {
	await withInstall(async (t) => {
		const before = t.recordedHash();
		t.release("0.4.0", { image: '{"changed": true}\n' });
		t.latest("v0.4.0");
		assert.equal(t.upgrade().code, 0);
		assert.deepEqual(t.steps(), ["dependencies", "launcher", "check", "image"]);
		assert.notEqual(t.recordedHash(), before);
	});
	await withInstall({ imageRecorded: false }, async (t) => {
		t.release("0.4.0");
		t.latest("v0.4.0");
		assert.equal(t.upgrade().code, 0);
		assert.deepEqual(t.steps(), ["dependencies", "launcher", "check", "image"]);
	});
	// Which image `pi` boots follows the backend: PI_SANDBOX_IMAGE, then [vm].image, then pi-sandbox:latest.
	const cases = [
		{ name: "a custom PI_SANDBOX_IMAGE", env: { PI_SANDBOX_IMAGE: "my-image:1" }, rebuilt: false },
		{ name: "a custom [vm].image", toml: '[vm]\nimage = "my-image:1"\n', rebuilt: false },
		{ name: "PI_SANDBOX_IMAGE naming the managed image over a custom [vm].image", env: { PI_SANDBOX_IMAGE: "pi-sandbox:latest" }, toml: '[vm]\nimage = "my-image:1"\n', rebuilt: true },
		{ name: "a blank PI_SANDBOX_IMAGE", env: { PI_SANDBOX_IMAGE: "  " }, rebuilt: true },
	];
	for (const c of cases) {
		await withInstall({ imageRecorded: false }, async (t) => {
			if (c.toml) fs.writeFileSync(path.join(t.config, "sandbox.toml"), c.toml);
			t.release("0.4.0");
			t.latest("v0.4.0");
			assert.equal(t.upgrade([], c.env).code, 0, c.name);
			assert.equal(t.steps().includes("image"), c.rebuilt, c.name);
		});
	}
});

test("an install that is up to date still rebuilds an image that lags its recipe, and survives that failing", () =>
	withInstall({ imageRecorded: false }, (t) => {
		// As after a session on a custom image installed the release: the package is current, the image isn't.
		const r = t.upgrade();
		assert.equal(r.code, 0, r.out);
		assert.deepEqual(t.steps(), ["image"]);
		assert.ok(t.recordedHash());
		// A failed rebuild leaves the image as it is and the install alone.
		fs.rmSync(path.join(t.state, "image-recipe.sha256"));
		const failed = t.upgrade([], { FAIL_STEP: "image" });
		assert.equal(failed.code, 0, failed.out);
		assert.match(failed.out, /WARN: image failed.*the guest image stays as it is/s);
		assert.equal(t.head(), "v0.3.0");
	}));

test("changing [image] packages rebuilds the managed image, once", () =>
	withInstall((t) => {
		assert.equal(t.upgrade().code, 0);
		assert.deepEqual(t.steps(), []);
		const before = t.recordedHash();
		fs.writeFileSync(path.join(t.config, "sandbox.toml"), '[image]\npackages = ["shellcheck"]\n');
		const r = t.upgrade([], { PACKAGES_LOG: path.join(t.tmp, "packages.log") });
		assert.equal(r.code, 0, r.out);
		assert.deepEqual(t.steps(), ["image"]);
		// The updater's own record, untouched: the hash of the list it handed the build.
		assert.notEqual(t.recordedHash(), before);
		assert.equal(t.recordedHash(), t.imageHash());
		assert.equal(fs.readFileSync(path.join(t.tmp, "packages.log"), "utf8").trim(), 'image ["shellcheck"]');
		assert.equal(t.upgrade().code, 0);
		assert.deepEqual(t.steps(), ["image"]);
		// A custom image is never rebuilt for them.
		fs.writeFileSync(path.join(t.config, "sandbox.toml"), '[vm]\nimage = "my-image:1"\n[image]\npackages = ["yamllint"]\n');
		assert.equal(t.upgrade().code, 0);
		assert.deepEqual(t.steps(), ["image"]);
	}));

test("a managed image that is gone is rebuilt, even with its recipe recorded", () =>
	withInstall((t) => {
		assert.ok(t.recordedHash());
		assert.equal(t.upgrade().code, 0);
		assert.deepEqual(t.steps(), []);
		const r = t.upgrade([], { IMAGE_MISSING: "1" });
		assert.equal(r.code, 0, r.out);
		assert.deepEqual(t.steps(), ["image"]);
	}));

test("a failed step puts the previous version back, with the dependencies it had", async () => {
	for (const failing of ["dependencies", "check", "image"]) {
		await withInstall({ imageRecorded: false }, (t) => {
			t.installedModules();
			t.release("0.4.0");
			t.latest("v0.4.0");
			const r = t.upgrade([], { FAIL_ONCE_STEP: failing });
			assert.equal(r.code, 1, `${failing}: ${r.out}`);
			assert.match(r.out, new RegExp(`${failing} failed`));
			assert.doesNotMatch(r.out, /failed too/);
			assert.equal(t.head(), "v0.3.0", failing);
			assert.equal(t.settings().packages[0], "git:github.com/acme/pi-sandbox@v0.3.0", failing);
			// The kept dependencies come back without a second npm install.
			assert.equal(fs.readFileSync(path.join(t.modules, "installed.txt"), "utf8"), "0.3.0", failing);
			assert.equal(fs.existsSync(t.kept), false, failing);
			assert.equal(t.steps().filter((s) => s === "dependencies").length, 1, failing);
			assert.deepEqual(t.steps().slice(-2), ["launcher", "check"], failing);
			assert.equal(t.journal().pending, null, failing);
		});
	}
});

test("a rollback that fails too exits 4, and the next run carries on restoring, not updating", () =>
	withInstall((t) => {
		t.installedModules();
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade([], { FAIL_STEP: "check" });
		assert.equal(r.code, 4, r.out);
		assert.match(r.out, /restoring 0\.3\.0 failed too/);
		assert.match(r.out, /The next launch tries restoring it again/);
		assert.equal(t.journal().pending.phase, "rollback");
		// Fixed meanwhile: the next launch, inside the hour, finishes the restore.
		const again = t.upgrade(["--if-due"]);
		assert.equal(again.code, 1, again.out);
		assert.match(again.out, /Finishing restoring pi-sandbox 0\.3\.0/);
		assert.equal(t.head(), "v0.3.0");
		assert.equal(t.settings().packages[0], "git:github.com/acme/pi-sandbox@v0.3.0");
		assert.equal(fs.readFileSync(path.join(t.modules, "installed.txt"), "utf8"), "0.3.0");
		assert.equal(t.journal().pending, null);
		// The first attempt put the kept dependencies back; the retry finds them there, so no npm install.
		assert.equal(t.steps().filter((s) => s === "dependencies").length, 1);
	}));

test("a rollback that can't be journalled isn't started, and exits 4", () =>
	withInstall((t) => {
		t.installedModules();
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade([], { BREAK_JOURNAL_AT: "check" });
		assert.equal(r.code, 4, r.out);
		assert.match(r.out, /couldn't record the rollback to 0\.3\.0 .*so it wasn't started/s);
		// Nothing was restored: the target checkout and its settings stay, for bootstrap to repair.
		assert.equal(t.head(), "v0.4.0");
		assert.equal(t.settings().packages[0], "git:github.com/acme/pi-sandbox@v0.4.0");
	}));

test("rollback restores an unpinned package source exactly; two entries for the package are refused up front", async () => {
	await withInstall((t) => {
		t.settingsAs(["git:github.com/acme/pi-sandbox", { source: "npm:other@1.0.0" }]);
		t.release("0.4.0");
		t.latest("v0.4.0");
		assert.equal(t.upgrade([], { FAIL_ONCE_STEP: "check" }).code, 1);
		assert.deepEqual(t.settings().packages, ["git:github.com/acme/pi-sandbox", { source: "npm:other@1.0.0" }]);
	});
	await withInstall((t) => {
		t.settingsAs(["git:github.com/acme/pi-sandbox@v0.3.0", "git:github.com/acme/pi-sandbox@v0.2.0"]);
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /load git:github\.com\/acme\/pi-sandbox 2 times/);
		assert.equal(t.head(), "v0.3.0");
		assert.deepEqual(t.steps(), []);
	});
});

test("an install at a commit that isn't on main is refused before anything moves", () =>
	withInstall((t) => {
		for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["commit.gpgsign", "false"]]) sh(t.root, "git", ["config", k, v]);
		sh(t.root, "git", ["commit", "-q", "--allow-empty", "-m", "local"]);
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /isn't on origin's main; check out a release tag there/);
		assert.deepEqual(t.steps(), []);
		// --check doesn't offer what upgrade would refuse.
		const check = t.upgrade(["--check"]);
		assert.equal(check.code, 3, check.out);
		assert.doesNotMatch(check.out, /run pi-sandbox upgrade/);
		assert.equal(t.journal().pending, undefined);
	}));

test("an install whose Pi version marker is missing is refused before anything moves", () =>
	withInstall((t) => {
		fs.rmSync(path.join(t.agent, "install", "current-version"));
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /Repair it with: pi-sandbox update/);
		assert.equal(t.head(), "v0.3.0");
		assert.deepEqual(t.steps(), []);
	}));

test("an update cut short is finished by the next run, or rolled back if it can't be", async () => {
	await withInstall((t) => {
		t.installedModules();
		t.release("0.4.0");
		t.latest("v0.4.0");
		assert.notEqual(t.upgrade([], { KILL_AT_STEP: "launcher" }).code, 0);
		// Mid-update: the checkout moved, the old dependencies are kept aside, the update is journalled.
		assert.equal(t.head(), "v0.4.0");
		assert.equal(fs.existsSync(t.kept), true);
		assert.equal(t.journal().pending.phase, "forward");
		// --check reports it rather than taking the half-moved checkout for the installed version.
		assert.match(t.upgrade(["--check"]).out, /the update to 0\.4\.0 was cut short/);
		// So are staging dirs a killed run left behind.
		fs.mkdirSync(path.join(t.state, `upgrade.lock.new-${deadPid()}-x`));
		const r = t.upgrade(["--if-due"]);
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /Updated pi-sandbox to 0\.4\.0/);
		assert.equal(t.settings().packages[0], "git:github.com/acme/pi-sandbox@v0.4.0");
		assert.equal(fs.existsSync(t.kept), false);
		assert.equal(t.journal().pending, null);
		assert.deepEqual(fs.readdirSync(t.state).filter((f) => f.startsWith("upgrade.lock")), []);
	});
	await withInstall((t) => {
		t.installedModules();
		t.release("0.4.0");
		t.latest("v0.4.0");
		t.upgrade([], { KILL_AT_STEP: "launcher" });
		const r = t.upgrade(["--if-due"], { FAIL_ONCE_STEP: "check" });
		assert.equal(r.code, 1, r.out);
		assert.equal(t.head(), "v0.3.0");
		assert.equal(t.settings().packages[0], "git:github.com/acme/pi-sandbox@v0.3.0");
		assert.equal(fs.readFileSync(path.join(t.modules, "installed.txt"), "utf8"), "0.3.0");
		assert.equal(t.journal().pending, null);
	});
});

test("an update cut short between journalling the dependency move and making it keeps the installed dependencies", async () => {
	for (const outcome of ["finished", "rolled back"]) {
		await withInstall((t) => {
			t.installedModules();
			t.release("0.4.0");
			t.latest("v0.4.0");
			t.upgrade([], { KILL_AT_STEP: "launcher" });
			// Wind back to the moment after the journal said "moved" and before the rename.
			fs.rmSync(t.modules, { recursive: true, force: true });
			fs.renameSync(t.kept, t.modules);
			assert.equal(t.journal().pending.depsMoved, true);
			const r = t.upgrade(["--if-due"], outcome === "rolled back" ? { FAIL_ONCE_STEP: "check" } : {});
			assert.equal(r.code, outcome === "rolled back" ? 1 : 0, r.out);
			if (outcome === "rolled back") {
				// The installed dependencies were moved aside, not deleted, so they come back.
				assert.equal(fs.readFileSync(path.join(t.modules, "installed.txt"), "utf8"), "0.3.0");
				assert.equal(t.head(), "v0.3.0");
			} else {
				assert.equal(t.head(), "v0.4.0");
			}
			assert.equal(fs.existsSync(t.kept), false, outcome);
		});
	}
});

test("a backup left after a finished update is not taken for the next update's", () =>
	withInstall((t) => {
		t.installedModules();
		// Left by an update that recorded itself installed and was cut short before deleting it.
		fs.mkdirSync(t.kept);
		fs.writeFileSync(path.join(t.kept, "installed.txt"), "0.2.0");
		t.release("0.4.0");
		t.latest("v0.4.0");
		assert.equal(t.upgrade([], { FAIL_ONCE_STEP: "check" }).code, 1);
		assert.equal(fs.readFileSync(path.join(t.modules, "installed.txt"), "utf8"), "0.3.0");
	}));

test("update state lives where no guest can write it, and a journal is only acted on once checked", async () => {
	// The default state dir is under Pi's agent dir, which the sandbox refuses to mount.
	const home = fs.realpathSync(os.tmpdir());
	// For an installed checkout, and for a development one alike.
	assert.throws(() => assertSafeWorkspaceDir(stateDir(path.join(home, ".pi", "agent", "git", "github.com", "acme", "pi-sandbox"), {}), home), /credential path/);
	assert.throws(() => assertSafeWorkspaceDir(stateDir(path.join(home, "src", "pi-sandbox"), { HOME: home }), home), /credential path/);
	await withInstall((t) => {
		t.release("0.4.0");
		t.latest("v0.4.0");
		t.upgrade([], { KILL_AT_STEP: "launcher" });
		// A journal tampered to move the checkout to a commit no release names is refused.
		const tampered = t.journal();
		const stray = sh(t.work, "git", ["rev-parse", "HEAD~1"]);
		tampered.pending.target.commit = stray;
		fs.writeFileSync(t.journalFile(), JSON.stringify(tampered));
		const r = t.upgrade(["--if-due"]);
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /names [0-9a-f]+, not the commit of v0\.4\.0/);
		assert.equal(t.head(), "v0.4.0");
		// A journal written for another checkout isn't this one's.
		tampered.root = path.join(t.tmp, "elsewhere");
		fs.writeFileSync(t.journalFile(), JSON.stringify(tampered));
		const other = t.upgrade(["--if-due"]);
		assert.doesNotMatch(other.out, /names|Finishing|REFUSED/);
	});
});

test("bootstrap's --clear-journal forgets an interrupted update and its backup", () =>
	withInstall((t) => {
		t.installedModules();
		t.release("0.4.0");
		t.latest("v0.4.0");
		t.upgrade([], { KILL_AT_STEP: "launcher" });
		assert.equal(t.upgrade(["--clear-journal"]).code, 0);
		assert.equal(t.journal().pending, null);
		assert.equal(fs.existsSync(t.kept), false);
	}));

test("a launch waits for an update in progress, even one whose updater died mid-step", async () => {
	await withInstall(async (t) => {
		t.holdLock(process.pid);
		const { child, done, printed } = t.upgradeLater(["--if-due"]);
		await printed("Waiting for another pi-sandbox update");
		assert.equal(child.exitCode, null);
		fs.rmSync(t.lockDir, { recursive: true });
		assert.equal((await done).code, 0);
	});
	await withInstall(async (t) => {
		// The updater is gone, but the step it started (npm, say) still runs.
		const stepProcess = spawn("sleep", ["30"]);
		try {
			t.holdLock(deadPid(), { step: stepProcess.pid });
			const { child, done, printed } = t.upgradeLater(["--if-due"]);
			await printed("Waiting for another pi-sandbox update");
			assert.equal(child.exitCode, null);
			stepProcess.kill();
			await new Promise((r) => stepProcess.on("close", r));
			assert.equal((await done).code, 0);
		} finally {
			stepProcess.kill();
		}
	});
});

test("a lock whose updater is gone and whose step is a zombie is taken over, not waited on", () =>
	withInstall(async (t) => {
		// A child that exits under a parent that never reaps it: a zombie, which kill(0) still finds.
		// It exits only once told to, after the shell has become the non-reaping `sleep`.
		const go = path.join(t.tmp, "go");
		const parent = spawn("sh", ["-c", 'while [ ! -e "$0" ]; do sleep 0.05; done & echo $!; exec sleep 30', go]);
		try {
			const zombie = await new Promise((resolve) => parent.stdout.once("data", (d) => resolve(Number(String(d).trim()))));
			const command = () => {
				try {
					return fs.readFileSync(`/proc/${parent.pid}/cmdline`, "utf8").split("\0")[0];
				} catch {
					return spawnSync("ps", ["-o", "comm=", "-p", String(parent.pid)], { encoding: "utf8" }).stdout.trim();
				}
			};
			for (const deadline = Date.now() + 5000; !/(^|\/)sleep$/.test(command()); ) {
				assert.ok(Date.now() < deadline, `the fixture's shell never became sleep (${JSON.stringify(command())})`);
				await new Promise((r) => setTimeout(r, 20));
			}
			fs.writeFileSync(go, "");
			// The fixture must really be a zombie, or this would only test an ordinary dead pid.
			// As the updater reads it: /proc on Linux, ps elsewhere (macOS).
			const state = () => {
				try {
					const stat = fs.readFileSync(`/proc/${zombie}/stat`, "utf8");
					return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
				} catch {}
				return spawnSync("ps", ["-o", "stat=", "-p", String(zombie)], { encoding: "utf8" }).stdout.trim();
			};
			for (const deadline = Date.now() + 5000; !state().startsWith("Z"); ) {
				assert.ok(state() !== "" && Date.now() < deadline, `pid ${zombie} never became a zombie (state ${JSON.stringify(state())})`);
				await new Promise((r) => setTimeout(r, 50));
			}
			t.holdLock(deadPid(), { step: zombie });
			const r = t.upgrade(["--if-due"]);
			assert.equal(r.code, 0, r.out);
			assert.doesNotMatch(r.out, /Waiting/);
			assert.equal(fs.existsSync(t.lockDir), false);
		} finally {
			parent.kill();
		}
	}));

test("every entrypoint of one install shares its lock: the state dir comes from the checkout, not the environment", () =>
	withInstall((t) => {
		// The launcher's run holds the install's lock...
		t.holdLock(process.pid);
		// ...and a manual run with a state-dir override (no longer read) still waits on that same lock.
		const r = t.upgrade(["--if-due"], { PI_SANDBOX_STATE_DIR: path.join(t.tmp, "elsewhere"), PI_SANDBOX_UPGRADE_LOCK_WAIT_MS: "1500" });
		assert.equal(r.code, 5, r.out);
		assert.equal(fs.existsSync(path.join(t.tmp, "elsewhere")), false);
	}));

test("every step gets relative paths resolved from the launch directory, as a session would", () =>
	withInstall((t) => {
		t.release("0.4.0");
		t.latest("v0.4.0");
		const logged = path.join(t.tmp, "paths.log");
		const relative = {
			PI_CODING_AGENT_DIR: "agent",
			PI_BIN_DIR: "bin",
			PI_SANDBOX_CONFIG: "cfg/sandbox.toml",
			PI_SANDBOX_CONFIG_DIR: "config",
			PI_SANDBOX_QEMU_PATH: "bin/qemu",
			GONDOLIN_KRUN_RUNNER: "bin/krun",
			PATHS_LOG: logged,
		};
		const r = t.upgrade([], relative, { cwd: t.tmp });
		assert.equal(r.code, 0, r.out);
		const expected = [t.agent, path.join(t.tmp, "bin"), path.join(t.tmp, "cfg", "sandbox.toml"), path.join(t.tmp, "config"), path.join(t.tmp, "bin", "qemu"), path.join(t.tmp, "bin", "krun")].join(" ");
		// The launcher refresh (run from the checkout) and the check (run from a temporary directory) alike.
		assert.deepEqual(fs.readFileSync(logged, "utf8").trim().split("\n"), ["dependencies", "launcher", "check"].map((step) => `${step} ${expected}`));
	}));

// self-update.sh writes the launcher with perl, which every supported host has (this test's VM may not).
const hasPerl = spawnSync("perl", ["-e", "1"]).status === 0;

test("the launcher refresh never installs Pi: --launcher-only rewrites the launcher or fails", { skip: !hasPerl && "perl isn't installed here" }, () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launcher-only-")));
	try {
		const agent = path.join(tmp, "agent");
		const bin = path.join(tmp, "bin");
		const release = path.join(agent, "install", "releases", "1.8.0", "node_modules", ".bin");
		fs.mkdirSync(release, { recursive: true });
		fs.writeFileSync(path.join(release, "pi"), "#!/bin/sh\necho 1.8.0\n", { mode: 0o755 });
		fs.writeFileSync(path.join(agent, "install", "current-version"), "1.8.0\n");
		const root = path.resolve(path.dirname(SCRIPT), "..");
		const selfUpdate = (args) => {
			// Every installer endpoint is unreachable: any attempt to install fails loudly.
			const environment = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_BIN_DIR: bin, PI_SANDBOX_ROOT: root, PI_LATEST_VERSION_URL: "http://127.0.0.1:9/", PI_INSTALLER_API_BASE: "http://127.0.0.1:9" };
			const r = spawnSync("bash", [path.join(root, "libexec", "self-update.sh"), ...args], { encoding: "utf8", env: environment });
			return { code: r.status, out: r.stdout + r.stderr };
		};
		// No bin link yet (as with a bin dir the updater couldn't see): still only the launcher is written.
		const ok = selfUpdate(["--launcher-only", "--version", "1.8.0"]);
		assert.equal(ok.code, 0, ok.out);
		assert.match(ok.out, /Sandboxed launcher refreshed for Pi 1\.8\.0/);
		assert.match(fs.readFileSync(path.join(agent, "bin", "pi"), "utf8"), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.equal(fs.existsSync(bin), false);
		// A release that isn't the installed one is refused, not installed.
		const missing = selfUpdate(["--launcher-only", "--version", "1.9.0"]);
		assert.equal(missing.code, 1, missing.out);
		assert.match(missing.out, /repair it with: pi-sandbox update/);
		assert.doesNotMatch(missing.out, /Installing Pi/);
		assert.equal(selfUpdate(["--launcher-only"]).code, 2);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("a launch that waits out the lock and still finds it held exits 5", () =>
	withInstall((t) => {
		t.holdLock(process.pid);
		const r = t.upgrade(["--if-due"], { PI_SANDBOX_UPGRADE_LOCK_WAIT_MS: "1500" });
		assert.equal(r.code, 5, r.out);
		assert.match(r.out, /another pi-sandbox update \(pid \d+\) is still running; try again in a few minutes/);
	}));

test("an abandoned lock is removed only under the recovery lock, and a recovery lock left by a crash expires", () =>
	withInstall((t) => {
		t.holdLock(deadPid());
		// Another recovery under way (fresh): this run leaves the abandoned lock to it, and waits.
		const recovery = path.join(t.state, "upgrade.lock.recovery");
		fs.mkdirSync(recovery);
		const busy = t.upgrade(["--if-due"], { PI_SANDBOX_UPGRADE_LOCK_WAIT_MS: "1500" });
		assert.equal(busy.code, 5, busy.out);
		assert.ok(fs.existsSync(t.lockDir));
		// The recoverer died long ago: its recovery lock expires, and the abandoned lock goes.
		const old = new Date(Date.now() - 60_000);
		fs.utimesSync(recovery, old, old);
		const r = t.upgrade(["--if-due"]);
		assert.equal(r.code, 0, r.out);
		assert.equal(fs.existsSync(t.lockDir), false);
		assert.equal(fs.existsSync(recovery), false);
	}));

test("two launches finding the same abandoned lock: one takes it over, the other waits", () =>
	withInstall(async (t) => {
		t.holdLock(deadPid());
		t.release("0.4.0");
		t.latest("v0.4.0");
		const a = t.upgradeLater([], { SLEEP_STEP: "dependencies" });
		const b = t.upgradeLater([], { SLEEP_STEP: "dependencies" });
		const [ra, rb] = await Promise.all([a.done, b.done]);
		assert.equal(ra.code, 0, ra.out);
		assert.equal(rb.code, 0, rb.out);
		// One update ran; the other found it done.
		assert.equal(`${ra.out}${rb.out}`.match(/Updating pi-sandbox/g)?.length, 1);
		assert.deepEqual(t.steps(), ["dependencies", "launcher", "check"]);
		assert.equal(t.head(), "v0.4.0");
		assert.equal(fs.existsSync(t.lockDir), false);
	}));

test("nothing newer, or a check already made this hour, does nothing", () =>
	withInstall((t) => {
		assert.equal(t.upgrade().code, 0);
		assert.equal(t.head(), "v0.3.0");
		assert.deepEqual(t.steps(), []);
		t.release("0.4.0");
		t.latest("v0.4.0");
		assert.equal(t.upgrade(["--if-due"]).code, 0);
		assert.equal(t.head(), "v0.3.0");
		const journal = t.journal();
		journal.checkedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
		fs.writeFileSync(t.journalFile(), JSON.stringify(journal));
		assert.equal(t.upgrade(["--if-due"]).code, 0);
		assert.equal(t.head(), "v0.4.0");
	}));

test("releases that can't be reached or fetched carry on, and aren't retried for ten minutes", async () => {
	await withInstall((t) => {
		const missing = { PI_SANDBOX_RELEASES_URL: pathToFileURL(path.join(t.tmp, "missing.json")).href };
		const r = t.upgrade(["--if-due"], missing);
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /could not check for a newer pi-sandbox .*carrying on with 0\.3\.0/);
		assert.equal(t.upgrade(["--if-due"], missing).out, "");
	});
	await withInstall((t) => {
		t.release("0.4.0");
		t.latest("v0.4.0");
		sh(t.root, "git", ["config", "--unset-all", `url.${path.join(t.tmp, "remote.git")}.insteadOf`]);
		sh(t.root, "git", ["remote", "set-url", "origin", path.join(t.tmp, "gone.git")]);
		const r = t.upgrade();
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /could not check for a newer pi-sandbox \(fetching v0\.4\.0 failed/);
		assert.equal(t.head(), "v0.3.0");
		assert.ok(t.journal().checkFailedAt);
	});
});

test("a release that isn't one to install is refused: draft, prerelease, lightweight, off main, mislabelled", async () => {
	for (const extra of [{ draft: true }, { prerelease: true }]) {
		await withInstall((t) => {
			t.release("0.4.0");
			t.latest("v0.4.0", extra);
			const r = t.upgrade();
			assert.equal(r.code, 3, r.out);
			assert.match(r.out, /REFUSED: the latest release \(v0\.4\.0\) is a draft or a prerelease/);
			assert.equal(t.head(), "v0.3.0");
		});
	}
	await withInstall((t) => {
		t.write("package.json", `${JSON.stringify({ name: "pi-sandbox", version: "0.4.0" })}\n`);
		t.g("commit", "-qam", "0.4.0");
		t.g("tag", "v0.4.0");
		t.g("push", "-q", "origin", "main", "v0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /REFUSED: v0\.4\.0 is not an annotated tag/);
	});
	await withInstall((t) => {
		t.g("switch", "-q", "-c", "side");
		t.write("package.json", `${JSON.stringify({ name: "pi-sandbox", version: "0.4.0" })}\n`);
		t.g("commit", "-qam", "0.4.0");
		t.g("tag", "-a", "v0.4.0", "-m", "0.4.0");
		t.g("push", "-q", "origin", "v0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /REFUSED: v0\.4\.0 is not on origin's main/);
		assert.deepEqual(t.steps(), []);
	});
	await withInstall((t) => {
		t.write("package.json", `${JSON.stringify({ name: "pi-sandbox", version: "0.3.1" })}\n`);
		t.g("commit", "-qam", "0.3.1");
		t.g("tag", "-a", "v0.4.0", "-m", "0.4.0");
		t.g("push", "-q", "origin", "main", "v0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /REFUSED: v0\.4\.0 carries package\.json version 0\.3\.1, not 0\.4\.0/);
	});
});

test("a checkout with local changes isn't moved", () =>
	withInstall((t) => {
		t.release("0.4.0");
		t.latest("v0.4.0");
		fs.appendFileSync(path.join(t.root, "package.json"), " ");
		const r = t.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /has local changes/);
		assert.deepEqual(t.steps(), []);
	}));

test("a development checkout, not a Pi git package, is left alone", () =>
	withInstall((t) => {
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade([], { PI_SANDBOX_ROOT: t.work });
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /is not installed as a Pi git package/);
		// The launcher's hourly check and bootstrap's journal reset say nothing at all.
		assert.equal(t.upgrade(["--if-due"], { PI_SANDBOX_ROOT: t.work }).out, "");
		assert.equal(t.upgrade(["--clear-journal"], { PI_SANDBOX_ROOT: t.work }).out, "");
	}));
