import assert from "node:assert/strict";
import test from "node:test";
import { isProtectedPath, isWriteOp } from "./protect.ts";

test("git hooks and config are protected, the rest of .git stays writable", () => {
	for (const p of ["/.git/hooks", "/.git/hooks/pre-commit", "/.git/config", "/.git"]) {
		assert.equal(isProtectedPath(p), true, p);
	}
	for (const p of ["/.git/index", "/.git/objects/ab/cdef", "/.git/refs/heads/main", "/.git/HEAD", "/.git/COMMIT_EDITMSG", "/.git/refs/heads/hooks", "/.git/refs/heads/config"]) {
		assert.equal(isProtectedPath(p), false, p);
	}
});

test("nested repositories and submodules get the same protection", () => {
	for (const p of ["/vendor/lib/.git/hooks/post-checkout", "/vendor/lib/.git/config", "/.git/modules/lib/hooks/pre-push", "/.git/modules/lib/config", "/sub/.git"]) {
		assert.equal(isProtectedPath(p), true, p);
	}
	assert.equal(isProtectedPath("/.git/modules/lib/objects/aa/bb"), false);
});

test("the bare-repo HEAD, editor, agent and shell config at the top level are protected", () => {
	for (const p of ["/HEAD", "/.vscode/tasks.json", "/.idea/workspace.xml", "/.pi/settings.json", "/.pi/extensions/x.ts", "/.mcp.json", "/.claude/settings.json", "/.agents/skills/a/SKILL.md", "/mise.toml", "/.zshrc", "/.gitconfig"]) {
		assert.equal(isProtectedPath(p), true, p);
	}
});

test("ordinary project files, and the same names deeper down, are not protected", () => {
	for (const p of ["/README.md", "/src/HEAD", "/config/sandbox.toml", "/docs/.vscode/x", "/src/mise.toml", "/.github/workflows/ci.yml", "/.envrc", "/"]) {
		assert.equal(isProtectedPath(p), false, p);
	}
});

test("extra protected paths from config cover the path and everything under it", () => {
	assert.equal(isProtectedPath("/Makefile", ["Makefile"]), true);
	assert.equal(isProtectedPath("/scripts/deploy.sh", ["scripts/"]), true);
	assert.equal(isProtectedPath("/scriptsx", ["scripts"]), false);
});

test("only operations that change something count as writes", () => {
	for (const ctx of [{ op: "open", flags: "w" }, { op: "open", flags: "a" }, { op: "open", flags: "r+" }, { op: "mkdir" }, { op: "unlink" }, { op: "rename" }, { op: "rmdir" }, { op: "chmod" }, { op: "symlink" }]) {
		assert.equal(isWriteOp(ctx), true, JSON.stringify(ctx));
	}
	for (const ctx of [{ op: "open", flags: "r" }, { op: "open" }, { op: "stat" }, { op: "lstat" }, { op: "readdir" }, { op: "readlink" }, { op: "realpath" }, { op: "access" }]) {
		assert.equal(isWriteOp(ctx), false, JSON.stringify(ctx));
	}
});
