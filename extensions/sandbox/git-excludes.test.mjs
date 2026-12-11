import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GUEST_GIT_EXCLUDES_FILE, hostExcludesPath, stageHostExcludes } from "./git-excludes.ts";

/** A throwaway HOME with its own global git config; the real one is never read. */
function withHome(fn) {
	const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-excludes-home-")));
	const gitconfig = path.join(home, "gitconfig");
	fs.writeFileSync(gitconfig, "");
	const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
	const staged = [];
	const stage = (e = env) => {
		const r = stageHostExcludes(e);
		if (r.dir) staged.push(r.dir);
		return r;
	};
	try {
		return fn({ home, gitconfig, env, stage });
	} finally {
		for (const d of staged) fs.rmSync(d, { recursive: true, force: true });
		fs.rmSync(home, { recursive: true, force: true });
	}
}

function put(file, content) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

test("the guest reads the excludes from a fixed path under /tmp", () => {
	assert.equal(GUEST_GIT_EXCLUDES_FILE, "/tmp/pi-sandbox-git/ignore");
});

test("core.excludesFile from the global config is copied, with ~ expanded", () =>
	withHome(({ home, gitconfig, stage }) => {
		put(path.join(home, "dotfiles", "gitignore"), ".DS_Store\n__pycache__/\n");
		fs.writeFileSync(gitconfig, "[core]\n\texcludesFile = ~/dotfiles/gitignore\n");
		const r = stage();
		assert.equal(r.source, path.join(home, "dotfiles", "gitignore"));
		assert.equal(r.warning, undefined);
		assert.equal(fs.readFileSync(path.join(r.dir, "ignore"), "utf8"), ".DS_Store\n__pycache__/\n");
		assert.ok(!fs.realpathSync(r.dir).startsWith(home), "staged outside the host's home");
	}));

test("core.excludesFile set through an [include] is found", () =>
	withHome(({ home, gitconfig, env }) => {
		put(path.join(home, "inc.gitconfig"), `[core]\n\texcludesFile = ${home}/ignores\n`);
		fs.writeFileSync(gitconfig, `[include]\n\tpath = ${home}/inc.gitconfig\n`);
		assert.equal(hostExcludesPath(env), path.join(home, "ignores"));
	}));

test("without core.excludesFile, git's default under XDG_CONFIG_HOME, then ~/.config, is used", () =>
	withHome(({ home, env, stage }) => {
		assert.equal(hostExcludesPath(env), path.join(home, ".config", "git", "ignore"));
		const xdg = path.join(home, "xdg");
		assert.equal(hostExcludesPath({ ...env, XDG_CONFIG_HOME: xdg }), path.join(xdg, "git", "ignore"));
		put(path.join(xdg, "git", "ignore"), "*.log\n");
		const r = stage({ ...env, XDG_CONFIG_HOME: xdg });
		assert.equal(fs.readFileSync(path.join(r.dir, "ignore"), "utf8"), "*.log\n");
	}));

test("repository config can't choose the host file", () =>
	withHome(({ home, env }) => {
		const repo = path.join(home, "repo");
		fs.mkdirSync(repo);
		const was = process.cwd();
		process.chdir(repo);
		try {
			const git = (args) => execFileSync("git", args, { env, stdio: "ignore" });
			git(["init", "-q"]);
			git(["config", "core.excludesFile", "/etc/passwd"]);
			assert.equal(hostExcludesPath(env), path.join(home, ".config", "git", "ignore"));
		} finally {
			process.chdir(was);
		}
	}));

test("no global gitignore: nothing is staged and nothing is said", () =>
	withHome(({ stage }) => {
		assert.deepEqual(stage(), {});
	}));

test("a global gitignore in or through a credential path is refused", () =>
	withHome(({ home, gitconfig, stage }) => {
		put(path.join(home, ".ssh", "id_ed25519"), "SECRET_KEY\n");
		fs.writeFileSync(gitconfig, "[core]\n\texcludesFile = ~/.ssh/id_ed25519\n");
		let r = stage();
		assert.equal(r.dir, undefined);
		assert.match(r.warning, /credential/);

		fs.writeFileSync(gitconfig, "");
		fs.mkdirSync(path.join(home, ".config", "git"), { recursive: true });
		fs.symlinkSync(path.join(home, ".ssh", "id_ed25519"), path.join(home, ".config", "git", "ignore"));
		r = stage();
		assert.equal(r.dir, undefined);
		assert.match(r.warning, /credential/);
	}));

test("a global gitignore that isn't a small regular file is refused", () =>
	withHome(({ home, gitconfig, stage }) => {
		fs.mkdirSync(path.join(home, "adir"));
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${home}/adir\n`);
		let r = stage();
		assert.equal(r.dir, undefined);
		assert.match(r.warning, /regular file/);

		put(path.join(home, "big"), "x".repeat(2 * 1024 * 1024));
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${home}/big\n`);
		r = stage();
		assert.equal(r.dir, undefined);
		assert.match(r.warning, /larger than/);
	}));
