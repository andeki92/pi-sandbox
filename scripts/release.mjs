#!/usr/bin/env node
// Release pi-sandbox. Every step refuses rather than guesses; nothing here
// force-pushes, moves or deletes a tag (the repo's rulesets forbid that anyway).
//
//   prepare <version>   on an up-to-date main: branch release/v<version>, set the
//                       version in package.json/package-lock.json, turn the
//                       CHANGELOG's "## Unreleased" into "## [<version>] - <date>",
//                       and commit. Open a PR from the branch and merge it.
//   check <version>     every gate a release must pass, on the current main
//   tag <version>       check, then create the annotated tag v<version> locally
//   publish <version>   push v<version> and create its GitHub release, once the
//                       tag is the tip of origin/main and the gates still hold
//
// Test seams (used by test/release.test.mjs): RELEASE_GH (default "gh"),
// RELEASE_VERIFY (a shell command; default "bin/pi-sandbox verify"),
// RELEASE_TODAY (YYYY-MM-DD).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const GH = process.env.RELEASE_GH || "gh";
const VERIFY = process.env.RELEASE_VERIFY || "bin/pi-sandbox verify";

class Refusal extends Error {}
const refuse = (msg) => {
	throw new Refusal(msg);
};
const log = (msg) => process.stdout.write(`[release] ${msg}\n`);

function run(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...opts });
	if (r.error) refuse(`${cmd} failed to start: ${r.error.message}`);
	return r;
}
function git(...args) {
	const r = run("git", args);
	if (r.status !== 0) refuse(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
	return r.stdout.trim();
}
function gh(...args) {
	const r = run(GH, args);
	if (r.status !== 0) refuse(`${GH} ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
	return r.stdout;
}

// --- versions -----------------------------------------------------------------
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
function parseVersion(v) {
	const m = SEMVER.exec(v ?? "");
	if (!m) refuse(`"${v}" is not a release version (X.Y.Z, no "v", no pre-release suffix).`);
	return m.slice(1).map(Number);
}
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
function latestTag(except) {
	const tags = git("tag", "--list", "v*")
		.split("\n")
		.filter((t) => t !== except && SEMVER.test(t.slice(1)));
	return tags.sort((a, b) => cmp(parseVersion(b.slice(1)), parseVersion(a.slice(1))))[0];
}

// --- repo state -----------------------------------------------------------------
function readJson(file) {
	return JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
}
function assertPackageRoot() {
	if (!fs.existsSync(path.join(ROOT, "package.json")) || readJson("package.json").name !== "pi-sandbox") {
		refuse("Run this from the root of the pi-sandbox repository.");
	}
}
function repoSlug() {
	// The configured URL, not `git remote get-url`, which applies insteadOf rewrites.
	const url = git("config", "--get", "remote.origin.url");
	const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
	if (!m) refuse(`origin (${url}) is not a GitHub repository.`);
	return m[1];
}
/** The gates read origin's one fetch URL; refuse if a push would go anywhere else (extra URLs, pushurl, pushInsteadOf). */
function assertPushGoesToOrigin() {
	const fetchUrls = git("remote", "get-url", "--all", "origin").split("\n");
	const pushUrls = git("remote", "get-url", "--push", "--all", "origin").split("\n");
	// A fetch reads only the first URL but a push goes to every one, so exactly one.
	if (fetchUrls.length !== 1) refuse(`origin has ${fetchUrls.length} URLs: the gates read the first, a push would go to all of them.`);
	const same = pushUrls.length === fetchUrls.length && pushUrls.every((u, i) => u === fetchUrls[i]);
	if (!same) refuse(`origin pushes to ${pushUrls.join(", ")}, not where it fetches (${fetchUrls.join(", ")}).`);
}

function assertCleanMainUpToDate() {
	// Every command checks the destination first, so a bad setup stops before verify.
	assertPushGoesToOrigin();
	if (git("status", "--porcelain")) refuse("The working tree has uncommitted changes.");
	const branch = git("rev-parse", "--abbrev-ref", "HEAD");
	if (branch !== "main") refuse(`Releases come from main; this is "${branch}".`);
	// One fetch answers every "is it on origin?" question: origin's tags are mirrored
	// under refs/remotes/origin/tags/, and a fetch that fails refuses here, so no gate
	// can read an unreachable remote as "absent". --no-prune(-tags) on the command
	// line beats fetch.* and remote.origin.* config, which would otherwise delete
	// the local tag that "tag" just made.
	git(
		"fetch", "--quiet", "--no-prune", "--no-prune-tags", "--tags", "origin",
		"+refs/heads/main:refs/remotes/origin/main",
		"+refs/tags/*:refs/remotes/origin/tags/*",
	);
	const head = git("rev-parse", "HEAD");
	const remote = git("rev-parse", "origin/main");
	if (head !== remote) refuse(`main (${head.slice(0, 7)}) is not origin/main (${remote.slice(0, 7)}): pull or push first.`);
	return head;
}

// --- CHANGELOG ------------------------------------------------------------------
/** The CHANGELOG section for `version`, from the working tree or, given a ref, from that commit. */
function changelogSection(version, ref) {
	const text = ref ? git("show", `${ref}:CHANGELOG.md`) : fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
	const heading = new RegExp(`^## \\[${version.replace(/\./g, "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m");
	const m = heading.exec(text);
	if (!m) return undefined;
	const rest = text.slice(m.index + m[0].length);
	const next = rest.search(/^## /m);
	return (next === -1 ? rest : rest.slice(0, next)).trim();
}

// --- gates ----------------------------------------------------------------------
function requiredChecks(slug) {
	// Every page: a required-checks rule past the first 30 rules must still count.
	const rules = JSON.parse(gh("api", "--paginate", "--slurp", `repos/${slug}/rules/branches/main`)).flat();
	// Each required check is a name plus, usually, the app that must report it.
	const checks = rules
		.filter((r) => r.type === "required_status_checks")
		.flatMap((r) => r.parameters?.required_status_checks ?? [])
		.map((c) => ({ context: c.context, app: c.integration_id }));
	if (checks.length === 0) refuse("main has no required status checks in its rulesets; refusing to release unchecked code.");
	const seen = new Set();
	return checks.filter((c) => !seen.has(`${c.context}@${c.app}`) && seen.add(`${c.context}@${c.app}`));
}
function assertCiGreen(slug, sha) {
	const required = requiredChecks(slug);
	const runs = JSON.parse(gh("api", "--paginate", "--slurp", `repos/${slug}/commits/${sha}/check-runs?per_page=100`)).flatMap(
		(page) => page.check_runs ?? [],
	);
	for (const { context: name, app } of required) {
		// A same-named run from another app doesn't satisfy a check the ruleset ties to an app.
		const latest = runs
			.filter((r) => r.name === name && (app === undefined || r.app?.id === app))
			.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0];
		if (!latest) refuse(`CI check "${name}" has not run on ${sha.slice(0, 7)}.`);
		if (latest.status !== "completed") refuse(`CI check "${name}" is still ${latest.status} on ${sha.slice(0, 7)}.`);
		if (latest.conclusion !== "success") refuse(`CI check "${name}" is ${latest.conclusion} on ${sha.slice(0, 7)}.`);
	}
	log(`CI green on ${sha.slice(0, 7)}: ${required.map((c) => c.context).join(", ")}`);
}
/** `releasing`: the tag being published, which already exists and isn't "a previous release". */
function assertVersionReady(version, releasing) {
	const v = parseVersion(version);
	const pkg = readJson("package.json").version;
	const lock = readJson("package-lock.json");
	if (pkg !== version) refuse(`package.json is at ${pkg}, not ${version}: run "prepare ${version}" first.`);
	if (lock.version !== version || lock.packages?.[""]?.version !== version) refuse(`package-lock.json is not at ${version}.`);
	const latest = latestTag(releasing);
	if (latest && cmp(v, parseVersion(latest.slice(1))) <= 0) refuse(`${version} is not newer than the latest release, ${latest}.`);
	const section = changelogSection(version);
	if (section === undefined) refuse(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section.`);
	if (!section) refuse(`CHANGELOG.md's ${version} section is empty.`);
}
/** The tag object id of `tag` on origin, or "" if origin has none. Valid after assertCleanMainUpToDate's fetch. */
function remoteTagObject(tag) {
	const r = run("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/tags/${tag}`]);
	return r.status === 0 ? r.stdout.trim() : "";
}
function assertTagFree(slug, tag) {
	if (remoteTagObject(tag)) refuse(`${tag} already exists on origin; published tags can't be moved.`);
	if (git("tag", "--list", tag)) refuse(`${tag} already exists locally.`);
}
function runVerify() {
	log(`Running ${VERIFY} (boots a real VM)...`);
	const r = spawnSync(VERIFY, { cwd: ROOT, shell: true, stdio: "inherit", env: { ...process.env, PI_SANDBOX_ROOT: ROOT } });
	if (r.status !== 0) refuse(`${VERIFY} failed (exit ${r.status}).`);
}

// --- commands -------------------------------------------------------------------
function prepare(version) {
	parseVersion(version);
	assertCleanMainUpToDate();
	const tag = `v${version}`;
	assertTagFree(repoSlug(), tag);
	const latest = latestTag();
	if (latest && cmp(parseVersion(version), parseVersion(latest.slice(1))) <= 0) refuse(`${version} is not newer than ${latest}.`);

	const file = path.join(ROOT, "CHANGELOG.md");
	const text = fs.readFileSync(file, "utf8");
	const m = /^## Unreleased[ \t]*\n/m.exec(text);
	if (!m) refuse('CHANGELOG.md has no "## Unreleased" section to release.');
	const rest = text.slice(m.index + m[0].length);
	const end = rest.search(/^## /m);
	if (!(end === -1 ? rest : rest.slice(0, end)).trim()) refuse("CHANGELOG.md's Unreleased section is empty: nothing to release.");
	const today = process.env.RELEASE_TODAY || new Date().toISOString().slice(0, 10);

	const branch = `release/${tag}`;
	git("switch", "--quiet", "-c", branch);
	try {
		fs.writeFileSync(file, `${text.slice(0, m.index)}## Unreleased\n\n## [${version}] - ${today}\n${rest}`);
		for (const f of ["package.json", "package-lock.json"]) {
			const j = readJson(f);
			j.version = version;
			if (f === "package-lock.json" && j.packages?.[""]) j.packages[""].version = version;
			fs.writeFileSync(path.join(ROOT, f), `${JSON.stringify(j, null, 2)}\n`);
		}
		git("add", "CHANGELOG.md", "package.json", "package-lock.json");
		git("commit", "--quiet", "-m", `chore: release ${version}`);
	} catch (e) {
		// Undo everything prepare did (the tree was clean on main before it), so the
		// fix for whatever refused, a commit hook say, is followed by a plain re-run.
		run("git", ["reset", "--quiet", "--hard"]);
		run("git", ["switch", "--quiet", "main"]);
		run("git", ["branch", "--quiet", "-D", branch]);
		throw e;
	}
	log(`On branch release/${tag} with "chore: release ${version}". Open a PR from it; after it merges, run: check ${version}`);
}

function check(version) {
	assertPackageRoot();
	parseVersion(version);
	const sha = assertCleanMainUpToDate();
	const slug = repoSlug();
	assertTagFree(slug, `v${version}`);
	assertVersionReady(version);
	assertCiGreen(slug, sha);
	runVerify();
	log(`${version} is ready to tag at ${sha.slice(0, 7)}.`);
	return sha;
}

function tag(version) {
	const sha = check(version);
	git("tag", "--annotate", `v${version}`, "--message", `pi-sandbox ${version}`, sha);
	log(`Created v${version} at ${sha.slice(0, 7)} (local only). Publish with: publish ${version}`);
}

function publish(version) {
	assertPackageRoot();
	parseVersion(version);
	const t = `v${version}`;
	const sha = assertCleanMainUpToDate();
	if (!git("tag", "--list", t)) refuse(`${t} doesn't exist locally: run "tag ${version}" first.`);
	if (git("cat-file", "-t", t) !== "tag") refuse(`${t} is a lightweight tag; releases use annotated tags.`);
	const slug = repoSlug();
	// Notes come from the tagged commit (on a resume, main's CHANGELOG may have
	// moved on); each branch checks them before its first irreversible step.
	const notesFromTag = () => {
		const section = changelogSection(version, t);
		if (!section) refuse(`${t}'s CHANGELOG.md has no non-empty ${version} section.`);
		return section;
	};
	let section;
	const remoteTag = remoteTagObject(t);
	if (remoteTag) {
		// Resume a publish whose release step failed: same tag object, no release yet.
		if (remoteTag !== git("rev-parse", t)) refuse(`${t} on origin is a different tag object than the local one.`);
		if (run(GH, ["release", "view", t, "--repo", slug]).status === 0) refuse(`${t} is already published.`);
		section = notesFromTag();
		log(`${t} is already on origin without a release; creating the release only.`);
	} else {
		// The first push: the tag must be the tip of origin/main. A resume can't
		// require that, since main may have moved on since the tag went out.
		const target = git("rev-list", "-n", "1", t);
		if (target !== sha) refuse(`${t} points at ${target.slice(0, 7)}, not origin/main (${sha.slice(0, 7)}).`);
		assertVersionReady(version, t);
		assertCiGreen(slug, sha);
		section = notesFromTag();
		// Only this tag: push.followTags would also publish any other unpublished
		// annotated tag reachable from it, and published tags can never be removed.
		// The explicit destination keeps a remote.origin.push mapping from renaming it.
		git("push", "--quiet", "--no-follow-tags", "origin", `refs/tags/${t}:refs/tags/${t}`);
	}
	const notes = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "release-")), "notes.md");
	fs.writeFileSync(notes, `${section}\n`);
	gh("release", "create", t, "--repo", slug, "--title", `pi-sandbox ${version}`, "--notes-file", notes, "--verify-tag");
	log(`Published ${t}. Consumers pinning a ref (PI_SANDBOX_REF) can now move to ${t}.`);
}

const [command, version] = process.argv.slice(2);
const commands = { prepare, check, tag, publish };
try {
	if (!commands[command] || !version) {
		process.stderr.write("Usage: scripts/release.mjs <prepare|check|tag|publish> <X.Y.Z>\n");
		process.exit(2);
	}
	assertPackageRoot();
	commands[command](version);
} catch (e) {
	if (e instanceof Refusal) {
		process.stderr.write(`[release] REFUSED: ${e.message}\n`);
		process.exit(3);
	}
	throw e;
}
