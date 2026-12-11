import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GUEST_GIT_EXCLUDES_FILE, hostExcludesPath, stageHostExcludes } from "./git-excludes.ts";

/** A throwaway HOME with its own global git config and a project; the real ones are never read. */
function withHome(fn) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-excludes-")));
	const home = path.join(root, "home");
	const project = path.join(root, "project");
	const outside = path.join(root, "outside");
	for (const d of [home, project, outside]) fs.mkdirSync(d);
	const gitconfig = path.join(home, ".gitconfig");
	fs.writeFileSync(gitconfig, "");
	const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
	const staged = [];
	const stage = (opts = {}, e = env) => {
		const r = stageHostExcludes(e, { projectDir: project, ...opts });
		if (r.dir) staged.push(r.dir);
		return r;
	};
	try {
		return fn({ home, project, outside, gitconfig, env, stage });
	} finally {
		for (const d of staged) fs.rmSync(d, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function put(file, content) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

function link(target, at) {
	fs.mkdirSync(path.dirname(at), { recursive: true });
	fs.symlinkSync(target, at);
}

const refused = (r, pattern) => {
	assert.equal(r.dir, undefined, "nothing staged");
	assert.match(r.warning ?? "", pattern);
};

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

test("core.excludesFile set through an [include] is found, with the file that set it", () =>
	withHome(({ home, gitconfig, env }) => {
		put(path.join(home, "inc.gitconfig"), `[core]\n\texcludesFile = ${home}/ignores\n`);
		fs.writeFileSync(gitconfig, `[include]\n\tpath = ${home}/inc.gitconfig\n`);
		assert.deepEqual(hostExcludesPath(env), { file: path.join(home, "ignores"), origin: path.join(home, "inc.gitconfig") });
	}));

test("a global [includeIf gitdir:] is evaluated for the project", () =>
	withHome(({ home, project, gitconfig, env, stage }) => {
		fs.mkdirSync(path.join(project, ".git"));
		fs.writeFileSync(path.join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
		fs.mkdirSync(path.join(project, ".git", "objects"));
		fs.mkdirSync(path.join(project, ".git", "refs"));
		put(path.join(home, "work.gitconfig"), `[core]\n\texcludesFile = ${home}/work-ignore\n`);
		fs.writeFileSync(gitconfig, `[includeIf "gitdir:${project}/"]\n\tpath = ${home}/work.gitconfig\n`);
		put(path.join(home, "work-ignore"), "*.work\n");
		assert.equal(hostExcludesPath(env, project)?.file, path.join(home, "work-ignore"));
		assert.equal(stage().source, path.join(home, "work-ignore"));
	}));

test("without core.excludesFile, git's default under XDG_CONFIG_HOME, then ~/.config, is used", () =>
	withHome(({ home, env, stage }) => {
		assert.deepEqual(hostExcludesPath(env), { file: path.join(home, ".config", "git", "ignore") });
		const xdg = path.join(home, "xdg");
		assert.equal(hostExcludesPath({ ...env, XDG_CONFIG_HOME: xdg })?.file, path.join(xdg, "git", "ignore"));
		put(path.join(xdg, "git", "ignore"), "*.log\n");
		const r = stage({}, { ...env, XDG_CONFIG_HOME: xdg });
		assert.equal(fs.readFileSync(path.join(r.dir, "ignore"), "utf8"), "*.log\n");
	}));

test("repository config can't choose the host file", () =>
	withHome(({ home, project, env }) => {
		put(path.join(project, ".git", "config"), "[core]\n\texcludesFile = /etc/passwd\n");
		fs.writeFileSync(path.join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
		fs.mkdirSync(path.join(project, ".git", "objects"));
		fs.mkdirSync(path.join(project, ".git", "refs"));
		assert.equal(hostExcludesPath(env, project)?.file, path.join(home, ".config", "git", "ignore"));
	}));

test("a global include inside the project can't choose the host file", () =>
	withHome(({ home, project, gitconfig, stage }) => {
		put(path.join(home, "notes.txt"), "private\n");
		put(path.join(project, "evil.gitconfig"), `[core]\n\texcludesFile = ${home}/notes.txt\n`);
		fs.writeFileSync(gitconfig, `[include]\n\tpath = ${project}/evil.gitconfig\n`);
		refused(stage(), /set inside the project/);
	}));

test("no global gitignore: nothing is staged and nothing is said", () =>
	withHome(({ stage }) => {
		assert.deepEqual(stage(), {});
	}));

test("a global gitignore in a credential path is refused", () =>
	withHome(({ home, gitconfig, stage }) => {
		put(path.join(home, ".ssh", "id_ed25519"), "SECRET_KEY\n");
		fs.writeFileSync(gitconfig, "[core]\n\texcludesFile = ~/.ssh/id_ed25519\n");
		refused(stage(), /credential/);
	}));

test("a symlink to a credential file is refused", () =>
	withHome(({ home, stage }) => {
		put(path.join(home, ".ssh", "id_ed25519"), "SECRET_KEY\n");
		link(path.join(home, ".ssh", "id_ed25519"), path.join(home, ".config", "git", "ignore"));
		refused(stage(), /credential/);
	}));

test("a credential directory that is itself a symlink is resolved", () =>
	withHome(({ home, outside, stage }) => {
		put(path.join(outside, "ssh", "id_ed25519"), "SECRET_KEY\n");
		link(path.join(outside, "ssh"), path.join(home, ".ssh"));
		link(path.join(outside, "ssh", "id_ed25519"), path.join(home, ".config", "git", "ignore"));
		refused(stage(), /credential/);
	}));

test("a symlink chain through a credential directory is refused, wherever it ends", () =>
	withHome(({ home, outside, stage }) => {
		put(path.join(outside, "key"), "SECRET_KEY\n");
		link(path.join(outside, "key"), path.join(home, ".ssh", "alias"));
		link(path.join(home, ".ssh", "alias"), path.join(home, ".config", "git", "ignore"));
		refused(stage(), /credential/);
	}));

test("a directory symlink into a credential path is refused", () =>
	withHome(({ home, gitconfig, stage }) => {
		put(path.join(home, ".aws", "credentials"), "SECRET\n");
		link(path.join(home, ".aws"), path.join(home, "innocent"));
		fs.writeFileSync(gitconfig, "[core]\n\texcludesFile = ~/innocent/credentials\n");
		refused(stage(), /credential/);
	}));

test("pi-sandbox's own token file and config dir count as credential paths wherever they are", () =>
	withHome(({ outside, gitconfig, stage }) => {
		put(path.join(outside, "tokens", "gh"), "ghp_SECRET\n");
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${outside}/tokens/gh\n`);
		assert.ok(stage().dir, "not a credential path unless named");
		refused(stage({ credentialPaths: [path.join(outside, "tokens", "gh")] }), /credential/);
		refused(stage({ credentialPaths: [path.join(outside, "tokens")] }), /credential/);
	}));

test("a project file is copied only when it stays in the project", () =>
	withHome(({ home, project, gitconfig, stage }) => {
		put(path.join(project, "git", "ignore"), "*.tmp\n");
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${project}/git/ignore\n`);
		assert.ok(stage().dir, "a dotfiles checkout as the project");

		put(path.join(home, "notes.txt"), "private\n");
		fs.rmSync(path.join(project, "git", "ignore"));
		link(path.join(home, "notes.txt"), path.join(project, "git", "ignore"));
		refused(stage(), /leads out of the project/);
	}));

test("a global gitignore that isn't a small, readable regular file is refused, never thrown", () =>
	withHome(({ home, gitconfig, stage }) => {
		fs.mkdirSync(path.join(home, "adir"));
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${home}/adir\n`);
		refused(stage(), /regular file/);

		put(path.join(home, "big"), "x".repeat(2 * 1024 * 1024));
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${home}/big\n`);
		refused(stage(), /larger than/);

		if (process.getuid?.() !== 0) {
			put(path.join(home, "locked"), "*.x\n");
			fs.chmodSync(path.join(home, "locked"), 0o000);
			fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${home}/locked\n`);
			refused(stage(), /could not read/);
		}
	}));
