// libexec/upgrade.mjs against a throwaway install: a bare "origin" reached through a
// GitHub-looking URL, pi-sandbox cloned into a Pi agent dir as Pi installs a git
// package, the latest release read from a file, and each install step stood in for.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "libexec", "upgrade.mjs");
const URL_ = "https://github.com/acme/pi-sandbox";

// Logs each step; fails the one named in FAIL_STEP.
const FAKE_STEP = `#!/bin/sh
printf '%s\\n' "$1" >> "$STEP_LOG"
[ "$1" = "\${FAIL_STEP:-}" ] && { echo "$1 broke" >&2; exit 1; }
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

	const upgrade = (args = [], extraEnv = {}) => {
		const inherited = { ...process.env };
		delete inherited.PI_SANDBOX_IMAGE;
		const environment = {
			...inherited,
			PI_SANDBOX_ROOT: root,
			PI_CODING_AGENT_DIR: agent,
			PI_SANDBOX_STATE_DIR: state,
			PI_SANDBOX_RELEASES_URL: pathToFileURL(latestFile).href,
			PI_SANDBOX_UPGRADE_STEP: stepFile,
			STEP_LOG: stepLog,
			...extraEnv,
		};
		const r = spawnSync("node", [SCRIPT, ...args], { encoding: "utf8", env: environment });
		return { code: r.status, out: r.stdout + r.stderr };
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
	return { tmp, work, root, agent, state, g, write, release, latest, upgrade, steps, head, settings, version, recordedHash, recordImage, cleanup };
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

test("a failed step puts the previous version back", () => {
	for (const failing of ["check", "image"]) {
		const t = setup();
		try {
			t.release("0.4.0", { image: '{"changed": true}\n' });
			t.latest("v0.4.0");
			const r = t.upgrade([], { FAIL_STEP: failing });
			assert.equal(r.code, 1, r.out);
			assert.match(r.out, new RegExp(`${failing} failed`));
			assert.equal(t.head(), "v0.3.0", failing);
			assert.equal(t.settings().packages[0], "git:github.com/acme/pi-sandbox@v0.3.0", failing);
			// The previous version's dependencies, launcher and check run again.
			assert.deepEqual(t.steps().slice(-3), ["dependencies", "launcher", "check"], failing);
		} finally {
			t.cleanup();
		}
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
