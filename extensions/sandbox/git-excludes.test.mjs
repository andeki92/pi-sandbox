import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GUEST_BIN_DIR } from "./bridge.ts";
import { isInsideHostPath } from "./mounts.ts";
import { GUEST_GIT_EXCLUDES_FILE, guestGitConfigArgv, hostCredentialPaths, hostExcludesPath, stageHostExcludes } from "./git-excludes.ts";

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
		assert.deepEqual(hostExcludesPath(env), {
			file: path.join(home, "ignores"),
			origin: path.join(home, "inc.gitconfig"),
			configFiles: [gitconfig, path.join(home, "inc.gitconfig")],
		});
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

test("git's own XDG credential store is refused, directly or through a symlink, but git/ignore beside it is not", () =>
	withHome(({ home, outside, gitconfig, env, stage }) => {
		for (const xdg of [undefined, path.join(outside, "xdg")]) {
			const e = xdg ? { ...env, XDG_CONFIG_HOME: xdg } : env;
			const gitDir = path.join(xdg ?? path.join(home, ".config"), "git");
			put(path.join(gitDir, "credentials"), "https://user:SECRET@github.com\n");
			fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${gitDir}/credentials\n`);
			refused(stage({}, e), /credential/);
			fs.writeFileSync(gitconfig, "");
			link(path.join(gitDir, "credentials"), path.join(home, "creds-alias"));
			fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${home}/creds-alias\n`);
			refused(stage({}, e), /credential/);
			fs.rmSync(path.join(home, "creds-alias"));
			fs.writeFileSync(gitconfig, "");
			put(path.join(gitDir, "ignore"), "*.x\n");
			assert.ok(stage({}, e).dir, `${gitDir}/ignore stays eligible`);
			fs.rmSync(gitDir, { recursive: true, force: true });
		}
	}));

test("a relative core.excludesFile is resolved in the project, as git does", () =>
	withHome(({ project, gitconfig, env, stage }) => {
		put(path.join(project, "tools", "ignore"), "*.probe\n");
		fs.writeFileSync(gitconfig, "[core]\n\texcludesFile = tools/ignore\n");
		assert.equal(hostExcludesPath(env, project)?.file, path.join(project, "tools", "ignore"));
		assert.equal(hostExcludesPath(env), undefined, "no project, nothing to resolve against");
		assert.equal(fs.readFileSync(path.join(stage().dir, "ignore"), "utf8"), "*.probe\n");
	}));

test("a directory swapped for a symlink between the checks and the open is caught", () =>
	withHome(({ home, project, gitconfig, stage }) => {
		put(path.join(home, ".aws", "credentials"), "AWS_SECRET\n");
		put(path.join(project, "rules", "credentials"), "*.ok\n");
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${project}/rules/credentials\n`);
		const openSync = fs.openSync;
		let swapped = false;
		fs.openSync = (p, ...rest) => {
			if (!swapped && String(p).endsWith(path.join("rules", "credentials"))) {
				swapped = true;
				fs.renameSync(path.join(project, "rules"), path.join(project, "rules-away"));
				fs.symlinkSync(path.join(home, ".aws"), path.join(project, "rules"));
			}
			return openSync(p, ...rest);
		};
		try {
			const r = stage();
			assert.ok(swapped, "the swap ran");
			refused(r, /credential|changed/);
		} finally {
			fs.openSync = openSync;
		}
	}));

test("the guest's git is set by absolute path, never through a host-command shim", () => {
	const argv = guestGitConfigArgv();
	assert.equal(argv[0], "/usr/bin/git");
	assert.ok(!argv[0].startsWith(`${GUEST_BIN_DIR}/`));
	assert.deepEqual(argv.slice(1), ["config", "--global", "core.excludesFile", GUEST_GIT_EXCLUDES_FILE]);
});

test("a global config named by a relative GIT_CONFIG_GLOBAL inside the project can't choose the host file", () =>
	withHome(({ home, project, env, stage }) => {
		put(path.join(home, "notes.txt"), "private\n");
		put(path.join(project, "rules.gitconfig"), `[core]\n\texcludesFile = ${home}/notes.txt\n`);
		refused(stage({}, { ...env, GIT_CONFIG_GLOBAL: "rules.gitconfig" }), /set inside the project/);
		refused(stage({}, { ...env, GIT_CONFIG_GLOBAL: path.join(project, "rules.gitconfig") }), /set inside the project/);
	}));

test("staging never throws, even when cleaning up a failed copy fails", () =>
	withHome(({ home, gitconfig, stage }) => {
		put(path.join(home, "ignores"), "*.x\n");
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${home}/ignores\n`);
		const { writeFileSync, rmSync } = fs;
		fs.writeFileSync = (p, ...rest) => {
			if (String(p).includes("pi-sandbox-git-")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			return writeFileSync(p, ...rest);
		};
		fs.rmSync = (p, ...rest) => {
			if (String(p).includes("pi-sandbox-git-")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
			return rmSync(p, ...rest);
		};
		let r;
		try {
			r = stage();
		} finally {
			fs.writeFileSync = writeFileSync;
			fs.rmSync = rmSync;
		}
		refused(r, /could not copy/);
	}));

test("a config file inside the project anywhere in the include chain can't choose the host file", () =>
	withHome(({ home, project, gitconfig, stage }) => {
		put(path.join(home, "notes.txt"), "private\n");
		put(path.join(home, "other.gitconfig"), `[core]\n\texcludesFile = ${home}/notes.txt\n`);
		put(path.join(project, "mid.gitconfig"), `[include]\n\tpath = ${home}/other.gitconfig\n`);
		fs.writeFileSync(gitconfig, `[include]\n\tpath = ${project}/mid.gitconfig\n`);
		refused(stage(), /inside the project/);
	}));

test("a project file whose name starts with two dots is still inside the project", () =>
	withHome(({ home, project, gitconfig, stage }) => {
		assert.equal(isInsideHostPath("/a/project", "/a/project/..rules"), true);
		assert.equal(isInsideHostPath("/a/project", "/a/project/../x"), false);
		assert.equal(isInsideHostPath("/a/project", "/a/x"), false);
		put(path.join(home, "notes.txt"), "private\n");
		put(path.join(project, "..rules.gitconfig"), `[core]\n\texcludesFile = ${home}/notes.txt\n`);
		fs.writeFileSync(gitconfig, `[include]\n\tpath = ${project}/..rules.gitconfig\n`);
		refused(stage(), /inside the project/);
	}));

test("a hard-linked global gitignore is refused: its other names can't be checked", () =>
	withHome(({ home, outside, gitconfig, stage }) => {
		put(path.join(outside, "tokens", "gh"), "ghp_SECRET\n");
		fs.linkSync(path.join(outside, "tokens", "gh"), path.join(home, "ignores"));
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${home}/ignores\n`);
		refused(stage({ credentialPaths: [path.join(outside, "tokens", "gh")] }), /hard link/);
	}));

test("a huge value in a project include can't hide the include chain", () =>
	withHome(({ home, project, gitconfig, stage }) => {
		put(path.join(home, "notes.txt"), "private\n");
		put(path.join(home, "other.gitconfig"), `[core]\n\texcludesFile = ${home}/notes.txt\n`);
		put(path.join(project, "mid.gitconfig"), `[x]\n\tpad = ${"a".repeat(1_100_000)}\n[include]\n\tpath = ${home}/other.gitconfig\n`);
		fs.writeFileSync(gitconfig, `[include]\n\tpath = ${project}/mid.gitconfig\n`);
		refused(stage(), /inside the project|could not list/);
	}));

test("pi-sandbox's credential paths include the token file auth reads, by default too", () =>
	withHome(({ home, outside, env }) => {
		const cfgDir = path.join(outside, "pi-cfg");
		assert.deepEqual(hostCredentialPaths({ ...env, PI_SANDBOX_CONFIG_DIR: cfgDir }, {}), [cfgDir, path.join(cfgDir, "gh-token")]);
		assert.deepEqual(hostCredentialPaths({ ...env, PI_SANDBOX_CONFIG_DIR: cfgDir, GH_CONFIG_DIR: "/gh" }, { tokenFile: "~/tok" }), [
			cfgDir,
			path.join(home, "tok"),
			"/gh",
		]);
	}));

test("a default token file that is a symlink protects its target", () =>
	withHome(({ outside, gitconfig, env, stage }) => {
		const cfgDir = path.join(outside, "pi-cfg");
		put(path.join(outside, "vault", "gh"), "ghp_SECRET\n");
		link(path.join(outside, "vault", "gh"), path.join(cfgDir, "gh-token"));
		fs.writeFileSync(gitconfig, `[core]\n\texcludesFile = ${outside}/vault/gh\n`);
		const e = { ...env, PI_SANDBOX_CONFIG_DIR: cfgDir };
		refused(stage({ credentialPaths: hostCredentialPaths(e, {}) }, e), /credential/);
	}));
