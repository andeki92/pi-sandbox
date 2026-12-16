#!/usr/bin/env node
// pi-sandbox upgrade: keep this machine on the latest pi-sandbox release.
//
//   upgrade.mjs            install the latest release now, if it is newer
//   upgrade.mjs --check    report whether a newer release would be installed; change nothing
//   upgrade.mjs --if-due   as the first, but at most once an hour (the managed `pi`
//                          launcher runs this before every session)
//   upgrade.mjs --clear-journal
//                          forget an interrupted update (bootstrap runs this once it
//                          has set the install up whole)
//
// It only acts on pi-sandbox installed as a Pi git package, under
// <agent dir>/git/<host>/<owner>/<repo>; a development checkout is left alone.
//
// A release is installed only if GitHub calls it the latest (never a draft or a
// prerelease) and its tag is annotated, on origin's main, and names the version
// package.json gives at that tag. Installing moves the checkout to the tag, points
// Pi's settings at it, installs the dependencies (the installed ones kept aside),
// refreshes the managed launcher, runs the session preflight, and rebuilds the
// managed guest image when its recipe (image/, and the `[image] packages` the sandbox
// config adds) differs from the one it was built from.
//
// The update is journalled before anything moves. A failed step rolls back to the
// previous version, with the dependencies it had; an update or a rollback cut short
// is carried on by the next run, from where it stood. State lives under the agent
// dir, which the sandbox never mounts, so nothing in a guest can write it. One lock
// serialises every run, so a launch waits out an update instead of starting a
// session on a checkout that is being replaced.
//
// Exit status: 0 up to date, updated, or the release could not be reached (the
// installed version carries on); 1 the update failed and the previous version is
// back; 3 refused (the release, or this install's state, doesn't pass the checks);
// 4 the update failed and so did restoring the previous version (or it couldn't be
// started): the install needs repair, and the next run tries the restore again;
// 5 another update still held the lock after the wait: no session should start yet.
//
// Environment: PI_SANDBOX_ROOT (the package), PI_CODING_AGENT_DIR, PI_SANDBOX_IMAGE and the sandbox config (which image `pi`
// boots), and test seams: PI_SANDBOX_RELEASES_URL (an http(s) or file: URL of the
// latest release), PI_SANDBOX_UPGRADE_STEP (a program run in place of each step, and
// asked "image-present"), and PI_SANDBOX_UPGRADE_LOCK_WAIT_MS.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Only Node built-ins below these: the updater runs while node_modules is moved aside.
import { DEFAULT_CUSTOM_IMAGE_TAG } from "../extensions/sandbox/backend.ts";
import { expandHomePath, loadSandboxConfig } from "../extensions/sandbox/config.ts";
import { imagePackages } from "./image-extras.mjs";
import { imageRecipeHash, recordedImageHash, recordImageHash, stateDir } from "./image-hash.mjs";

const env = process.env;
const ROOT = fs.realpathSync(env.PI_SANDBOX_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
// Absolute, like every path a step is handed: steps run from other directories.
const AGENT_DIR = path.resolve(env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"));
// From the checkout's own path, so every entrypoint of this install shares it; absolute,
// since steps run in other directories and write their pid into the lock.
const STATE_DIR = path.resolve(stateDir(ROOT, env));
// One journal per checkout: two installs under one account never act on each other's.
const STATE_FILE = path.join(STATE_DIR, `upgrade-${crypto.createHash("sha256").update(ROOT).digest("hex").slice(0, 16)}.json`);
// One lock for every install: they share the guest image store.
const LOCK_DIR = path.join(STATE_DIR, "upgrade.lock");
// Taken only while removing an abandoned upgrade lock.
const RECOVERY_DIR = path.join(STATE_DIR, "upgrade.lock.recovery");
const RECOVERY_GRACE_MS = 30_000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const GIT_FETCH_TIMEOUT_MS = 30_000;
const LOCK_WAIT_MS = Number(env.PI_SANDBOX_UPGRADE_LOCK_WAIT_MS) || 15 * 60 * 1000;
const NODE_MODULES = path.join(ROOT, "node_modules");
// The installed dependencies, kept aside while an update runs: rolling back must not
// depend on downloading them again.
const KEPT_MODULES = path.join(ROOT, ".node_modules.previous");

class Refusal extends Error {}
/** The release or its tag couldn't be reached: the installed version carries on. */
class Unreachable extends Error {}
/** Another update still holds the lock: its install may be incomplete, so no session should start yet. */
class Busy extends Error {}
const say = (msg) => process.stderr.write(`[pi-sandbox] ${msg}\n`);

/**
 * The environment every step runs with: paths a session resolves from its launch
 * directory, resolved from here, since steps run from the checkout or a temporary
 * directory. A relative one would otherwise name another file, or another install.
 */
const STEP_ENV = (() => {
	const resolved = { ...env, PI_SANDBOX_ROOT: ROOT, PI_CODING_AGENT_DIR: AGENT_DIR };
	// Every path variable the steps read (self-update.sh, build-image.sh, the preflight, image-hash.mjs).
	const paths = ["PI_BIN_DIR", "PI_SANDBOX_CONFIG", "PI_SANDBOX_CONFIG_DIR", "PI_SANDBOX_QEMU_PATH", "GONDOLIN_KRUN_RUNNER", "PI_SANDBOX_KVM_DEVICE"];
	for (const key of [...paths, "XDG_CONFIG_HOME", "XDG_DATA_HOME", "HOME", "TMPDIR"]) {
		const value = env[key]?.trim();
		if (value) resolved[key] = path.resolve(expandHomePath(value));
	}
	return resolved;
})();

function run(cmd, args, opts = {}) {
	return spawnSync(cmd, args, { encoding: "utf8", ...opts });
}
function git(...args) {
	const r = run("git", ["-C", ROOT, ...args]);
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || "").trim()}`);
	return r.stdout.trim();
}
const isAncestorOfMain = (commit) => run("git", ["-C", ROOT, "merge-base", "--is-ancestor", commit, "refs/remotes/origin/main"]).status === 0;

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

/** Write a file whole: a crash leaves the old content or the new, never part of either. */
function writeAtomic(file, text, mode) {
	const tmp = `${file}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
	fs.renameSync(tmp, file);
}

/** This checkout's journal; one written for another checkout doesn't count. */
function readState() {
	let state;
	try {
		state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
	} catch {
		return {};
	}
	return state?.root === ROOT ? state : {};
}
function writeState(update) {
	fs.mkdirSync(STATE_DIR, { recursive: true });
	writeAtomic(STATE_FILE, `${JSON.stringify({ ...readState(), ...update, root: ROOT }, null, 2)}\n`);
}

/** The latest release's tag, from GitHub (or the test seam). */
async function latestReleaseTag(repo) {
	const [host, owner, name] = repo.split("/");
	const url = env.PI_SANDBOX_RELEASES_URL || (host === "github.com" ? `https://api.github.com/repos/${owner}/${name}/releases/latest` : undefined);
	if (!url) throw new Refusal(`there is no release source for ${host}.`);
	let body;
	try {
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
	} catch (error) {
		throw new Unreachable(error.message);
	}
	// Reached, but not a release to install: a refusal, not an outage.
	if (body?.draft || body?.prerelease) throw new Refusal(`the latest release (${body.tag_name}) is a draft or a prerelease.`);
	if (!parseVersion(body?.tag_name) || !String(body.tag_name).startsWith("v")) throw new Refusal(`the latest release has no vX.Y.Z tag (${body?.tag_name}).`);
	return body.tag_name;
}

/** The commit of a release tag fetched earlier, or a refusal: annotated, on main, and the version it names. */
function releaseCommit(tag, version) {
	if (run("git", ["-C", ROOT, "cat-file", "-t", `refs/tags/${tag}`]).stdout.trim() !== "tag") throw new Refusal(`${tag} is not an annotated tag.`);
	const commit = git("rev-parse", `refs/tags/${tag}^{commit}`);
	if (!isAncestorOfMain(commit)) throw new Refusal(`${tag} is not on origin's main.`);
	const tagged = JSON.parse(git("show", `${commit}:package.json`)).version;
	if (tagged !== version) throw new Refusal(`${tag} carries package.json version ${tagged}, not ${version}.`);
	return commit;
}

/** Fetch a release tag and main from origin, bounded, then check the tag. */
function fetchRelease(tag, version) {
	const fetched = run("git", ["-C", ROOT, "fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main", `+refs/tags/${tag}:refs/tags/${tag}`], {
		timeout: GIT_FETCH_TIMEOUT_MS,
	});
	if (fetched.error || fetched.status !== 0) {
		throw new Unreachable(fetched.error?.code === "ETIMEDOUT" ? `fetching ${tag} timed out` : `fetching ${tag} failed: ${(fetched.stderr || "").trim()}`);
	}
	return releaseCommit(tag, version);
}

/** The one settings entry that loads this package, or a refusal. */
function settingsFor(repo) {
	const file = path.join(AGENT_DIR, "settings.json");
	const settings = JSON.parse(fs.readFileSync(file, "utf8"));
	const base = `git:${repo}`;
	const sourceOf = (entry) => (typeof entry === "string" ? entry : entry?.source);
	const ours = (entry) => {
		const src = sourceOf(entry);
		return typeof src === "string" && (src === base || src.startsWith(`${base}@`));
	};
	const entries = (settings.packages ?? []).filter(ours);
	if (entries.length === 0) throw new Refusal(`Pi's settings (${file}) don't load ${base}.`);
	if (entries.length > 1) throw new Refusal(`Pi's settings (${file}) load ${base} ${entries.length} times; keep one entry.`);
	return { file, settings, ours, source: sourceOf(entries[0]) };
}

/** Set Pi's settings entry for this package to `source`, exactly. */
function setPackageSource(repo, source) {
	const { file, settings, ours } = settingsFor(repo);
	settings.packages = settings.packages.map((entry) => (!ours(entry) ? entry : typeof entry === "string" ? source : { ...entry, source }));
	writeAtomic(file, `${JSON.stringify(settings, null, 2)}\n`, 0o600);
}

/** The Pi version whose managed launcher is refreshed, or a refusal: the launcher must be refreshable. */
function piVersion() {
	let version;
	try {
		version = fs.readFileSync(path.join(AGENT_DIR, "install", "current-version"), "utf8").trim();
	} catch {}
	if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? "")) {
		throw new Refusal(`${path.join(AGENT_DIR, "install", "current-version")} doesn't name the installed Pi, so the launcher can't be refreshed. Repair it with: pi-sandbox update`);
	}
	return version;
}

/** Whether `pi` boots the image pi-sandbox builds, by the backend's rules; a custom one is left alone. */
function managedImage() {
	const image = env.PI_SANDBOX_IMAGE?.trim() || loadSandboxConfig(env).vm.image || DEFAULT_CUSTOM_IMAGE_TAG;
	return image === DEFAULT_CUSTOM_IMAGE_TAG;
}

/**
 * Run one step from the checkout as it now is (a test can stand in for every step).
 * The step's pid goes into the lock, so the lock stays held while a step outlives an
 * updater that was killed.
 */
function step(name, cmd, args, opts = {}) {
	const options = { cwd: ROOT, ...opts, env: { ...STEP_ENV, ...opts.env } };
	const argv = env.PI_SANDBOX_UPGRADE_STEP ? [env.PI_SANDBOX_UPGRADE_STEP, name, ...args] : [cmd, ...args];
	// A step whose pid can't be recorded doesn't start: an unrecorded step could outlive its lock.
	const r = run("/bin/sh", ["-c", 'printf %s "$$" > "$0" || exit 97; exec "$@"', path.join(LOCK_DIR, "step"), ...argv], options);
	if (r.status === 97) throw new Error(`${name} didn't start: its pid couldn't be recorded in ${LOCK_DIR}`);
	if (r.status !== 0) {
		const detail = `${r.stderr || ""}${r.stdout || ""}`.trim().split("\n").slice(-5).join("\n");
		throw new Error(`${name} failed${detail ? `:\n${detail}` : ""}`);
	}
}

const npmCi = () => step("dependencies", "npm", ["ci", "--ignore-scripts", "--include=optional", "--no-fund", "--no-audit", "--loglevel=error", "--progress=false"]);

/** The managed launcher for the installed Pi (no Pi download), then the session preflight. */
function launcherAndCheck() {
	// Launcher only: never the Pi installer. A release without --launcher-only ignores it and sees --version.
	step("launcher", "bash", [path.join(ROOT, "libexec", "self-update.sh"), "--launcher-only", "--version", piVersion()]);
	// From a directory the preflight accepts as a workspace.
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sandbox-upgrade-"));
	try {
		step("check", "node", [path.join(ROOT, "extensions", "sandbox", "preflight.mjs")], { cwd });
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
}

/**
 * Whether the managed image is in the local store; true when it can't be told. Asks the
 * store only (`image ls`, as build-image.sh does): `image inspect` of a missing tag goes
 * to Gondolin's registry, which could stall the launch. Bounded all the same.
 */
function managedImagePresent() {
	if (env.PI_SANDBOX_UPGRADE_STEP) return run(env.PI_SANDBOX_UPGRADE_STEP, ["image-present"], { env: STEP_ENV }).status === 0;
	const r = run(path.join(ROOT, "node_modules", ".bin", "gondolin"), ["image", "ls"], { timeout: 10_000 });
	if (r.error || r.status !== 0) return true;
	// Lines read "<tag>  aarch64=<build id> x86_64=<build id>": the tag, built for this machine.
	const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch] ?? process.arch;
	return r.stdout.split("\n").some((line) => {
		const [tag, ...targets] = line.trim().split(/\s+/);
		return tag === DEFAULT_CUSTOM_IMAGE_TAG && targets.some((t) => t.startsWith(`${arch}=`));
	});
}

/**
 * Rebuild the managed image when it is missing or its recipe (image/ and the `[image] packages`
 * the config adds) differs from the one it was built from; true if it did.
 */
function reconcileImage() {
	if (!managedImage()) return false;
	// One snapshot of the package list: the one hashed is the one the build stages.
	const packages = imagePackages(env);
	const hash = imageRecipeHash(ROOT, packages);
	if (hash === recordedImageHash(ROOT, env) && managedImagePresent()) return false;
	say(`The guest image recipe changed: rebuilding ${DEFAULT_CUSTOM_IMAGE_TAG} (a few minutes)...`);
	step("image", "bash", [path.join(ROOT, "libexec", "build-image.sh"), "--force"], {
		env: { PI_SANDBOX_IMAGE: DEFAULT_CUSTOM_IMAGE_TAG, PI_SANDBOX_IMAGE_PACKAGES: JSON.stringify(packages) },
	});
	recordImageHash(hash, ROOT, env);
	return true;
}

/** Move forward to the target; the journal says "forward" until it is installed. */
function forward(repo, journal) {
	writeState({ pending: { ...journal, phase: "forward" } });
	git("-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", journal.target.commit);
	setPackageSource(repo, `git:${repo}@${journal.target.tag}`);
	// Whether there were dependencies to keep is journalled before anything moves; where they are
	// is read from disk each time, so a run cut short on either side of the move resumes right.
	if (!journal.depsMoved) {
		journal.depsMoved = true;
		journal.hadModules = fs.existsSync(NODE_MODULES);
		writeState({ pending: { ...journal, phase: "forward" } });
	}
	if (fs.existsSync(KEPT_MODULES)) fs.rmSync(NODE_MODULES, { recursive: true, force: true }); // kept already: this is a partial install
	else if (journal.hadModules && fs.existsSync(NODE_MODULES)) fs.renameSync(NODE_MODULES, KEPT_MODULES);
	else fs.rmSync(NODE_MODULES, { recursive: true, force: true });
	npmCi();
	launcherAndCheck();
	reconcileImage();
	writeState({ pending: null, installed: journal.target.version });
	return 0;
}

/** Restore the previous version; the journal says "rollback" until it is back. */
function rollBack(repo, journal) {
	try {
		// Nothing is restored unless the journal says a restore is under way.
		writeState({ pending: { ...journal, phase: "rollback" } });
	} catch (error) {
		say(`ERROR: couldn't record the rollback to ${journal.previous.version} (${error.message}), so it wasn't started.`);
		say(`Repair the install with: ${path.join(ROOT, "bin", "pi-sandbox")} bootstrap`);
		return 4;
	}
	try {
		git("-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", journal.previous.commit);
		setPackageSource(repo, journal.previous.source);
		// Read from disk, so a retry after the backup went home doesn't reinstall over it.
		if (fs.existsSync(KEPT_MODULES)) {
			fs.rmSync(NODE_MODULES, { recursive: true, force: true });
			fs.renameSync(KEPT_MODULES, NODE_MODULES);
		} else if (journal.depsMoved && !journal.hadModules) {
			// There were none to keep: install the previous version's over the partial install.
			npmCi();
		}
		// Otherwise node_modules is the previous version's: never moved, or already put back.
		launcherAndCheck();
	} catch (error) {
		say(`ERROR: restoring ${journal.previous.version} failed too (${error.message}).`);
		say(`The next launch tries restoring it again; to repair it now, run: ${path.join(ROOT, "bin", "pi-sandbox")} bootstrap`);
		return 4;
	}
	writeState({ pending: null });
	return 1;
}

/** Carry an update through, or back: from the start, or from a journal left by a run cut short. */
function carryOut(repo, journal) {
	if (journal.phase === "rollback") {
		say(`Finishing restoring pi-sandbox ${journal.previous.version}...`);
		return rollBack(repo, journal);
	}
	try {
		forward(repo, journal);
	} catch (error) {
		say(`ERROR: the update to ${journal.target.version} failed, so ${journal.previous.version} stays: ${error.message}`);
		return rollBack(repo, journal);
	}
	// Installed and recorded: nothing past here can undo it. A backup that won't go is the next update's to clear.
	try {
		fs.rmSync(KEPT_MODULES, { recursive: true, force: true });
	} catch (error) {
		say(`WARN: couldn't remove the old dependencies at ${KEPT_MODULES} (${error.message}); the next update clears them.`);
	}
	say(`Updated pi-sandbox to ${journal.target.version}.`);
	return 0;
}

/**
 * A journal left by an earlier run, checked before it is acted on: written for this
 * checkout, and naming only release commits, so no stored record can move the
 * checkout anywhere a fresh update couldn't.
 */
function verifiedJournal(repo, pending) {
	const { target, previous, phase } = pending ?? {};
	const bad = (why) => new Refusal(`the interrupted update recorded in ${STATE_FILE} ${why}; run pi-sandbox bootstrap from ${ROOT} to repair the install.`);
	if (!["forward", "rollback"].includes(phase) || !target?.tag || !previous?.commit || typeof previous.source !== "string") throw bad("is incomplete");
	if (releaseCommit(target.tag, target.version) !== target.commit) throw bad(`names ${target.commit}, not the commit of ${target.tag}`);
	if (!/^[0-9a-f]{40}$/.test(previous.commit) || !isAncestorOfMain(previous.commit)) throw bad("names a previous commit that isn't on origin's main");
	const base = `git:${repo}`;
	if (previous.source !== base && !previous.source.startsWith(`${base}@`)) throw bad(`names a package source that isn't ${base}`);
	return { target, previous, phase, depsMoved: pending.depsMoved === true, hadModules: pending.hadModules !== false };
}

/** Take the one upgrade lock, waiting out the run that holds it; a lock whose run and step are gone is taken over. */
async function withLock(fn) {
	fs.mkdirSync(STATE_DIR, { recursive: true });
	const token = `${process.pid}-${crypto.randomUUID()}`;
	const ownerOf = (dir) => {
		try {
			return JSON.parse(fs.readFileSync(path.join(dir, "owner"), "utf8"));
		} catch {
			return undefined;
		}
	};
	// A zombie (exited, never reaped: an orphan where pid 1 doesn't reap) has finished, though kill(0) finds it.
	const zombie = (pid) => {
		try {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
		} catch {}
		const ps = run("ps", ["-o", "stat=", "-p", String(pid)]);
		return ps.status === 0 && ps.stdout.trim().startsWith("Z");
	};
	const alive = (pid) => {
		if (!Number.isInteger(pid) || pid <= 0) return false;
		try {
			process.kill(pid, 0);
		} catch (error) {
			return error.code !== "ESRCH";
		}
		return !zombie(pid);
	};
	const stepOf = () => {
		try {
			return Number(fs.readFileSync(path.join(LOCK_DIR, "step"), "utf8"));
		} catch {
			return undefined;
		}
	};
	/**
	 * Remove an abandoned lock without ever moving a live one. Recovery is exclusive (one
	 * recoverer at a time, by its own lock), and under it the lock is checked again: while
	 * the abandoned lock is in place nobody can take it, so if it still has the dead owner
	 * found, it is still that lock. A recovery lock older than RECOVERY_GRACE_MS belonged
	 * to a recoverer that died; recovery itself takes milliseconds. False when another run
	 * is recovering.
	 */
	const releaseAbandoned = (staleToken) => {
		try {
			fs.mkdirSync(RECOVERY_DIR);
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			try {
				if (Date.now() - fs.statSync(RECOVERY_DIR).mtimeMs > RECOVERY_GRACE_MS) {
					fs.rmSync(RECOVERY_DIR, { recursive: true, force: true });
					return true;
				}
			} catch {}
			return false;
		}
		try {
			const owner = ownerOf(LOCK_DIR);
			if (fs.existsSync(LOCK_DIR) && (owner ?? {}).token === staleToken && !alive(owner?.pid) && !alive(stepOf())) {
				fs.rmSync(LOCK_DIR, { recursive: true, force: true });
			}
		} finally {
			fs.rmSync(RECOVERY_DIR, { recursive: true, force: true });
		}
		return true;
	};
	const deadline = Date.now() + LOCK_WAIT_MS;
	let waiting = false;
	for (;;) {
		// Made whole, then renamed into place: no run ever sees a lock without its owner.
		const fresh = `${LOCK_DIR}.new-${token}`;
		fs.mkdirSync(fresh);
		fs.writeFileSync(path.join(fresh, "owner"), JSON.stringify({ pid: process.pid, token }));
		try {
			fs.renameSync(fresh, LOCK_DIR);
			break;
		} catch (error) {
			fs.rmSync(fresh, { recursive: true, force: true });
			if (!["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
		}
		if (!fs.existsSync(LOCK_DIR)) continue; // released meanwhile
		// A lock is renamed into place whole, so one without a readable owner is broken: abandoned.
		const owner = ownerOf(LOCK_DIR) ?? {};
		// Abandoned: try again at once if this run did the recovery; otherwise wait like any waiter.
		if (!alive(owner.pid) && !alive(stepOf()) && releaseAbandoned(owner.token)) continue;
		if (Date.now() > deadline) throw new Busy(`another pi-sandbox update (pid ${owner.pid}) is still running; try again in a few minutes`);
		if (!waiting) say(`Waiting for another pi-sandbox update (pid ${owner.pid}) to finish...`);
		waiting = true;
		await new Promise((r) => setTimeout(r, 500));
	}
	// Staging directories a run left when it was killed mid-acquire: gone with their process.
	for (const name of fs.readdirSync(STATE_DIR)) {
		const m = /^upgrade\.lock\.(?:new|stale)-(\d+)-/.exec(name);
		if (m && !alive(Number(m[1]))) fs.rmSync(path.join(STATE_DIR, name), { recursive: true, force: true });
	}
	try {
		return await fn();
	} finally {
		if (ownerOf(LOCK_DIR)?.token === token) fs.rmSync(LOCK_DIR, { recursive: true, force: true });
	}
}

/** Everything checked before anything moves (and before --check offers a release); changes nothing. */
function readyToMove(repo, tag) {
	if (git("status", "--porcelain", "--untracked-files=no")) throw new Refusal(`${ROOT} has local changes; not moving it to ${tag}.`);
	const previousCommit = git("rev-parse", "HEAD");
	// Recovery only ever goes back to a commit on main, so an update that couldn't be recovered doesn't start.
	if (!isAncestorOfMain(previousCommit)) throw new Refusal(`${ROOT} is at ${previousCommit.slice(0, 12)}, which isn't on origin's main; check out a release tag there and run bin/pi-sandbox bootstrap.`);
	const previousSource = settingsFor(repo).source;
	piVersion();
	managedImage();
	return { previousCommit, previousSource };
}

async function main(mode) {
	const repo = packageRepo();
	if (!repo) {
		if (mode === undefined || mode === "--check") say(`${ROOT} is not installed as a Pi git package, so it isn't upgraded.`);
		return 0;
	}

	return withLock(async () => {
		if (mode === "--clear-journal") {
			// bootstrap has just set the install up whole: an earlier update's journal and backup no longer apply.
			writeState({ pending: null });
			fs.rmSync(KEPT_MODULES, { recursive: true, force: true });
			return 0;
		}
		const state = readState();
		// An update or a rollback cut short comes first, before any throttle.
		if (state.pending) {
			if (mode !== "--check") return carryOut(repo, verifiedJournal(repo, state.pending));
			const { phase, target, previous } = state.pending;
			const what = phase === "rollback" ? `restoring ${previous?.version}` : `the update to ${target?.version}`;
			process.stdout.write(`${what} was cut short; the next launch (or pi-sandbox upgrade) carries it on\n`);
			return 0;
		}
		if (mode === "--if-due") {
			if (Date.now() - Date.parse(state.checkedAt ?? "") < CHECK_INTERVAL_MS) return 0;
			if (Date.now() - Date.parse(state.checkFailedAt ?? "") < RETRY_AFTER_FAILURE_MS) return 0;
		}
		// --check only reports: it never moves the throttle the launcher's checks go by.
		const record = (update) => mode !== "--check" && writeState(update);

		const current = installedVersion();
		let tag;
		let commit;
		try {
			tag = await latestReleaseTag(repo);
			const version = tag.slice(1);
			if (newer(parseVersion(tag), parseVersion(current))) commit = fetchRelease(tag, version);
		} catch (error) {
			if (error instanceof Unreachable) {
				say(`WARN: could not check for a newer pi-sandbox (${error.message}); carrying on with ${current}.`);
				record({ checkFailedAt: new Date().toISOString() });
				return 0;
			}
			record({ checkedAt: new Date().toISOString() });
			throw error;
		}
		record({ checkedAt: new Date().toISOString(), latest: tag });

		if (mode === "--check") {
			// Offered only if `pi-sandbox upgrade` would go ahead: the install's own checks too.
			if (commit) readyToMove(repo, tag);
			process.stdout.write(`installed ${current}, latest ${tag.slice(1)}${commit ? ": run pi-sandbox upgrade" : ""}\n`);
			return 0;
		}
		if (!commit) {
			// Up to date; the image may still lag its recipe (a session on a custom image, a failed rebuild).
			try {
				reconcileImage();
			} catch (error) {
				say(`WARN: ${error.message}; the guest image stays as it is.`);
			}
			return 0;
		}

		const { previousCommit, previousSource } = readyToMove(repo, tag);
		// A backup no journal accounts for was left by a finished update: not this one's.
		fs.rmSync(KEPT_MODULES, { recursive: true, force: true });

		say(`Updating pi-sandbox ${current} → ${tag.slice(1)}...`);
		return carryOut(repo, {
			target: { tag, version: tag.slice(1), commit },
			previous: { version: current, commit: previousCommit, source: previousSource },
		});
	});
}

const mode = process.argv[2];
if (mode && !["--check", "--if-due", "--clear-journal"].includes(mode)) {
	process.stderr.write("Usage: pi-sandbox upgrade [--check | --if-due]\n");
	process.exit(2);
}
main(mode).then(
	(code) => process.exit(code),
	(error) => {
		if (error instanceof Busy) {
			say(`ERROR: ${error.message}.`);
			process.exit(5);
		}
		const refused = error instanceof Refusal;
		say(`${refused ? "REFUSED" : "ERROR"}: ${error.message}`);
		process.exit(refused ? 3 : 1);
	},
);
