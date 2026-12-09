// scripts/release.mjs against a throwaway repo: a bare "origin" reached through a
// GitHub-looking URL, a fake gh driven by a JSON state file, and verify stubbed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "release.mjs");
const REQUIRED = ["test (ubuntu-latest)", "test (macos-latest)"];
const ACTIONS_APP = 15368;

const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_STATE + ".log", JSON.stringify(args) + "\\n");
const endpoint = args.find((a) => a.startsWith("repos/")) ?? "";
const slurp = args.includes("--paginate") && args.includes("--slurp");
// Without --paginate --slurp only the first page comes back, as with the real gh.
const pages = (all) => (slurp ? all : all[0]);
if (args[0] === "api" && endpoint.endsWith("/rules/branches/main")) {
  const rule = state.requiredChecks.length ? { type: "required_status_checks", parameters: { required_status_checks: state.requiredChecks.map((c) => (typeof c === "string" ? { context: c } : c)) } } : { type: "deletion" };
  console.log(JSON.stringify(pages(state.ruleOnSecondPage ? [Array.from({ length: 30 }, () => ({ type: "deletion" })), [rule]] : [[rule]])));
} else if (args[0] === "api" && endpoint.includes("/check-runs")) {
  const split = state.runsSplitAt ?? state.runs.length;
  console.log(JSON.stringify(pages([{ check_runs: state.runs.slice(0, split) }, { check_runs: state.runs.slice(split) }])));
} else if (args[0] === "release" && args[1] === "view") {
  process.exit(state.released ? 0 : 1);
} else if (args[0] === "release" && args[1] === "create") {
  if (state.releaseFails) { console.error("boom"); process.exit(1); }
  const notes = args[args.indexOf("--notes-file") + 1];
  state.notes = fs.readFileSync(notes, "utf8");
  state.released = true;
  fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(state));
} else { console.error("unexpected gh " + args.join(" ")); process.exit(9); }
`;

function sh(cwd, cmd, args) {
	const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}

function setup({ unreleased = "- a change\n" } = {}) {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "release-test-")));
	const remote = path.join(tmp, "remote.git");
	const work = path.join(tmp, "work");
	sh(tmp, "git", ["init", "-q", "--bare", "-b", "main", remote]);
	sh(tmp, "git", ["init", "-q", "-b", "main", work]);
	const g = (...a) => sh(work, "git", a);
	g("config", "user.name", "t");
	g("config", "user.email", "t@example.invalid");
	g("config", "commit.gpgsign", "false");
	g("config", "tag.gpgsign", "false");
	// As in a config that prunes on fetch: a local tag must survive the script's fetches.
	g("config", "fetch.prune", "true");
	g("config", "fetch.pruneTags", "true");
	// As in a config that pushes reachable annotated tags along with any push.
	g("config", "push.followTags", "true");
	g("remote", "add", "origin", "https://github.com/acme/pi-sandbox.git");
	// The per-remote keys win over fetch.*, so set those too.
	g("config", "remote.origin.prune", "true");
	g("config", "remote.origin.pruneTags", "true");
	g("config", `url.${remote}.insteadOf`, "https://github.com/acme/pi-sandbox.git");
	const pkg = { name: "pi-sandbox", version: "0.2.0" };
	fs.writeFileSync(path.join(work, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
	fs.writeFileSync(path.join(work, "package-lock.json"), `${JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { "": pkg } }, null, 2)}\n`);
	fs.writeFileSync(path.join(work, "CHANGELOG.md"), `# Changelog\n\n## Unreleased\n\n${unreleased}\n## [0.2.0] - 2026-12-09\n\n- the first\n`);
	g("add", ".");
	g("commit", "-q", "-m", "init");
	g("tag", "-a", "v0.2.0", "-m", "0.2.0");
	g("push", "-q", "origin", "main", "--tags");
	g("branch", "-q", "--set-upstream-to=origin/main");

	const ghPath = path.join(tmp, "gh");
	fs.writeFileSync(ghPath, FAKE_GH, { mode: 0o755 });
	const statePath = path.join(tmp, "gh-state.json");
	const state = (s) => fs.writeFileSync(statePath, JSON.stringify(s));
	const green = (sha) => ({
		requiredChecks: REQUIRED.map((context) => ({ context, integration_id: ACTIONS_APP })),
		runs: REQUIRED.map((name) => ({ name, status: "completed", conclusion: "success", head_sha: sha, started_at: "2026-12-09T10:00:00Z", app: { id: ACTIONS_APP } })),
	});
	state(green(""));

	const release = (args, { verify = "true", env = {} } = {}) => {
		const r = spawnSync("node", [SCRIPT, ...args], {
			cwd: work,
			encoding: "utf8",
			env: { ...process.env, RELEASE_GH: ghPath, RELEASE_VERIFY: verify, RELEASE_TODAY: "2026-12-24", FAKE_GH_STATE: statePath, ...env },
		});
		return { code: r.status, out: r.stdout + r.stderr };
	};
	// prepare, then "merge" the release branch into main as the PR would.
	const prepared = (version = "0.3.0") => {
		const r = release(["prepare", version]);
		assert.equal(r.code, 0, r.out);
		g("switch", "-q", "main");
		g("merge", "-q", "--ff-only", `release/v${version}`);
		g("push", "-q", "origin", "main");
		const sha = g("rev-parse", "HEAD");
		state(green(sha));
		return sha;
	};
	const ghCalls = () => (fs.existsSync(`${statePath}.log`) ? fs.readFileSync(`${statePath}.log`, "utf8").trim().split("\n").map(JSON.parse) : []);
	const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
	return { tmp, work, remote, g, release, prepared, state, green, ghCalls, cleanup };
}

const refused = (r, pattern) => {
	assert.equal(r.code, 3, r.out);
	assert.match(r.out, /REFUSED/);
	assert.match(r.out, pattern);
};

test("prepare bumps the version, dates the Unreleased section, and commits on a release branch", () => {
	const t = setup();
	try {
		const r = t.release(["prepare", "0.3.0"]);
		assert.equal(r.code, 0, r.out);
		assert.equal(t.g("rev-parse", "--abbrev-ref", "HEAD"), "release/v0.3.0");
		assert.equal(t.g("log", "-1", "--format=%s"), "chore: release 0.3.0");
		const read = (f) => JSON.parse(fs.readFileSync(path.join(t.work, f), "utf8"));
		assert.equal(read("package.json").version, "0.3.0");
		assert.equal(read("package-lock.json").version, "0.3.0");
		assert.equal(read("package-lock.json").packages[""].version, "0.3.0");
		const log = fs.readFileSync(path.join(t.work, "CHANGELOG.md"), "utf8");
		assert.match(log, /## Unreleased\n\n## \[0\.3\.0\] - 2026-12-24\n\n- a change\n/);
		assert.equal(t.g("status", "--porcelain"), "");
	} finally {
		t.cleanup();
	}
});

test("prepare refuses an empty Unreleased section, a version that isn't newer, and a dirty tree", () => {
	const empty = setup({ unreleased: "" });
	try {
		refused(empty.release(["prepare", "0.3.0"]), /Unreleased section is empty/);
	} finally {
		empty.cleanup();
	}
	const t = setup();
	try {
		refused(t.release(["prepare", "0.2.0"]), /already exists|not newer/);
		refused(t.release(["prepare", "0.1.9"]), /not newer/);
		refused(t.release(["prepare", "v0.3.0"]), /not a release version/);
		fs.appendFileSync(path.join(t.work, "CHANGELOG.md"), "x");
		refused(t.release(["prepare", "0.3.0"]), /uncommitted changes/);
	} finally {
		t.cleanup();
	}
});

test("check passes only when every gate holds", () => {
	const t = setup();
	try {
		t.prepared();
		const ok = t.release(["check", "0.3.0"]);
		assert.equal(ok.code, 0, ok.out);
		assert.match(ok.out, /ready to tag/);
		assert.equal(t.g("tag", "--list", "v0.3.0"), "", "check never tags");
	} finally {
		t.cleanup();
	}
});

test("check refuses when CI is red, pending, missing a required check, or has none required", () => {
	const t = setup();
	try {
		const sha = t.prepared();
		const base = t.green(sha);
		t.state({ ...base, runs: base.runs.map((r, i) => (i === 1 ? { ...r, conclusion: "failure" } : r)) });
		refused(t.release(["check", "0.3.0"]), /test \(macos-latest\)" is failure/);
		t.state({ ...base, runs: base.runs.map((r) => ({ ...r, status: "in_progress", conclusion: null })) });
		refused(t.release(["check", "0.3.0"]), /still in_progress/);
		t.state({ ...base, runs: base.runs.slice(0, 1) });
		refused(t.release(["check", "0.3.0"]), /has not run/);
		t.state({ ...base, requiredChecks: [] });
		refused(t.release(["check", "0.3.0"]), /no required status checks/);
		// A newer successful re-run of a failed check counts.
		t.state({ ...base, runs: [...base.runs, { ...base.runs[0], conclusion: "failure", started_at: "2026-12-09T09:00:00Z" }] });
		assert.equal(t.release(["check", "0.3.0"]).code, 0);
	} finally {
		t.cleanup();
	}
});

test("check refuses a failing verify, an unbumped version, and a missing CHANGELOG section", () => {
	const t = setup();
	try {
		refused(t.release(["check", "0.3.0"]), /package\.json is at 0\.2\.0/);
		t.prepared();
		refused(t.release(["check", "0.3.0"], { verify: "false" }), /verify|failed/);
		refused(t.release(["check", "0.4.0"]), /package\.json is at 0\.3\.0/);
	} finally {
		t.cleanup();
	}
	const u = setup();
	try {
		const pkg = { name: "pi-sandbox", version: "0.3.0" };
		fs.writeFileSync(path.join(u.work, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
		fs.writeFileSync(path.join(u.work, "package-lock.json"), `${JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { "": pkg } }, null, 2)}\n`);
		u.g("commit", "-qam", "bump without changelog");
		u.g("push", "-q", "origin", "main");
		u.state(u.green(u.g("rev-parse", "HEAD")));
		refused(u.release(["check", "0.3.0"]), /no "## \[0\.3\.0\]/);
	} finally {
		u.cleanup();
	}
});

test("check refuses off main, ahead of or behind origin", () => {
	const t = setup();
	try {
		t.prepared();
		t.g("switch", "-q", "-c", "other");
		refused(t.release(["check", "0.3.0"]), /Releases come from main/);
		t.g("switch", "-q", "main");
		t.g("commit", "-q", "--allow-empty", "-m", "local only");
		refused(t.release(["check", "0.3.0"]), /is not origin\/main/);
	} finally {
		t.cleanup();
	}
});

test("tag creates one annotated tag at main, locally, and refuses if it exists", () => {
	const t = setup();
	try {
		const sha = t.prepared();
		const r = t.release(["tag", "0.3.0"]);
		assert.equal(r.code, 0, r.out);
		assert.equal(t.g("cat-file", "-t", "v0.3.0"), "tag");
		assert.equal(t.g("rev-list", "-n", "1", "v0.3.0"), sha);
		assert.equal(sh(t.tmp, "git", ["--git-dir", t.remote, "tag", "--list", "v0.3.0"]), "", "not pushed");
		refused(t.release(["tag", "0.3.0"]), /already exists locally/);
	} finally {
		t.cleanup();
	}
});

test("publish pushes the tag and creates the release, once", () => {
	const t = setup();
	try {
		t.prepared();
		refused(t.release(["publish", "0.3.0"]), /doesn't exist locally/);
		assert.equal(t.release(["tag", "0.3.0"]).code, 0);
		const r = t.release(["publish", "0.3.0"]);
		assert.equal(r.code, 0, r.out);
		assert.equal(sh(t.tmp, "git", ["--git-dir", t.remote, "tag", "--list", "v0.3.0"]), "v0.3.0");
		const create = t.ghCalls().find((a) => a[0] === "release");
		assert.deepEqual(create.slice(0, 3), ["release", "create", "v0.3.0"]);
		assert.ok(create.includes("--verify-tag"));
		refused(t.release(["publish", "0.3.0"]), /already published/);
	} finally {
		t.cleanup();
	}
});

test("publish refuses a lightweight tag and a tag that isn't the tip of origin/main", () => {
	const t = setup();
	try {
		const sha = t.prepared();
		t.g("tag", "v0.3.0", `${sha}~1`);
		refused(t.release(["publish", "0.3.0"]), /lightweight/);
		t.g("tag", "-d", "v0.3.0");
		t.g("tag", "-a", "v0.3.0", "-m", "x", `${sha}~1`);
		refused(t.release(["publish", "0.3.0"]), /points at .*not origin\/main/);
		assert.equal(sh(t.tmp, "git", ["--git-dir", t.remote, "tag", "--list", "v0.3.0"]), "", "nothing pushed");
	} finally {
		t.cleanup();
	}
});

test("a publish whose release step failed resumes with the release only", () => {
	const t = setup();
	try {
		const sha = t.prepared();
		assert.equal(t.release(["tag", "0.3.0"]).code, 0);
		t.state({ ...t.green(sha), releaseFails: true });
		const failed = t.release(["publish", "0.3.0"]);
		assert.notEqual(failed.code, 0);
		assert.equal(sh(t.tmp, "git", ["--git-dir", t.remote, "tag", "--list", "v0.3.0"]), "v0.3.0", "the tag went out");
		t.state(t.green(sha));
		const resumed = t.release(["publish", "0.3.0"]);
		assert.equal(resumed.code, 0, resumed.out);
		assert.match(resumed.out, /creating the release only/);
		refused(t.release(["publish", "0.3.0"]), /already published/);
	} finally {
		t.cleanup();
	}
});

test("a remote that can't be queried refuses, never reads as \"tag absent\"", () => {
	const t = setup();
	try {
		t.prepared();
		t.g("config", `url.${path.join(t.tmp, "missing.git")}.insteadOf`, "https://github.com/acme/pi-sandbox.git");
		t.g("config", "--unset", `url.${t.remote}.insteadOf`);
		for (const cmd of ["check", "tag", "publish"]) {
			refused(t.release([cmd, "0.3.0"]), /fetch|origin|repository/i);
		}
		assert.equal(t.g("tag", "--list", "v0.3.0"), "", "nothing tagged");
	} finally {
		t.cleanup();
	}
});

test("check refuses a version whose tag is already on origin, even when it isn't local", () => {
	const t = setup();
	try {
		t.prepared();
		// Someone else published v0.3.0 from another clone; it isn't local here.
		const other = path.join(t.tmp, "other");
		sh(t.tmp, "git", ["clone", "-q", t.remote, other]);
		sh(other, "git", ["-c", "user.name=o", "-c", "user.email=o@example.invalid", "-c", "tag.gpgsign=false", "tag", "-a", "v0.3.0", "-m", "x"]);
		sh(other, "git", ["push", "-q", "origin", "v0.3.0"]);
		assert.equal(t.g("tag", "--list", "v0.3.0"), "", "not local before the run");
		refused(t.release(["check", "0.3.0"]), /already exists on origin/);
	} finally {
		t.cleanup();
	}
});

test("a failed release step can be resumed even after main has moved on", () => {
	const t = setup();
	try {
		const sha = t.prepared();
		assert.equal(t.release(["tag", "0.3.0"]).code, 0);
		t.state({ ...t.green(sha), releaseFails: true });
		assert.notEqual(t.release(["publish", "0.3.0"]).code, 0);
		// Another change lands on main before the retry.
		t.g("commit", "-q", "--allow-empty", "-m", "later change");
		t.g("push", "-q", "origin", "main");
		t.state(t.green(t.g("rev-parse", "HEAD")));
		const resumed = t.release(["publish", "0.3.0"]);
		assert.equal(resumed.code, 0, resumed.out);
		assert.match(resumed.out, /creating the release only/);
	} finally {
		t.cleanup();
	}
});

test("a required check only counts from the app the ruleset names", () => {
	const t = setup();
	try {
		const sha = t.prepared();
		const base = t.green(sha);
		// The required app failed; a newer same-named success came from another app.
		const failed = { ...base.runs[0], conclusion: "failure" };
		const impostor = { ...base.runs[0], app: { id: 999 }, started_at: "2026-12-09T11:00:00Z" };
		t.state({ ...base, runs: [failed, impostor, base.runs[1]] });
		refused(t.release(["check", "0.3.0"]), /test \(ubuntu-latest\)" is failure/);
		// Only the impostor ran: the required app's check is missing.
		t.state({ ...base, runs: [impostor, base.runs[1]] });
		refused(t.release(["check", "0.3.0"]), /has not run/);
		// A ruleset that names no app still matches by name.
		t.state({ ...base, requiredChecks: REQUIRED, runs: [impostor, base.runs[1]] });
		assert.equal(t.release(["check", "0.3.0"]).code, 0);
	} finally {
		t.cleanup();
	}
});

test("a resumed release takes its notes from the tagged commit, not from main", () => {
	const t = setup();
	try {
		const sha = t.prepared();
		assert.equal(t.release(["tag", "0.3.0"]).code, 0);
		t.state({ ...t.green(sha), releaseFails: true });
		assert.notEqual(t.release(["publish", "0.3.0"]).code, 0);
		// main rewrites the CHANGELOG before the retry, dropping the 0.3.0 heading.
		fs.writeFileSync(path.join(t.work, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n- newer\n");
		t.g("commit", "-qam", "rewrite changelog");
		t.g("push", "-q", "origin", "main");
		t.state(t.green(t.g("rev-parse", "HEAD")));
		const resumed = t.release(["publish", "0.3.0"]);
		assert.equal(resumed.code, 0, resumed.out);
		const notes = JSON.parse(fs.readFileSync(path.join(t.tmp, "gh-state.json"), "utf8")).notes;
		assert.match(notes, /- a change/);
		assert.doesNotMatch(notes, /undefined|newer/);
	} finally {
		t.cleanup();
	}
});

test("required checks and their runs are read from every page", () => {
	const t = setup();
	try {
		const sha = t.prepared();
		const base = t.green(sha);
		// The required-checks rule sits on page 2 of the ruleset, and its check failed.
		t.state({ ...base, ruleOnSecondPage: true, runs: [{ ...base.runs[0], conclusion: "failure" }, base.runs[1]] });
		refused(t.release(["check", "0.3.0"]), /is failure/);
		// The newest run of a check is on page 2 of the check runs.
		const older = { ...base.runs[0], started_at: "2026-12-09T09:00:00Z" };
		const newerFailure = { ...base.runs[0], conclusion: "failure", started_at: "2026-12-09T12:00:00Z" };
		t.state({ ...base, runs: [older, base.runs[1], newerFailure], runsSplitAt: 2 });
		refused(t.release(["check", "0.3.0"]), /is failure/);
	} finally {
		t.cleanup();
	}
});

test("tag refuses when either lockfile version field disagrees", () => {
	for (const field of ["version", "packages-root"]) {
		const t = setup();
		try {
			t.prepared();
			const file = path.join(t.work, "package-lock.json");
			const lock = JSON.parse(fs.readFileSync(file, "utf8"));
			if (field === "version") lock.version = "0.2.9";
			else lock.packages[""].version = "0.2.9";
			fs.writeFileSync(file, `${JSON.stringify(lock, null, 2)}\n`);
			t.g("commit", "-qam", `break lockfile ${field}`);
			t.g("push", "-q", "origin", "main");
			t.state(t.green(t.g("rev-parse", "HEAD")));
			refused(t.release(["tag", "0.3.0"]), /package-lock\.json is not at 0\.3\.0/);
			assert.equal(t.g("tag", "--list", "v0.3.0"), "", `no tag (${field})`);
		} finally {
			t.cleanup();
		}
	}
});

test("publish pushes only the release tag, even with push.followTags", () => {
	const t = setup();
	try {
		t.prepared();
		// An unpublished annotated tag on an older commit, reachable from the release.
		t.g("tag", "-a", "experiment", "-m", "not for release", "HEAD~1");
		assert.equal(t.release(["tag", "0.3.0"]).code, 0);
		const r = t.release(["publish", "0.3.0"]);
		assert.equal(r.code, 0, r.out);
		const remoteTags = sh(t.tmp, "git", ["--git-dir", t.remote, "tag", "--list"]).split("\n");
		assert.deepEqual(remoteTags.sort(), ["v0.2.0", "v0.3.0"]);
	} finally {
		t.cleanup();
	}
});

test("a prepare whose commit is rejected rolls back, so it can simply be re-run", () => {
	const t = setup();
	try {
		const hook = path.join(t.work, ".git", "hooks", "pre-commit");
		fs.writeFileSync(hook, "#!/bin/sh\necho 'hook says no' >&2\nexit 1\n", { mode: 0o755 });
		refused(t.release(["prepare", "0.3.0"]), /hook says no|commit/);
		assert.equal(t.g("rev-parse", "--abbrev-ref", "HEAD"), "main");
		assert.equal(t.g("status", "--porcelain"), "", "nothing left staged or modified");
		assert.equal(t.g("branch", "--list", "release/v0.3.0"), "", "no half-made branch");
		fs.rmSync(hook);
		assert.equal(t.release(["prepare", "0.3.0"]).code, 0);
	} finally {
		t.cleanup();
	}
});

test("the remaining gates each refuse before doing anything", () => {
	// An empty dated section.
	const empty = setup();
	try {
		empty.prepared();
		const file = path.join(empty.work, "CHANGELOG.md");
		fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("- a change\n", ""));
		empty.g("commit", "-qam", "empty the section");
		empty.g("push", "-q", "origin", "main");
		empty.state(empty.green(empty.g("rev-parse", "HEAD")));
		refused(empty.release(["tag", "0.3.0"]), /section is empty/);
		assert.equal(empty.g("tag", "--list", "v0.3.0"), "");
	} finally {
		empty.cleanup();
	}
	// Not the pi-sandbox repository.
	const other = setup();
	try {
		fs.writeFileSync(path.join(other.work, "package.json"), '{"name":"something-else","version":"0.2.0"}\n');
		refused(other.release(["check", "0.3.0"]), /root of the pi-sandbox repository/);
	} finally {
		other.cleanup();
	}
	// An origin that isn't on GitHub.
	const gitlab = setup();
	try {
		gitlab.prepared();
		gitlab.g("config", "remote.origin.url", "https://gitlab.com/acme/pi-sandbox.git");
		gitlab.g("config", `url.${gitlab.remote}.insteadOf`, "https://gitlab.com/acme/pi-sandbox.git");
		refused(gitlab.release(["tag", "0.3.0"]), /not a GitHub repository/);
		assert.equal(gitlab.g("tag", "--list", "v0.3.0"), "");
	} finally {
		gitlab.cleanup();
	}
	// No Unreleased heading to release.
	const noHeading = setup();
	try {
		const file = path.join(noHeading.work, "CHANGELOG.md");
		fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("## Unreleased", "## Later"));
		noHeading.g("commit", "-qam", "no unreleased heading");
		noHeading.g("push", "-q", "origin", "main");
		refused(noHeading.release(["prepare", "0.3.0"]), /no "## Unreleased" section/);
		assert.equal(noHeading.g("rev-parse", "--abbrev-ref", "HEAD"), "main");
	} finally {
		noHeading.cleanup();
	}
});

test("resuming a published tag whose commit has no notes refuses before creating a release", () => {
	const t = setup();
	try {
		const sha = t.prepared();
		// Publish a tag by hand at a commit whose CHANGELOG has no 0.3.0 section.
		t.g("tag", "-a", "v0.3.0", "-m", "x", `${sha}~1`);
		t.g("push", "-q", "--no-follow-tags", "origin", "refs/tags/v0.3.0");
		refused(t.release(["publish", "0.3.0"]), /no non-empty 0\.3\.0 section/);
		assert.equal(t.ghCalls().filter((a) => a[0] === "release" && a[1] === "create").length, 0, "no release created");
	} finally {
		t.cleanup();
	}
});

test("publish names the tag's destination, so a push mapping can't rename it", () => {
	const t = setup();
	try {
		t.prepared();
		t.g("config", "remote.origin.push", "refs/tags/*:refs/tags/archive/*");
		assert.equal(t.release(["tag", "0.3.0"]).code, 0);
		const r = t.release(["publish", "0.3.0"]);
		assert.equal(r.code, 0, r.out);
		const remoteTags = sh(t.tmp, "git", ["--git-dir", t.remote, "tag", "--list"]).split("\n");
		assert.deepEqual(remoteTags.sort(), ["v0.2.0", "v0.3.0"]);
	} finally {
		t.cleanup();
	}
});

test("every command refuses when origin pushes somewhere other than where it fetches", () => {
	for (const how of ["pushurl", "pushInsteadOf", "second url"]) {
		const t = setup();
		try {
			t.prepared();
			const elsewhere = path.join(t.tmp, "elsewhere.git");
			sh(t.tmp, "git", ["init", "-q", "--bare", elsewhere]);
			if (how === "pushurl") t.g("config", "remote.origin.pushurl", elsewhere);
			else if (how === "pushInsteadOf") t.g("config", `url.${elsewhere}.pushInsteadOf`, "https://github.com/acme/pi-sandbox.git");
			// Fetch reads only the first URL; a push goes to every one.
			else t.g("config", "--add", "remote.origin.url", elsewhere);
			refused(t.release(["tag", "0.3.0"]), /pushes to .* not where it fetches|has 2 URLs/);
			refused(t.release(["publish", "0.3.0"]), /pushes to .* not where it fetches|has 2 URLs/);
			assert.equal(t.g("tag", "--list", "v0.3.0"), "", `${how}: no local tag`);
			for (const repo of [t.remote, elsewhere]) {
				assert.equal(sh(t.tmp, "git", ["--git-dir", repo, "tag", "--list", "v0.3.0"]), "", `${how}: no tag in ${repo}`);
			}
		} finally {
			t.cleanup();
		}
	}
});
