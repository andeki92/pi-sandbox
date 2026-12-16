#!/usr/bin/env node
// Extra Alpine packages for the managed guest image, from `[image] packages` in the
// sandbox config. build-image.sh stages a build config with them; image-hash.mjs
// folds the list into the recipe hash, so changing it rebuilds the image.
//
//   image-extras.mjs packages
//       print the package list to build with, as JSON: the snapshot build-image.sh
//       stages and records the recipe hash for, so both describe one list
//   image-extras.mjs stage <out dir> <arch>
//       print the path of the build config to build from: image/build-config.json
//       itself when there are no extras, else a copy in <out dir> with them added
//
// Both read PI_SANDBOX_IMAGE_PACKAGES (a JSON array) when it is set, and the sandbox
// config otherwise: build-image.sh and the updater set it to the list they hash, so a
// config edited mid-build can't leave a recorded hash for packages that weren't built.
//
// A plain name comes from the image's own Alpine release (main, community): it is
// added to rootfsPackages, and Gondolin installs it with its dependencies. A name
// with "@edge/main", "@edge/community" or "@edge/testing" is for a package only
// Alpine's edge has (lefthook, gitleaks): its .apk is downloaded from that repository,
// unpacked into <out dir>, and copied into the rootfs, while its dependencies come
// from the release. That suits self-contained binaries such as Go tools; a package
// built against libraries newer than the release's is refused when its dependencies
// don't resolve there. An edge package with a versioned dependency ("musl=1.2.6-r7")
// is refused: Gondolin resolves dependencies by name only, so the constraint couldn't
// be held.
//
// Every name, and every dependency of an edge package, must resolve in the release's
// package index: a typo fails the build instead of leaving the package out. Downloads
// are over HTTPS from the image's Alpine mirror, as Gondolin's own; an edge .apk must
// have the size its index gives, and the index must give one. A version the index
// gives is used in a file name only once it is a plain version string.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGE_PACKAGE_PATTERN, loadSandboxConfig } from "../extensions/sandbox/config.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_MIRROR = "https://dl-cdn.alpinelinux.org/alpine";
const FETCH_TIMEOUT_MS = 120_000;

const normalise = (packages) => [...new Set(packages)].sort();

/** `[image] packages` from the sandbox config, sorted and without duplicates. */
export function configuredPackages(env = process.env) {
	return normalise(loadSandboxConfig(env).image.packages);
}

/** The package list to build with: PI_SANDBOX_IMAGE_PACKAGES (a snapshot) when set, else the config's. */
export function imagePackages(env = process.env) {
	const raw = env.PI_SANDBOX_IMAGE_PACKAGES;
	if (raw === undefined) return configuredPackages(env);
	let list;
	try {
		list = JSON.parse(raw);
	} catch {
		throw new Error("PI_SANDBOX_IMAGE_PACKAGES is not JSON.");
	}
	if (!Array.isArray(list) || list.some((p) => typeof p !== "string" || !IMAGE_PACKAGE_PATTERN.test(p))) {
		throw new Error("PI_SANDBOX_IMAGE_PACKAGES must be a JSON array of [image] packages entries.");
	}
	return normalise(list);
}

/** An Alpine package version as the index gives it, safe as part of a file name. */
const VERSION_PATTERN = /^[0-9][0-9A-Za-z_.+~]*-r[0-9]+$/;

/** Parse an APKINDEX into records keyed by field letter (P name, V version, D deps, p provides, S size). */
export function parseApkIndex(text) {
	const records = [];
	for (const block of text.split(/\n\s*\n/)) {
		const record = {};
		for (const line of block.split("\n")) {
			const colon = line.indexOf(":");
			if (colon > 0) record[line.slice(0, colon)] = line.slice(colon + 1);
		}
		if (record.P) records.push(record);
	}
	return records;
}

/** A dependency or provides token without its version constraint ("so:libc.musl-x86_64.so.1", "git"). */
const depName = (token) => token.replace(/^!/, "").split(/[<>=~]/)[0];

/** The names an index satisfies: package names and everything they provide. */
function providedNames(records) {
	const names = new Set();
	for (const r of records) {
		names.add(r.P);
		for (const token of (r.p ?? "").split(" ").filter(Boolean)) names.add(depName(token));
	}
	return names;
}

async function download(url, dest) {
	const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	if (!res.ok) throw new Error(`${url} answered ${res.status}`);
	fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

function tar(args) {
	const r = spawnSync("tar", args, { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 });
	if (r.error || r.status !== 0) throw new Error(`tar ${args.join(" ")}: ${r.error?.message ?? r.stderr.toString().trim()}`);
	return r.stdout;
}

/** One repository's APKINDEX, parsed. */
async function fetchIndex(repoUrl, arch, workDir) {
	const file = path.join(workDir, `APKINDEX-${repoUrl.replace(/[^A-Za-z0-9]+/g, "_")}.tar.gz`);
	await download(`${repoUrl}/${arch}/APKINDEX.tar.gz`, file);
	return parseApkIndex(tar(["-xzOf", file, "APKINDEX"]).toString("utf8"));
}

/** Absolute, so the staged config can live anywhere: Gondolin resolves paths against the config's directory. */
function absolutise(config, baseDir) {
	const out = structuredClone(config);
	if (typeof out.init?.rootfsInitExtra === "string") out.init.rootfsInitExtra = path.resolve(baseDir, out.init.rootfsInitExtra);
	for (const entry of out.postBuild?.copy ?? []) entry.src = path.resolve(baseDir, entry.src);
	return out;
}

/**
 * Stage a build config with `packages` added; returns its path, or the base config's
 * when there is nothing to add. `arch` is Gondolin's ("x86_64" or "aarch64").
 */
export async function stageBuildConfig({ root = PACKAGE_ROOT, outDir, arch, packages, log = () => {} }) {
	const baseFile = path.join(root, "image", "build-config.json");
	if (packages.length === 0) return baseFile;
	for (const entry of packages) {
		if (!IMAGE_PACKAGE_PATTERN.test(entry)) throw new Error(`Invalid image.packages entry ${JSON.stringify(entry)}.`);
	}
	const base = JSON.parse(fs.readFileSync(baseFile, "utf8"));
	if (base.distro !== "alpine" || !base.alpine?.version) throw new Error(`${baseFile} doesn't build an Alpine image, so [image] packages can't be added.`);
	const mirror = (base.alpine.mirror ?? DEFAULT_MIRROR).replace(/\/+$/, "");
	const branch = base.alpine.branch ?? `v${base.alpine.version.split(".").slice(0, 2).join(".")}`;
	fs.mkdirSync(outDir, { recursive: true });
	const work = fs.mkdtempSync(path.join(outDir, "work-"));

	try {
		const releaseIndex = [];
		for (const repo of ["main", "community"]) releaseIndex.push(...(await fetchIndex(`${mirror}/${branch}/${repo}`, arch, work)));
		const inRelease = providedNames(releaseIndex);

		const release = packages.filter((p) => !p.includes("@"));
		const missing = release.filter((p) => !inRelease.has(p));
		if (missing.length) throw new Error(`not in Alpine ${branch} (main, community) for ${arch}: ${missing.join(", ")}. A package only edge has needs @edge/<repo>.`);

		const edge = packages.filter((p) => p.includes("@"));
		const deps = [];
		const staging = path.join(outDir, "edge-rootfs");
		const edgeIndexes = new Map();
		for (const entry of edge) {
			const [name, where] = entry.split("@");
			const repoUrl = `${mirror}/${where}`;
			if (!edgeIndexes.has(repoUrl)) edgeIndexes.set(repoUrl, await fetchIndex(repoUrl, arch, work));
			const record = edgeIndexes.get(repoUrl).find((r) => r.P === name);
			if (!record) throw new Error(`${name} is not in Alpine ${where} for ${arch}.`);
			if (!VERSION_PATTERN.test(record.V ?? "")) throw new Error(`${name} in Alpine ${where} has an unusable version ${JSON.stringify(record.V)}.`);
			if (!/^[1-9][0-9]*$/.test(record.S ?? "")) throw new Error(`${name} ${record.V} in Alpine ${where} has no usable size in its index.`);
			const tokens = (record.D ?? "").split(" ").filter((t) => t && !t.startsWith("!"));
			const versioned = tokens.filter((t) => depName(t) !== t);
			if (versioned.length) throw new Error(`${name} ${record.V} from ${where} needs ${versioned.join(", ")}; versioned dependencies of an edge package aren't supported.`);
			const wanted = tokens;
			const unmet = wanted.filter((d) => !inRelease.has(d));
			if (unmet.length) throw new Error(`${name} ${record.V} from ${where} depends on ${unmet.join(", ")}, which Alpine ${branch} doesn't provide.`);
			deps.push(...wanted);

			const apk = path.join(work, `${name}-${record.V}.apk`);
			await download(`${repoUrl}/${arch}/${name}-${record.V}.apk`, apk);
			const size = fs.statSync(apk).size;
			if (Number(record.S) !== size) throw new Error(`${name}-${record.V}.apk is ${size} bytes; its index says ${record.S}.`);
			// The .apk is its signature, control and data tar segments, gzipped back to back:
			// one tar stream. The control files (.PKGINFO, .SIGN.*, install scripts) are dropped.
			const unpacked = fs.mkdtempSync(path.join(work, `${name}-`));
			tar(["-xzf", apk, "-C", unpacked]);
			for (const child of fs.readdirSync(unpacked)) {
				if (child.startsWith(".")) fs.rmSync(path.join(unpacked, child), { recursive: true, force: true });
			}
			fs.cpSync(unpacked, staging, { recursive: true, verbatimSymlinks: true });
			log(`${name} ${record.V} from Alpine ${where}`);
		}

		const config = absolutise(base, path.dirname(baseFile));
		config.alpine.rootfsPackages = [...new Set([...(config.alpine.rootfsPackages ?? []), ...release, ...deps])];
		if (edge.length) {
			config.postBuild ??= {};
			config.postBuild.copy = [...(config.postBuild.copy ?? []), { src: staging, dest: "/" }];
		}
		const file = path.join(outDir, "build-config.json");
		fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
		return file;
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [cmd, outDir, arch] = process.argv.slice(2);
	const usage = cmd === "packages" ? false : cmd !== "stage" || !outDir || !["x86_64", "aarch64"].includes(arch ?? "");
	if (usage) {
		process.stderr.write("Usage: image-extras.mjs packages | image-extras.mjs stage <out dir> <x86_64|aarch64>\n");
		process.exit(2);
	}
	const say = (msg) => process.stderr.write(`[pi-sandbox] ${msg}\n`);
	try {
		const packages = imagePackages();
		if (cmd === "packages") {
			process.stdout.write(`${JSON.stringify(packages)}\n`);
			process.exit(0);
		}
		if (packages.length) say(`Adding [image] packages: ${packages.join(" ")}`);
		const file = await stageBuildConfig({ root: process.env.PI_SANDBOX_ROOT || PACKAGE_ROOT, outDir: path.resolve(outDir), arch, packages, log: say });
		process.stdout.write(`${file}\n`);
	} catch (error) {
		say(`ERROR: [image] packages: ${error.message}`);
		process.exit(1);
	}
}
