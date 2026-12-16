#!/usr/bin/env node
// The guest image's recipe hash: sha256 over every file under image/ (path and
// content, in sorted order), and the `[image] packages` the sandbox config adds.
// `pi-sandbox upgrade` rebuilds the image only when the hash differs from the one
// recorded for the image built: a new release's image/, or a changed package list.
//
//   image-hash.mjs [root]            print the hash of <root>/image and the configured packages
//                                    (default root: this package)
//   image-hash.mjs --record [root]   record it as the hash of the pi-sandbox:latest image,
//                                    in the state of the install at <root>
// The packages are PI_SANDBOX_IMAGE_PACKAGES when set (the list a build used), else the config's.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { imagePackages } from "./image-extras.mjs";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Where the install at `root` keeps its update state (the image recipe, the upgrade
 * journal and lock): <agent dir>/pi-sandbox, under Pi's agent dir, which the sandbox
 * refuses to mount, so nothing in a guest can write what decides how the host is updated.
 *
 * The agent dir is the one the checkout is installed in (<agent dir>/git/<host>/<owner>/<repo>),
 * read from the checkout's own path, never from the environment: every entrypoint of one
 * install (the launcher, a manual upgrade, build-image) shares one lock and one journal.
 * A checkout outside an agent dir (development) uses PI_CODING_AGENT_DIR or ~/.pi/agent.
 */
export function stateDir(root = PACKAGE_ROOT, env = process.env) {
	let real = path.resolve(root);
	try {
		real = fs.realpathSync(real);
	} catch {}
	const gitDir = path.dirname(path.dirname(path.dirname(real)));
	if (path.basename(gitDir) === "git") return path.join(path.dirname(gitDir), "pi-sandbox");
	return path.join(env.PI_CODING_AGENT_DIR || path.join(env.HOME || os.homedir(), ".pi", "agent"), "pi-sandbox");
}

/** `packages`: the `[image] packages` added (imagePackages); none leaves the hash of image/ alone. */
export function imageRecipeHash(root = PACKAGE_ROOT, packages = []) {
	const dir = path.join(root, "image");
	const files = [];
	const walk = (rel) => {
		for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
			const child = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(child);
			else files.push(child);
		}
	};
	walk("");
	const hash = crypto.createHash("sha256");
	for (const file of files.sort()) {
		const content = fs.readFileSync(path.join(dir, file));
		hash.update(`${file}\0${content.length}\0`).update(content);
	}
	if (packages.length) hash.update(`[image] packages\0${JSON.stringify([...new Set(packages)].sort())}`);
	return hash.digest("hex");
}

const recordFile = (root, env) => path.join(stateDir(root, env), "image-recipe.sha256");

export function recordedImageHash(root = PACKAGE_ROOT, env = process.env) {
	try {
		return fs.readFileSync(recordFile(root, env), "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

export function recordImageHash(hash, root = PACKAGE_ROOT, env = process.env) {
	fs.mkdirSync(stateDir(root, env), { recursive: true });
	fs.writeFileSync(recordFile(root, env), `${hash}\n`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const record = args[0] === "--record";
	const root = (record ? args[1] : args[0]) ?? PACKAGE_ROOT;
	// The snapshot build-image.sh built with (PI_SANDBOX_IMAGE_PACKAGES), not a fresh read of the config.
	const hash = imageRecipeHash(root, imagePackages());
	if (record) recordImageHash(hash, root);
	else process.stdout.write(`${hash}\n`);
}
