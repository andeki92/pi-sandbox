#!/usr/bin/env node
// pi-sandbox upgrade: keep this machine on the latest pi-sandbox release.
//
//   upgrade.mjs            install the latest release now, if it is newer
//   upgrade.mjs --check    report the installed and the latest release; change nothing
//   upgrade.mjs --if-due   as the first, but at most once an hour (the managed `pi`
//                          launcher runs this before every session)
//
// It only acts on pi-sandbox installed as a Pi git package, under
// <agent dir>/git/<host>/<owner>/<repo>; a development checkout is left alone.
//
// The latest release is GitHub's (never a draft or a prerelease). Its tag must be
// annotated, on origin's main, and name the version package.json gives at that tag.
// The checkout moves to the tag, then dependencies, Pi's settings, the managed
// launcher and the preflight follow, and the guest image is rebuilt when the
// release changed image/. Any failure puts the previous version back.
//
// Exit status: 0 up to date, updated, or the check could not run (the installed
// version carries on); 1 the update failed (and was rolled back, if it had started);
// 3 the release was refused, or the checkout is not in a state to move.
//
// Environment: PI_SANDBOX_ROOT (the package), PI_CODING_AGENT_DIR,
// PI_SANDBOX_STATE_DIR, PI_SANDBOX_IMAGE (a custom image is never rebuilt), and
// test seams: PI_SANDBOX_RELEASES_URL (an http(s) or file: URL of the latest
// release) and PI_SANDBOX_UPGRADE_STEP (a program run in place of each step).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { imageRecipeHash, recordedImageHash, recordImageHash, stateDir } from "./image-hash.mjs";

const env = process.env;
const ROOT = fs.realpathSync(env.PI_SANDBOX_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const AGENT_DIR = env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const STATE_DIR = stateDir(env);
const STATE_FILE = path.join(STATE_DIR, "upgrade.json");
const LOCK_DIR = path.join(STATE_DIR, "upgrade.lock");
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const LOCK_WAIT_MS = 15 * 60 * 1000;

class Refusal extends Error {}
const say = (msg) => process.stderr.write(`[pi-sandbox] ${msg}\n`);

function run(cmd, args, opts = {}) {
	return spawnSync(cmd, args, { encoding: "utf8", ...opts });
}
function git(...args) {
	const r = run("git", ["-C", ROOT, ...args]);
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || "").trim()}`);
	return r.stdout.trim();
}

/** "1.2.3" or "v1.2.3" as numbers, or undefined. */
function parseVersion(v) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? "").trim());
	return m ? m.slice(1).map(Number) : undefined;
}
const newer = (a, b) => {
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
	return false;
};

/** The repo this checkout is a Pi git package of ("github.com/owner/repo"), or undefined. */
function packageRepo() {
	let gitRoot;
	try {
		gitRoot = path.join(fs.realpathSync(AGENT_DIR), "git") + path.sep;
	} catch {
		return undefined;
	}
	if (!ROOT.startsWith(gitRoot)) return undefined;
	const repo = ROOT.slice(gitRoot.length).split(path.sep).join("/");
	return repo.split("/").length === 3 ? repo : undefined;
}

const installedVersion = () => JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

function readState() {
	try {
		return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
	} catch {
		return {};
	}
}
function writeState(update) {
	fs.mkdirSync(STATE_DIR, { recursive: true });
	fs.writeFileSync(STATE_FILE, `${JSON.stringify({ ...readState(), ...update }, null, 2)}\n`);
}

/** The latest release's tag, from GitHub (or the test seam). */
async function latestReleaseTag(repo) {
	const [host, owner, name] = repo.split("/");
	const url = env.PI_SANDBOX_RELEASES_URL || (host === "github.com" ? `https://api.github.com/repos/${owner}/${name}/releases/latest` : undefined);
	if (!url) throw new Error(`no release source for ${host}`);
	let body;
	if (url.startsWith("file:")) {
		body = JSON.parse(fs.readFileSync(fileURLToPath(url), "utf8"));
	} else {
		const res = await fetch(url, {
			headers: { accept: "application/vnd.github+json", "user-agent": "pi-sandbox-upgrade" },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`${url} answered ${res.status}`);
		body = await res.json();
	}
	if (body.draft || body.prerelease) throw new Error("the latest release is a draft or a prerelease");
	if (!parseVersion(body.tag_name)) throw new Error(`the latest release has no version tag (${body.tag_name})`);
	return body.tag_name;
}

/** Fetch the tag and main, and refuse a tag that isn't an annotated release tag on main. */
function verifyTag(tag, version) {
	git("fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main", `+refs/tags/${tag}:refs/tags/${tag}`);
	if (git("cat-file", "-t", `refs/tags/${tag}`) !== "tag") throw new Refusal(`${tag} is not an annotated tag.`);
	const commit = git("rev-parse", `refs/tags/${tag}^{commit}`);
	if (run("git", ["-C", ROOT, "merge-base", "--is-ancestor", commit, "refs/remotes/origin/main"]).status !== 0) {
		throw new Refusal(`${tag} is not on origin's main.`);
	}
	const tagged = JSON.parse(git("show", `${commit}:package.json`)).version;
	if (tagged !== version) throw new Refusal(`${tag} carries package.json version ${tagged}, not ${version}.`);
	return commit;
}

/** Point Pi's settings entry for this package at a ref; returns the entry it replaced. */
function setPackageRef(repo, ref) {
	const file = path.join(AGENT_DIR, "settings.json");
	const settings = JSON.parse(fs.readFileSync(file, "utf8"));
	const base = `git:${repo}`;
	const ours = (src) => typeof src === "string" && (src === base || src.startsWith(`${base}@`));
	let previous;
	settings.packages = (settings.packages ?? []).map((entry) => {
		const src = typeof entry === "string" ? entry : entry?.source;
		if (!ours(src)) return entry;
		previous = src;
		const next = `${base}@${ref}`;
		return typeof entry === "string" ? next : { ...entry, source: next };
	});
	if (!previous) throw new Refusal(`Pi's settings (${file}) don't load ${base}.`);
	fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
	return previous;
}

/** Run one step of the install from the checkout as it now is; a test can stand in for all of them. */
function step(name, cmd, args, opts = {}) {
	const options = { cwd: ROOT, ...opts, env: { ...env, PI_SANDBOX_ROOT: ROOT, ...opts.env } };
	const r = env.PI_SANDBOX_UPGRADE_STEP ? run(env.PI_SANDBOX_UPGRADE_STEP, [name, ...args], options) : run(cmd, args, options);
	if (r.status !== 0) {
		const detail = `${r.stderr || ""}${r.stdout || ""}`.trim().split("\n").slice(-5).join("\n");
		throw new Error(`${name} failed${detail ? `:\n${detail}` : ""}`);
	}
}

function installSteps() {
	step("dependencies", "npm", ["ci", "--ignore-scripts", "--include=optional", "--no-fund", "--no-audit", "--loglevel=error", "--progress=false"]);
	// Refresh the managed launcher for the Pi version already installed (no Pi download).
	let pi;
	try {
		pi = fs.readFileSync(path.join(AGENT_DIR, "install", "current-version"), "utf8").trim();
	} catch {}
	if (pi) step("launcher", "bash", [path.join(ROOT, "libexec", "self-update.sh"), "--version", pi]);
	// The preflight a session would run, from a directory it accepts as a workspace.
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sandbox-upgrade-"));
	try {
		step("check", "node", [path.join(ROOT, "extensions", "sandbox", "preflight.mjs")], { cwd, env: { PI_CODING_AGENT_DIR: AGENT_DIR } });
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
}

/** Take the upgrade lock, waiting out another upgrade; a lock whose process is gone is stale. */
async function withLock(fn) {
	fs.mkdirSync(STATE_DIR, { recursive: true });
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			fs.mkdirSync(LOCK_DIR);
			fs.writeFileSync(path.join(LOCK_DIR, "pid"), String(process.pid));
			break;
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			let holder;
			try {
				holder = Number(fs.readFileSync(path.join(LOCK_DIR, "pid"), "utf8"));
				process.kill(holder, 0);
			} catch {
				fs.rmSync(LOCK_DIR, { recursive: true, force: true });
				continue;
			}
			if (Date.now() > deadline) throw new Error(`another upgrade (pid ${holder}) still holds ${LOCK_DIR}`);
			await new Promise((r) => setTimeout(r, 1000));
		}
	}
	try {
		return await fn();
	} finally {
		fs.rmSync(LOCK_DIR, { recursive: true, force: true });
	}
}

async function main(mode) {
	const repo = packageRepo();
	if (!repo) {
		if (mode !== "--if-due") say(`${ROOT} is not installed as a Pi git package, so it isn't upgraded.`);
		return 0;
	}
	if (mode === "--if-due") {
		// Checked within the hour, or failed to check within ten minutes: don't hold up the launch.
		const state = readState();
		if (Date.now() - Date.parse(state.checkedAt ?? "") < CHECK_INTERVAL_MS) return 0;
		if (Date.now() - Date.parse(state.checkFailedAt ?? "") < RETRY_AFTER_FAILURE_MS) return 0;
	}

	return withLock(async () => {
		const current = installedVersion();
		let tag;
		try {
			tag = await latestReleaseTag(repo);
		} catch (error) {
			say(`WARN: could not check for a newer pi-sandbox (${error.message}); carrying on with ${current}.`);
			writeState({ checkFailedAt: new Date().toISOString() });
			return 0;
		}
		writeState({ checkedAt: new Date().toISOString(), latest: tag });
		const latest = parseVersion(tag);
		const available = newer(latest, parseVersion(current));
		if (mode === "--check") {
			process.stdout.write(`installed ${current}, latest ${tag.replace(/^v/, "")}${available ? ": run pi-sandbox upgrade" : ""}\n`);
			return 0;
		}
		if (!available) return 0;

		const version = tag.replace(/^v/, "");
		if (git("status", "--porcelain", "--untracked-files=no")) throw new Refusal(`${ROOT} has local changes; not moving it to ${tag}.`);
		const commit = verifyTag(tag, version);
		const previousCommit = git("rev-parse", "HEAD");
		const previousHash = recordedImageHash(env);
		say(`Updating pi-sandbox ${current} → ${version}...`);

		let previousRef;
		const rollBack = (error) => {
			say(`ERROR: the update to ${version} failed, so ${current} stays: ${error.message}`);
			try {
				git("checkout", "--quiet", "--detach", previousCommit);
				if (previousRef) setPackageRef(repo, previousRef.slice(`git:${repo}@`.length));
				installSteps();
			} catch (again) {
				say(`ERROR: restoring ${current} failed too (${again.message}). Run pi-sandbox bootstrap from ${ROOT}.`);
			}
			return 1;
		};
		try {
			git("-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit);
			previousRef = setPackageRef(repo, tag);
			installSteps();
			const hash = imageRecipeHash(ROOT);
			if (!env.PI_SANDBOX_IMAGE && hash !== previousHash) {
				say("The guest image recipe changed: rebuilding pi-sandbox:latest (a few minutes)...");
				step("image", "bash", [path.join(ROOT, "libexec", "build-image.sh"), "--force"]);
				recordImageHash(hash, env);
			}
		} catch (error) {
			return rollBack(error);
		}
		writeState({ installed: version });
		say(`Updated pi-sandbox to ${version}.`);
		return 0;
	});
}

const mode = process.argv[2];
if (mode && !["--check", "--if-due"].includes(mode)) {
	process.stderr.write("Usage: pi-sandbox upgrade [--check | --if-due]\n");
	process.exit(2);
}
main(mode).then(
	(code) => process.exit(code),
	(error) => {
		const refused = error instanceof Refusal;
		say(`${refused ? "REFUSED" : "ERROR"}: ${error.message}`);
		process.exit(refused ? 3 : 1);
	},
);
