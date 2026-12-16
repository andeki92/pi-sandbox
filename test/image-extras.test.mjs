// libexec/image-extras.mjs and the [image] packages config: what a staged build config
// adds, against a local stand-in for the Alpine mirror, and what it refuses.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSandboxConfig } from "../extensions/sandbox/config.ts";
import { imagePackages, stageBuildConfig } from "../libexec/image-extras.mjs";
import { imageRecipeHash } from "../libexec/image-hash.mjs";

const ARCH = "x86_64";
const tmpdir = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

function tar(cwd, args) {
	const r = spawnSync("tar", args, { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`tar ${args.join(" ")}: ${r.stderr}`);
}

/** An Alpine repository directory: an APKINDEX of `records`, and an .apk for each one that has `files`. */
function writeRepo(dir, records) {
	const archDir = path.join(dir, ARCH);
	fs.mkdirSync(archDir, { recursive: true });
	const blocks = [];
	for (const { files, size, ...fields } of records) {
		let apkSize;
		if (files) {
			const pkg = tmpdir("apk-");
			fs.writeFileSync(path.join(pkg, ".PKGINFO"), `pkgname = ${fields.P}\n`);
			for (const [rel, text] of Object.entries(files)) {
				fs.mkdirSync(path.dirname(path.join(pkg, rel)), { recursive: true });
				fs.writeFileSync(path.join(pkg, rel), text, { mode: 0o755 });
			}
			const apk = path.join(archDir, `${fields.P}-${fields.V}.apk`);
			tar(pkg, ["-czf", apk, ".PKGINFO", ...new Set(Object.keys(files).map((f) => f.split("/")[0]))]);
			apkSize = fs.statSync(apk).size;
		}
		// size: a wrong one to give the index, or null to give none.
		const all = { ...fields, ...(apkSize !== undefined && size !== null ? { S: String(size ?? apkSize) } : {}) };
		blocks.push(Object.entries(all).map(([k, v]) => `${k}:${v}`).join("\n"));
	}
	fs.writeFileSync(path.join(archDir, "APKINDEX"), `${blocks.join("\n\n")}\n\n`);
	tar(archDir, ["-czf", "APKINDEX.tar.gz", "APKINDEX"]);
}

/** A mirror with a v3.23 release and an edge/testing repository, served over HTTP; and a package root using it. */
async function setup(t, { edgeRecords } = {}) {
	const mirror = tmpdir("mirror-");
	writeRepo(path.join(mirror, "v3.23", "main"), [
		{ P: "musl", V: "1.2.5-r0", p: `so:libc.musl-${ARCH}.so.1=1` },
		{ P: "git", V: "2.50.0-r0", D: `so:libc.musl-${ARCH}.so.1` },
	]);
	writeRepo(path.join(mirror, "v3.23", "community"), [{ P: "shellcheck", V: "0.11.0-r0" }]);
	writeRepo(
		path.join(mirror, "edge", "testing"),
		edgeRecords ?? [
			{ P: "lefthook", V: "2.2.2-r0", D: `so:libc.musl-${ARCH}.so.1`, files: { "usr/bin/lefthook": "#!/bin/sh\necho lefthook\n" } },
			{ P: "gitleaks", V: "8.30.1-r2", D: `git so:libc.musl-${ARCH}.so.1`, files: { "usr/bin/gitleaks": "#!/bin/sh\necho gitleaks\n" } },
		],
	);
	const server = http.createServer((req, res) => {
		const file = path.join(mirror, decodeURIComponent(new URL(req.url, "http://x").pathname));
		if (!file.startsWith(mirror) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200).end(fs.readFileSync(file));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());

	const root = tmpdir("pkgroot-");
	fs.mkdirSync(path.join(root, "image", "files"), { recursive: true });
	fs.writeFileSync(path.join(root, "image", "files", "gitconfig"), "[user]\n");
	fs.writeFileSync(path.join(root, "image", "init.sh"), "# init\n");
	const base = {
		arch: ARCH,
		distro: "alpine",
		alpine: { version: "3.23.7", mirror: `http://127.0.0.1:${server.address().port}`, rootfsPackages: ["bash", "git"] },
		init: { rootfsInitExtra: "./init.sh" },
		postBuild: { copy: [{ src: "./files/gitconfig", dest: "/etc/gitconfig" }] },
	};
	fs.writeFileSync(path.join(root, "image", "build-config.json"), JSON.stringify(base));
	return { root, outDir: path.join(tmpdir("stage-"), "out") };
}

test("[image] packages: combined across files, without duplicates; malformed entries and unknown keys are refused", () => {
	const dir = tmpdir("image-config-");
	const base = path.join(dir, "sandbox.toml");
	const local = path.join(dir, "sandbox.local.toml");
	fs.writeFileSync(base, '[image]\npackages = ["shellcheck", "lefthook@edge/testing"]\n');
	fs.writeFileSync(local, '[image]\npackages = ["yamllint", "shellcheck"]\n');
	assert.deepEqual(loadSandboxConfig({}, base, local).image.packages, ["shellcheck", "lefthook@edge/testing", "yamllint"]);
	assert.deepEqual(loadSandboxConfig({}, path.join(dir, "missing.toml")).image.packages, []);

	for (const bad of ["Shellcheck", "lefthook@edge", "lefthook@v3.22/main", "foo bar", "../x", "x@edge/testing/../y", ""]) {
		fs.writeFileSync(base, `[image]\npackages = [${JSON.stringify(bad)}]\n`);
		assert.throws(() => loadSandboxConfig({}, base, local), /image\.packages entry/, bad);
	}
	fs.writeFileSync(base, '[image]\nrepositories = ["https://example.invalid"]\n');
	assert.throws(() => loadSandboxConfig({}, base, local), /Unknown key image\.repositories/);
	fs.writeFileSync(base, '[image]\npackages = "shellcheck"\n');
	assert.throws(() => loadSandboxConfig({}, base, local), /image\.packages/);
});

test("no packages: the build uses image/build-config.json itself", async (t) => {
	const { root, outDir } = await setup(t);
	assert.equal(await stageBuildConfig({ root, outDir, arch: ARCH, packages: [] }), path.join(root, "image", "build-config.json"));
	assert.equal(fs.existsSync(outDir), false);
});

test("release packages go to rootfsPackages; edge packages are unpacked and copied in, their dependencies from the release", async (t) => {
	const { root, outDir } = await setup(t);
	const file = await stageBuildConfig({ root, outDir, arch: ARCH, packages: ["gitleaks@edge/testing", "lefthook@edge/testing", "shellcheck"] });
	assert.equal(path.dirname(file), outDir);
	const config = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.deepEqual(config.alpine.rootfsPackages, ["bash", "git", "shellcheck", `so:libc.musl-${ARCH}.so.1`]);
	// Paths stay pointed at the package's image/, wherever the staged config lives.
	assert.equal(config.init.rootfsInitExtra, path.join(root, "image", "init.sh"));
	assert.equal(config.postBuild.copy[0].src, path.join(root, "image", "files", "gitconfig"));
	const edge = config.postBuild.copy.at(-1);
	assert.equal(edge.dest, "/");
	assert.equal(fs.readFileSync(path.join(edge.src, "usr", "bin", "lefthook"), "utf8"), "#!/bin/sh\necho lefthook\n");
	assert.ok(fs.statSync(path.join(edge.src, "usr", "bin", "gitleaks")).mode & 0o100);
	// The package's control files stay out of the image.
	assert.deepEqual(fs.readdirSync(edge.src), ["usr"]);
	// Downloads are cleared away; only the config and the files to copy are left.
	assert.deepEqual(fs.readdirSync(outDir).sort(), ["build-config.json", "edge-rootfs"]);
});

test("a package missing from the release, or from edge, fails the build", async (t) => {
	const { root, outDir } = await setup(t);
	await assert.rejects(stageBuildConfig({ root, outDir, arch: ARCH, packages: ["shelcheck"] }), /not in Alpine v3\.23 \(main, community\) for x86_64: shelcheck/);
	await assert.rejects(stageBuildConfig({ root, outDir, arch: ARCH, packages: ["nope@edge/testing"] }), /nope is not in Alpine edge\/testing/);
	// An edge package named without @edge is looked for in the release, and isn't there.
	await assert.rejects(stageBuildConfig({ root, outDir, arch: ARCH, packages: ["lefthook"] }), /needs @edge\/<repo>/);
});

test("an edge package whose dependencies the release doesn't provide is refused", async (t) => {
	const { root, outDir } = await setup(t, {
		edgeRecords: [{ P: "newtool", V: "1.0-r0", D: `so:libc.musl-${ARCH}.so.1 so:libfoo.so.9`, files: { "usr/bin/newtool": "x" } }],
	});
	await assert.rejects(stageBuildConfig({ root, outDir, arch: ARCH, packages: ["newtool@edge/testing"] }), /depends on so:libfoo\.so\.9/);
});

test("an edge download that doesn't match its index's size is refused", async (t) => {
	const { root, outDir } = await setup(t, {
		edgeRecords: [{ P: "lefthook", V: "2.2.2-r0", size: 1, files: { "usr/bin/lefthook": "x" } }],
	});
	await assert.rejects(stageBuildConfig({ root, outDir, arch: ARCH, packages: ["lefthook@edge/testing"] }), /its index says 1/);
});

test("the recipe hash: unchanged without packages, changed by them, whatever their order", () => {
	const root = tmpdir("recipe-");
	fs.mkdirSync(path.join(root, "image"));
	fs.writeFileSync(path.join(root, "image", "build-config.json"), "{}");
	const plain = imageRecipeHash(root);
	assert.equal(imageRecipeHash(root, []), plain);
	const withPackages = imageRecipeHash(root, ["shellcheck", "lefthook@edge/testing"]);
	assert.notEqual(withPackages, plain);
	assert.equal(imageRecipeHash(root, ["lefthook@edge/testing", "shellcheck", "shellcheck"]), withPackages);
	assert.notEqual(imageRecipeHash(root, ["shellcheck"]), withPackages);
});

test("an edge package is refused for a versioned dependency, an unusable version, or no size in its index", async (t) => {
	const cases = [
		{ record: { P: "tool", V: "1.0-r0", D: "musl=1.2.6-r7", files: { "usr/bin/tool": "x" } }, error: /needs musl=1\.2\.6-r7; versioned dependencies/ },
		{ record: { P: "tool", V: "1.0-r0", D: "git>=3", files: { "usr/bin/tool": "x" } }, error: /needs git>=3/ },
		// A version that would put the download outside the work directory never names a file.
		{ record: { P: "tool", V: "../../../escaped-r0" }, error: /unusable version "\.\.\/\.\.\/\.\.\/escaped-r0"/ },
		{ record: { P: "tool", V: "1.0/x-r0" }, error: /unusable version/ },
		{ record: { P: "tool", V: "1.0-r0", size: null, files: { "usr/bin/tool": "x" } }, error: /no usable size/ },
	];
	for (const c of cases) {
		const { root, outDir } = await setup(t, { edgeRecords: [c.record] });
		await assert.rejects(stageBuildConfig({ root, outDir, arch: ARCH, packages: ["tool@edge/testing"] }), c.error);
		assert.equal(fs.existsSync(path.join(path.dirname(outDir), "escaped-r0.apk")), false);
	}
	// Versions as Alpine writes them are fine.
	const { root, outDir } = await setup(t, {
		edgeRecords: [{ P: "tool", V: "2.2.2_git20240101-r10", files: { "usr/bin/tool": "x" } }],
	});
	await stageBuildConfig({ root, outDir, arch: ARCH, packages: ["tool@edge/testing"] });
});

test("PI_SANDBOX_IMAGE_PACKAGES, the snapshot a build hashes and stages, wins over the config, and is checked", () => {
	const dir = tmpdir("image-snapshot-");
	fs.writeFileSync(path.join(dir, "sandbox.toml"), '[image]\npackages = ["yamllint"]\n');
	const env = { PI_SANDBOX_CONFIG_DIR: dir };
	assert.deepEqual(imagePackages(env), ["yamllint"]);
	assert.deepEqual(imagePackages({ ...env, PI_SANDBOX_IMAGE_PACKAGES: '["shellcheck","lefthook@edge/testing","shellcheck"]' }), ["lefthook@edge/testing", "shellcheck"]);
	assert.deepEqual(imagePackages({ ...env, PI_SANDBOX_IMAGE_PACKAGES: "[]" }), []);
	for (const bad of ["nope", '"shellcheck"', '["../x"]', "[1]"]) {
		assert.throws(() => imagePackages({ ...env, PI_SANDBOX_IMAGE_PACKAGES: bad }), /PI_SANDBOX_IMAGE_PACKAGES/, bad);
	}
});
