// libexec/upgrade.mjs against a throwaway install: a bare "origin" reached through a
// GitHub-looking URL, pi-sandbox cloned into a Pi agent dir as Pi installs a git
// package, the latest release read from a file, and each install step stood in for.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "libexec", "upgrade.mjs");
const URL_ = "https://github.com/acme/pi-sandbox";

// Logs each step. FAIL_STEP fails that step every time, FAIL_ONCE_STEP the first
// time only, and KILL_AT_STEP kills the updater there, once, as a crash would.
const FAKE_STEP = `#!/bin/sh
printf '%s\\n' "$1" >> "$STEP_LOG"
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

function setup() {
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
	fs.writeFileSync(settingsFile, JSON.stringify({ theme: "dark", packages: [`git:github.com/acme/pi-sandbox@v0.3.0`, { source: "npm:other@1.0.0" }] }));
	fs.mkdirSync(path.join(agent, "install"), { recursive: true });
	fs.writeFileSync(path.join(agent, "install", "current-version"), "1.8.0\n");

	const state = path.join(tmp, "state");
	const latestFile = path.join(tmp, "latest.json");
	const latest = (tag, extra = {}) => fs.writeFileSync(latestFile, JSON.stringify({ tag_name: tag, draft: false, prerelease: false, ...extra }));
	latest("v0.3.0");
	const stepFile = path.join(tmp, "step");
	fs.writeFileSync(stepFile, FAKE_STEP, { mode: 0o755 });
	const stepLog = path.join(tmp, "steps.log");

	const environmentFor = (extraEnv) => {
		const inherited = { ...process.env };
		delete inherited.PI_SANDBOX_IMAGE;
		return {
			...inherited,
			PI_SANDBOX_ROOT: root,
			PI_CODING_AGENT_DIR: agent,
			PI_SANDBOX_STATE_DIR: state,
			PI_SANDBOX_RELEASES_URL: pathToFileURL(latestFile).href,
			PI_SANDBOX_UPGRADE_STEP: stepFile,
			STEP_LOG: stepLog,
			...extraEnv,
		};
	};
	const upgrade = (args = [], extraEnv = {}) => {
		const r = spawnSync("node", [SCRIPT, ...args], { encoding: "utf8", env: environmentFor(extraEnv) });
		return { code: r.status, out: r.stdout + r.stderr };
	};
	// For runs that must wait on something the test does meanwhile.
	const upgradeLater = (args = [], extraEnv = {}) => {
		const child = spawn("node", [SCRIPT, ...args], { env: environmentFor(extraEnv) });
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
		return { child, done };
	};
	const steps = () => (fs.existsSync(stepLog) ? fs.readFileSync(stepLog, "utf8").trim().split("\n").filter(Boolean) : []);
	const head = () => sh(root, "git", ["describe", "--tags", "--exact-match"]);
	const settings = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"));
	const version = () => JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
	const recordedHash = () => (fs.existsSync(path.join(state, "image-recipe.sha256")) ? fs.readFileSync(path.join(state, "image-recipe.sha256"), "utf8").trim() : undefined);
	const recordImage = () => {
		fs.mkdirSync(state, { recursive: true });
		const hash = sh(tmp, "node", [path.join(path.dirname(SCRIPT), "image-hash.mjs"), root]);
		fs.writeFileSync(path.join(state, "image-recipe.sha256"), `${hash}\n`);
		return hash;
	};
	const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
	const settingsAs = (packages) => fs.writeFileSync(settingsFile, JSON.stringify({ theme: "dark", packages }));
	const modules = path.join(root, "node_modules");
	const kept = path.join(root, ".node_modules.previous");
	// Stands in for the installed dependencies: rollback must bring this file back.
	const installedModules = () => {
		fs.mkdirSync(modules, { recursive: true });
		fs.writeFileSync(path.join(modules, "installed.txt"), "0.3.0");
	};
	const readState = () => JSON.parse(fs.readFileSync(path.join(state, "upgrade.json"), "utf8"));
	return { tmp, work, root, agent, state, g, write, release, latest, upgrade, upgradeLater, steps, head, settings, settingsAs, version, recordedHash, recordImage, modules, kept, installedModules, readState, cleanup };
}

test("--check reports a newer release and changes nothing", () => {
	const t = setup();
	try {
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade(["--check"]);
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /installed 0\.3\.0, latest 0\.4\.0: run pi-sandbox upgrade/);
		assert.equal(t.head(), "v0.3.0");
		assert.deepEqual(t.steps(), []);
	} finally {
		t.cleanup();
	}
});

test("a newer release moves the checkout and Pi's settings, then installs, checks and keeps the image", () => {
	const t = setup();
	try {
		t.recordImage();
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade();
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /Updating pi-sandbox 0\.3\.0 → 0\.4\.0/);
		assert.equal(t.head(), "v0.4.0");
		assert.equal(t.version(), "0.4.0");
		// Only our entry moves; other packages and settings stay as they were.
		assert.deepEqual(t.settings(), { theme: "dark", packages: ["git:github.com/acme/pi-sandbox@v0.4.0", { source: "npm:other@1.0.0" }] });
		// The image recipe didn't change, so no rebuild.
		assert.deepEqual(t.steps(), ["dependencies", "launcher", "check"]);
	} finally {
		t.cleanup();
	}
});

test("a release that changes image/ rebuilds the image and records its recipe", () => {
	const t = setup();
	try {
		const before = t.recordImage();
		t.release("0.4.0", { image: '{"changed": true}\n' });
		t.latest("v0.4.0");
		const r = t.upgrade();
		assert.equal(r.code, 0, r.out);
		assert.deepEqual(t.steps(), ["dependencies", "launcher", "check", "image"]);
		assert.notEqual(t.recordedHash(), before);
		// With no recipe recorded (an image built before this existed), it rebuilds once too.
		const u = setup();
		try {
			u.release("0.4.0");
			u.latest("v0.4.0");
			assert.equal(u.upgrade().code, 0);
			assert.deepEqual(u.steps(), ["dependencies", "launcher", "check", "image"]);
			// A custom image is never rebuilt.
			const v = setup();
			try {
				v.release("0.4.0");
				v.latest("v0.4.0");
				assert.equal(v.upgrade([], { PI_SANDBOX_IMAGE: "my-image:1" }).code, 0);
				assert.deepEqual(v.steps(), ["dependencies", "launcher", "check"]);
				// Naming the managed image, or nothing but spaces, isn't a custom image.
				for (const named of ["pi-sandbox:latest", "  "]) {
					const w = setup();
					try {
						w.release("0.4.0");
						w.latest("v0.4.0");
						assert.equal(w.upgrade([], { PI_SANDBOX_IMAGE: named }).code, 0);
						assert.deepEqual(w.steps(), ["dependencies", "launcher", "check", "image"], JSON.stringify(named));
					} finally {
						w.cleanup();
					}
				}
			} finally {
				v.cleanup();
			}
		} finally {
			u.cleanup();
		}
	} finally {
		t.cleanup();
	}
});

test("a failed step puts the previous version back, with the dependencies it had", () => {
	for (const failing of ["check", "image"]) {
		const t = setup();
		try {
			t.installedModules();
			t.release("0.4.0", { image: '{"changed": true}\n' });
			t.latest("v0.4.0");
			const r = t.upgrade([], { FAIL_ONCE_STEP: failing });
			assert.equal(r.code, 1, r.out);
			assert.match(r.out, new RegExp(`${failing} failed`));
			assert.doesNotMatch(r.out, /failed too/);
			assert.equal(t.head(), "v0.3.0", failing);
			assert.equal(t.settings().packages[0], "git:github.com/acme/pi-sandbox@v0.3.0", failing);
			// The kept dependencies come back without another npm install; launcher and check run again.
			assert.equal(fs.readFileSync(path.join(t.modules, "installed.txt"), "utf8"), "0.3.0", failing);
			assert.equal(fs.existsSync(t.kept), false, failing);
			assert.deepEqual(t.steps().slice(-2), ["launcher", "check"], failing);
			assert.equal(t.steps().filter((s) => s === "dependencies").length, 1, failing);
			assert.equal(t.readState().pending, null, failing);
		} finally {
			t.cleanup();
		}
	}
});

test("a rollback that fails too says so, and leaves the update pending for the next run", () => {
	const t = setup();
	try {
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade([], { FAIL_STEP: "check" });
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /restoring 0\.3\.0 failed too/);
		assert.equal(t.readState().pending.version, "0.4.0");
	} finally {
		t.cleanup();
	}
});

test("rollback restores an unpinned package source exactly", () => {
	const t = setup();
	try {
		t.settingsAs(["git:github.com/acme/pi-sandbox", { source: "npm:other@1.0.0" }]);
		t.release("0.4.0");
		t.latest("v0.4.0");
		assert.equal(t.upgrade([], { FAIL_ONCE_STEP: "check" }).code, 1);
		assert.deepEqual(t.settings().packages, ["git:github.com/acme/pi-sandbox", { source: "npm:other@1.0.0" }]);
	} finally {
		t.cleanup();
	}
});

test("an update cut short is finished by the next run, or rolled back if it can't be", () => {
	const finished = setup();
	try {
		finished.installedModules();
		finished.release("0.4.0");
		finished.latest("v0.4.0");
		const crashed = finished.upgrade([], { KILL_AT_STEP: "launcher" });
		assert.notEqual(crashed.code, 0);
		// Mid-update: the checkout moved, the old dependencies are kept aside, the update is pending.
		assert.equal(finished.head(), "v0.4.0");
		assert.equal(fs.existsSync(finished.kept), true);
		assert.equal(finished.readState().pending.version, "0.4.0");
		// The next launch finishes it, even within the hour.
		const r = finished.upgrade(["--if-due"]);
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /Finishing the interrupted update to 0\.4\.0/);
		assert.equal(finished.settings().packages[0], "git:github.com/acme/pi-sandbox@v0.4.0");
		assert.equal(fs.existsSync(finished.kept), false);
		assert.equal(finished.readState().pending, null);
	} finally {
		finished.cleanup();
	}
	const rolledBack = setup();
	try {
		rolledBack.installedModules();
		rolledBack.release("0.4.0");
		rolledBack.latest("v0.4.0");
		rolledBack.upgrade([], { KILL_AT_STEP: "launcher" });
		const r = rolledBack.upgrade(["--if-due"], { FAIL_ONCE_STEP: "check" });
		assert.equal(r.code, 1, r.out);
		assert.equal(rolledBack.head(), "v0.3.0");
		assert.equal(rolledBack.settings().packages[0], "git:github.com/acme/pi-sandbox@v0.3.0");
		assert.equal(fs.readFileSync(path.join(rolledBack.modules, "installed.txt"), "utf8"), "0.3.0");
		assert.equal(rolledBack.readState().pending, null);
	} finally {
		rolledBack.cleanup();
	}
});

test("a launch waits for an update in progress, and a lock left half-made long ago is taken over", async () => {
	const t = setup();
	try {
		// Another updater holds the lock (this test's own, live pid), and a check was made just now.
		fs.mkdirSync(path.join(t.state, "upgrade.lock"), { recursive: true });
		fs.writeFileSync(path.join(t.state, "upgrade.lock", "pid"), String(process.pid));
		fs.writeFileSync(path.join(t.state, "upgrade.json"), JSON.stringify({ checkedAt: new Date().toISOString() }));
		const { child, done } = t.upgradeLater(["--if-due"]);
		await new Promise((r) => setTimeout(r, 1500));
		assert.equal(child.exitCode, null, "the launch returned while another update held the lock");
		fs.rmSync(path.join(t.state, "upgrade.lock"), { recursive: true });
		assert.equal((await done).code, 0);
		// A lock directory with no pid is being made: waited for, unless it is old.
		fs.mkdirSync(path.join(t.state, "upgrade.lock"));
		const old = new Date(Date.now() - 60_000);
		fs.utimesSync(path.join(t.state, "upgrade.lock"), old, old);
		const r = t.upgrade(["--if-due"]);
		assert.equal(r.code, 0, r.out);
		assert.equal(fs.existsSync(path.join(t.state, "upgrade.lock")), false);
	} finally {
		t.cleanup();
	}
});

test("a release that can't be fetched counts as a failed check, not a refusal", () => {
	const t = setup();
	try {
		t.release("0.4.0");
		t.latest("v0.4.0");
		sh(t.root, "git", ["config", "--unset-all", `url.${path.join(t.tmp, "remote.git")}.insteadOf`]);
		sh(t.root, "git", ["remote", "set-url", "origin", path.join(t.tmp, "gone.git")]);
		const r = t.upgrade();
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /could not check for a newer pi-sandbox \(fetching v0\.4\.0 failed/);
		assert.equal(t.head(), "v0.3.0");
		assert.ok(t.readState().checkFailedAt);
	} finally {
		t.cleanup();
	}
});

test("nothing newer, or a check already made this hour, does nothing", () => {
	const t = setup();
	try {
		assert.equal(t.upgrade().code, 0);
		assert.equal(t.head(), "v0.3.0");
		assert.deepEqual(t.steps(), []);
		// --if-due right after a check doesn't look again, even with a newer release out.
		t.release("0.4.0");
		t.latest("v0.4.0");
		assert.equal(t.upgrade(["--if-due"]).code, 0);
		assert.equal(t.head(), "v0.3.0");
		// Once the hour has passed it does.
		fs.writeFileSync(path.join(t.state, "upgrade.json"), JSON.stringify({ checkedAt: new Date(Date.now() - 2 * 3600_000).toISOString() }));
		assert.equal(t.upgrade(["--if-due"]).code, 0);
		assert.equal(t.head(), "v0.4.0");
	} finally {
		t.cleanup();
	}
});

test("a check that can't reach the releases carries on, and isn't retried for ten minutes", () => {
	const t = setup();
	try {
		const r = t.upgrade(["--if-due"], { PI_SANDBOX_RELEASES_URL: pathToFileURL(path.join(t.tmp, "missing.json")).href });
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /could not check for a newer pi-sandbox .*carrying on with 0\.3\.0/);
		const again = t.upgrade(["--if-due"], { PI_SANDBOX_RELEASES_URL: pathToFileURL(path.join(t.tmp, "missing.json")).href });
		assert.equal(again.out, "");
	} finally {
		t.cleanup();
	}
});

test("a release tag that isn't annotated, on main, or the version it claims is refused", () => {
	const lightweight = setup();
	try {
		lightweight.write("package.json", `${JSON.stringify({ name: "pi-sandbox", version: "0.4.0" })}\n`);
		lightweight.g("commit", "-qam", "0.4.0");
		lightweight.g("tag", "v0.4.0");
		lightweight.g("push", "-q", "origin", "main", "v0.4.0");
		lightweight.latest("v0.4.0");
		const r = lightweight.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /REFUSED: v0\.4\.0 is not an annotated tag/);
		assert.equal(lightweight.head(), "v0.3.0");
	} finally {
		lightweight.cleanup();
	}
	const offMain = setup();
	try {
		offMain.g("switch", "-q", "-c", "side");
		offMain.write("package.json", `${JSON.stringify({ name: "pi-sandbox", version: "0.4.0" })}\n`);
		offMain.g("commit", "-qam", "0.4.0");
		offMain.g("tag", "-a", "v0.4.0", "-m", "0.4.0");
		offMain.g("push", "-q", "origin", "v0.4.0");
		offMain.latest("v0.4.0");
		const r = offMain.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /REFUSED: v0\.4\.0 is not on origin's main/);
		assert.equal(offMain.head(), "v0.3.0");
		assert.deepEqual(offMain.steps(), []);
	} finally {
		offMain.cleanup();
	}
	const mislabelled = setup();
	try {
		mislabelled.write("package.json", `${JSON.stringify({ name: "pi-sandbox", version: "0.3.1" })}\n`);
		mislabelled.g("commit", "-qam", "0.3.1");
		mislabelled.g("tag", "-a", "v0.4.0", "-m", "0.4.0");
		mislabelled.g("push", "-q", "origin", "main", "v0.4.0");
		mislabelled.latest("v0.4.0");
		const r = mislabelled.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /REFUSED: v0\.4\.0 carries package\.json version 0\.3\.1, not 0\.4\.0/);
	} finally {
		mislabelled.cleanup();
	}
	const prerelease = setup();
	try {
		prerelease.release("0.4.0");
		prerelease.latest("v0.4.0", { prerelease: true });
		const r = prerelease.upgrade();
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /draft or a prerelease/);
		assert.equal(prerelease.head(), "v0.3.0");
	} finally {
		prerelease.cleanup();
	}
});

test("a checkout with local changes isn't moved", () => {
	const t = setup();
	try {
		t.release("0.4.0");
		t.latest("v0.4.0");
		fs.appendFileSync(path.join(t.root, "package.json"), " ");
		const r = t.upgrade();
		assert.equal(r.code, 3, r.out);
		assert.match(r.out, /has local changes/);
		assert.deepEqual(t.steps(), []);
	} finally {
		t.cleanup();
	}
});

test("a development checkout, not a Pi git package, is left alone", () => {
	const t = setup();
	try {
		t.release("0.4.0");
		t.latest("v0.4.0");
		const r = t.upgrade([], { PI_SANDBOX_ROOT: t.work });
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /is not installed as a Pi git package/);
		// The launcher's hourly check says nothing at all.
		assert.equal(t.upgrade(["--if-due"], { PI_SANDBOX_ROOT: t.work }).out, "");
	} finally {
		t.cleanup();
	}
});
