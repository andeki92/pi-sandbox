// Pi's built-in tool operations, executed inside the Gondolin guest instead of on the host.
import path from "node:path";
import { listImageRefs, type VM } from "@earendil-works/gondolin";
import {
	type BashOperations,
	DEFAULT_MAX_BYTES,
	type EditOperations,
	type FindOperations,
	formatSize,
	type GrepToolDetails,
	type GrepToolInput,
	type LsOperations,
	type ReadOperations,
	truncateHead,
	truncateLine,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { type ReadOnlyHostMount, toGuestPath, toPosix } from "./policy.ts";

const DEFAULT_GREP_LIMIT = 100;

/** Everything a guest operation needs: the VM and how host paths map into it. */
export interface GuestContext {
	vm: VM;
	localCwd: string;
	realLocalCwd: string;
	guestWorkspace: string;
	skillMounts: readonly ReadOnlyHostMount[];
	shellPath: string;
	guestEnv: Record<string, string>;
}

type TextToolResult<TDetails> = {
	content: Array<{ type: "text"; text: string }>;
	details: TDetails | undefined;
};

export function hasLocalGondolinImage(imageRef: string): boolean {
	try {
		const expectedArch = process.arch === "arm64" ? "aarch64" : "x86_64";
		const refs = listImageRefs();
		return refs.some(
			(ref) => ref.reference === imageRef && Boolean(ref.targets?.[expectedArch]),
		);
	} catch {
		return false;
	}
}

export function guestReadOps(
	g: GuestContext,
): ReadOperations {
	const { vm, localCwd, realLocalCwd, guestWorkspace, skillMounts } = g;
	return {
		readFile: async (filePath) =>
			vm.fs.readFile(toGuestPath(localCwd, guestWorkspace, filePath, realLocalCwd, skillMounts)),
		access: async (filePath) => {
			await vm.fs.access(toGuestPath(localCwd, guestWorkspace, filePath, realLocalCwd, skillMounts));
		},
		detectImageMimeType: async (filePath) => {
			const ext = path.posix
				.extname(toGuestPath(localCwd, guestWorkspace, filePath, realLocalCwd, skillMounts))
				.toLowerCase();
			if (ext === ".png") return "image/png";
			if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
			if (ext === ".gif") return "image/gif";
			if (ext === ".webp") return "image/webp";
			return null;
		},
	};
}

export function guestWriteOps(
	g: GuestContext,
): WriteOperations {
	const { vm, localCwd, realLocalCwd, guestWorkspace, skillMounts } = g;
	return {
		writeFile: async (filePath, content) => {
			await vm.fs.writeFile(
				toGuestPath(localCwd, guestWorkspace, filePath, realLocalCwd, skillMounts),
				content,
				{ encoding: "utf8" },
			);
		},
		mkdir: async (dirPath) => {
			await vm.fs.mkdir(
				toGuestPath(localCwd, guestWorkspace, dirPath, realLocalCwd, skillMounts),
				{ recursive: true },
			);
		},
	};
}

export function guestEditOps(
	g: GuestContext,
): EditOperations {
	const { vm, localCwd, realLocalCwd, guestWorkspace, skillMounts } = g;
	const readOps = guestReadOps(g);
	const writeOps = guestWriteOps(g);
	return {
		readFile: readOps.readFile,
		writeFile: writeOps.writeFile,
		access: readOps.access,
	};
}

export function guestLsOps(
	g: GuestContext,
): LsOperations {
	const { vm, localCwd, realLocalCwd, guestWorkspace, skillMounts } = g;
	return {
		exists: async (filePath) => {
			try {
				await vm.fs.access(
					toGuestPath(localCwd, guestWorkspace, filePath, realLocalCwd, skillMounts),
				);
				return true;
			} catch {
				return false;
			}
		},
		stat: async (filePath) =>
			vm.fs.stat(toGuestPath(localCwd, guestWorkspace, filePath, realLocalCwd, skillMounts)),
		readdir: async (dirPath) =>
			vm.fs.listDir(toGuestPath(localCwd, guestWorkspace, dirPath, realLocalCwd, skillMounts)),
	};
}

// grep and find run the guest image's ripgrep, so they honour .gitignore the way Pi's
// host tools do, in one exec instead of a file API round trip per file (#6).

/** The longest line grep prints, as Pi's host grep (GREP_MAX_LINE_LENGTH). */
const GREP_MAX_LINE_LENGTH = 500;

/** sh exits 127 when it cannot run rg, as on the alpine-base fallback image. */
export const RG_MISSING_MESSAGE =
	"ripgrep (rg) is not in the guest image, so grep and find cannot run in the sandbox. Run `pi-sandbox build-image`, or search with bash meanwhile.";

/**
 * Run rg in the guest and hand each stdout line to `onLine` until it returns false.
 *
 * Aborting a Gondolin exec only drops it on the host, and the guest process stays
 * blocked on its output. So the shell prints rg's pid first (exec keeps it), and an
 * early stop or an abort kills rg in the guest, then reads what is left until it exits.
 */
export async function runGuestRg(
	vm: VM,
	args: readonly string[],
	options: { cwd: string; env: Record<string, string>; signal?: AbortSignal },
	onLine: (line: string) => boolean,
): Promise<{ exitCode: number; stderr: string; stopped: boolean }> {
	const { signal } = options;
	if (signal?.aborted) throw new Error("Operation aborted");
	const proc = vm.exec(["/bin/sh", "-c", 'echo "$$"; exec rg "$@"', "sh", ...args], {
		cwd: options.cwd,
		env: options.env,
		stdout: "pipe",
		stderr: "pipe",
	});

	let pid: string | undefined;
	let stopping = false;
	let stopped = false;
	let stderr = "";
	let pending = "";
	const decoder = new TextDecoder();
	const stop = () => {
		if (stopping) return;
		stopping = true;
		if (pid) void vm.exec(["kill", pid], { env: options.env }).catch(() => {});
	};
	signal?.addEventListener("abort", stop, { once: true });

	const handle = (line: string) => {
		if (stopping) return;
		if (pid === undefined) {
			pid = /^\d+$/.test(line.trim()) ? line.trim() : "";
			if (signal?.aborted) stop();
			return;
		}
		if (!onLine(line)) {
			stopped = true;
			stop();
		}
	};

	try {
		for await (const chunk of proc.output()) {
			if (chunk.stream === "stderr") {
				if (stderr.length < 64 * 1024) stderr += chunk.text;
				continue;
			}
			if (stopping) continue;
			pending += decoder.decode(chunk.data, { stream: true });
			let newline = pending.indexOf("\n");
			while (newline >= 0 && !stopping) {
				handle(pending.slice(0, newline));
				pending = pending.slice(newline + 1);
				newline = pending.indexOf("\n");
			}
		}
		pending += decoder.decode();
		if (pending) handle(pending);
		const result = await proc;
		if (signal?.aborted) throw new Error("Operation aborted");
		if (result.exitCode === 127) throw new Error(RG_MISSING_MESSAGE);
		return { exitCode: result.exitCode, stderr, stopped };
	} finally {
		signal?.removeEventListener("abort", stop);
	}
}

/** Decode a ripgrep JSON text field (path or line). Non-UTF-8 data arrives base64-encoded in `bytes`. */
function decodeRgText(data: { text?: unknown; bytes?: unknown } | undefined): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

/** The rg arguments for a grep call: Pi's host grep's, plus .git left out. */
export function rgGrepArgs(params: GrepToolInput, target: string): string[] {
	const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden", "--glob", "!.git"];
	if (params.ignoreCase) args.push("--ignore-case");
	if (params.literal) args.push("--fixed-strings");
	// rg never matches a leading "./" ("./src/*.ts" finds nothing), so drop it; "!" negates.
	if (params.glob) args.push("--glob", params.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
	const context = grepContext(params);
	if (context > 0) args.push("--context", String(context));
	args.push("--", params.pattern, target);
	return args;
}

function grepContext(params: GrepToolInput): number {
	// Clamp so String() never yields exponent notation, which rg rejects.
	return params.context && params.context > 0 ? Math.min(Math.floor(params.context), Number.MAX_SAFE_INTEGER) : 0;
}

/**
 * Turns rg's JSON lines into grep's output, the way Pi's host grep does: the match
 * limit, the last match's trailing context, and the same notices.
 */
export function createRgGrepCollector(options: {
	limit: number;
	context: number;
	formatPath: (rgPath: string) => string;
}) {
	const { limit, context, formatPath } = options;
	const outputLines: string[] = [];
	let matchCount = 0;
	let matchLimitReached = false;
	let linesTruncated = false;
	let outputBytes = 0;
	let outputLineCount = 0;
	let lastFile: string | undefined;
	// Set at the last allowed match. rg still sends that match's trailing context, kept up to
	// trailingContextEnd, and the limit notice waits for proof of one more match.
	let limitHit = false;
	let trailingContextEnd = 0;
	let done = false;

	const pushLine = (filePath: string, lineNumber: number, lineText: string, isMatch: boolean) => {
		lastFile = filePath;
		const relativePath = formatPath(filePath);
		const { text, wasTruncated } = truncateLine(lineText.replace(/\r?\n?$/, ""));
		if (wasTruncated) linesTruncated = true;
		const line = isMatch ? `${relativePath}:${lineNumber}: ${text}` : `${relativePath}-${lineNumber}- ${text}`;
		// Truncation drops everything past the byte cap, so keep counting but stop storing.
		if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(line);
		outputBytes += Buffer.byteLength(line, "utf-8") + 1;
		outputLineCount++;
	};

	return {
		/** Feed one rg output line; false means the output is complete and rg can stop. */
		onLine(line: string): boolean {
			if (done) return false;
			if (!line.trim()) return true;
			let event: any;
			try {
				event = JSON.parse(line);
			} catch {
				return true;
			}
			const isMatch = event.type === "match";
			if (!isMatch && event.type !== "context") return true;
			const filePath = decodeRgText(event.data?.path);
			const lineNumber = event.data?.line_number;
			if (!filePath || typeof lineNumber !== "number") return true;
			const lineText = decodeRgText(event.data?.lines);
			if (!limitHit) {
				pushLine(filePath, lineNumber, lineText, isMatch);
				if (isMatch && ++matchCount >= limit) {
					limitHit = true;
					trailingContextEnd = lineNumber + context;
				}
				return true;
			}
			const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
			// A match inside the last match's trailing context is shown as context.
			if (inWindow) pushLine(filePath, lineNumber, lineText, false);
			// Only another match proves that the limit cut results off.
			if (isMatch) matchLimitReached = true;
			if (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) done = true;
			return !done;
		},
		result(): TextToolResult<GrepToolDetails> {
			if (matchCount === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };
			const truncation = truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
			truncation.totalLines = outputLineCount;
			truncation.totalBytes = outputBytes - 1;
			let output = truncation.content;
			const details: GrepToolDetails = {};
			const notices: string[] = [];
			if (matchLimitReached) {
				notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
				details.matchLimitReached = limit;
			}
			if (truncation.truncated) {
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
				details.truncation = truncation;
			}
			if (linesTruncated) {
				notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
				details.linesTruncated = true;
			}
			if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
			return {
				content: [{ type: "text", text: output }],
				details: Object.keys(details).length > 0 ? details : undefined,
			};
		},
	};
}

export async function executeGuestGrep(
	g: GuestContext,
	params: GrepToolInput,
	signal?: AbortSignal,
): Promise<TextToolResult<GrepToolDetails>> {
	const { vm, localCwd, realLocalCwd, guestWorkspace, skillMounts } = g;
	if (signal?.aborted) throw new Error("Operation aborted");
	const searchPath = toGuestPath(localCwd, guestWorkspace, params.path || ".", realLocalCwd, skillMounts);
	let isDirectory: boolean;
	try {
		isDirectory = (await vm.fs.stat(searchPath, { signal })).isDirectory();
	} catch {
		throw new Error(`Path not found: ${searchPath}`);
	}
	const collector = createRgGrepCollector({
		limit: Math.max(1, Math.floor(params.limit ?? DEFAULT_GREP_LIMIT)),
		context: grepContext(params),
		formatPath: (rgPath) => {
			if (isDirectory) {
				const relative = path.posix.relative(searchPath, path.posix.resolve(searchPath, rgPath));
				if (relative && !relative.startsWith("..")) return relative;
			}
			return path.posix.basename(rgPath);
		},
	});
	// rg roots --glob at its own cwd, so a directory search runs inside it and searches ".".
	const run = await runGuestRg(
		vm,
		rgGrepArgs(params, isDirectory ? "." : searchPath),
		{ cwd: isDirectory ? searchPath : path.posix.dirname(searchPath), env: g.guestEnv, signal },
		collector.onLine,
	);
	if (!run.stopped && run.exitCode !== 0 && run.exitCode !== 1) {
		throw new Error(run.stderr.trim() || `ripgrep exited with code ${run.exitCode}`);
	}
	return collector.result();
}

/**
 * Whether a file matches a find pattern, as Pi's host find (fd --glob --hidden) decides:
 * a pattern with a "/" matches the path relative to the search root (or the absolute
 * path, for an absolute pattern), any other the file name; `*` matches dotfiles; an
 * all-lowercase pattern ignores case.
 */
export function matchesFindPattern(relativePath: string, absolutePath: string, pattern: string): boolean {
	const effective = toPosix(pattern).replace(/^(?:\.\/)+/, "");
	const ignoreCase = effective === effective.toLowerCase();
	let candidate = effective.includes("/")
		? path.posix.isAbsolute(effective)
			? absolutePath
			: relativePath
		: path.posix.basename(relativePath);
	if (ignoreCase) candidate = candidate.toLowerCase();
	// path.matchesGlob never lets a wildcard match a leading dot, and has no option to;
	// fd's does. A private-use stand-in for each segment's leading dot, on both sides,
	// keeps literal dots matching and lets wildcards match dotfiles.
	const hideDots = (value: string) => value.replace(/(^|\/)\./g, "$1\uE000");
	return path.posix.matchesGlob(hideDots(candidate), hideDots(effective));
}

/** rg globs leaving out what Pi asks a custom find to ignore ("**\/node_modules/**" → "!node_modules"). */
function rgIgnoreGlobs(ignore: readonly string[]): string[] {
	return ignore.flatMap((pattern) => ["--glob", `!${/^\*\*\/([^/*?[\]{}]+)\/\*\*$/.exec(pattern)?.[1] ?? pattern}`]);
}

export function guestFindOps(
	g: GuestContext,
): FindOperations {
	const { vm, localCwd, realLocalCwd, guestWorkspace, skillMounts } = g;
	const exists = async (guestPath: string) => {
		try {
			await vm.fs.access(guestPath);
			return true;
		} catch {
			return false;
		}
	};
	return {
		exists: (filePath) => exists(toGuestPath(localCwd, guestWorkspace, filePath, realLocalCwd, skillMounts)),
		glob: async (pattern, cwd, options) => {
			const root = toGuestPath(localCwd, guestWorkspace, cwd, realLocalCwd, skillMounts);
			if (!(await vm.fs.stat(root)).isDirectory()) {
				const name = path.posix.basename(root);
				return matchesFindPattern(name, root, pattern) ? [root] : [];
			}
			// Like Pi's host find, honour .gitignore outside a git repository too.
			let insideGitRepo = false;
			for (let dir = root; ; dir = path.posix.dirname(dir)) {
				if (await exists(path.posix.join(dir, ".git"))) {
					insideGitRepo = true;
					break;
				}
				if (dir === path.posix.dirname(dir)) break;
			}
			const args = ["--no-config", "--files", "--hidden", "--color=never", "--glob", "!.git", ...rgIgnoreGlobs(options.ignore)];
			if (!insideGitRepo) args.push("--no-require-git");
			args.push("--", ".");
			// The pattern is matched here, not with rg --glob, which would list gitignored files it matches.
			const results: string[] = [];
			const run = await runGuestRg(vm, args, { cwd: root, env: g.guestEnv }, (line) => {
				const relativePath = line.replace(/^(?:\.\/)+/, "");
				if (!relativePath) return true;
				const absolutePath = path.posix.join(root, relativePath);
				if (matchesFindPattern(relativePath, absolutePath, pattern)) results.push(absolutePath);
				return results.length < options.limit;
			});
			if (!run.stopped && run.exitCode !== 0 && run.exitCode !== 1 && results.length === 0) {
				throw new Error(run.stderr.trim() || `ripgrep exited with code ${run.exitCode}`);
			}
			return results;
		},
	};
}

export function guestBashOps(
	g: GuestContext,
): BashOperations {
	const { vm, localCwd, realLocalCwd, guestWorkspace, skillMounts, shellPath, guestEnv } = g;
	return {
		exec: async (command, cwd, { onData, signal, timeout }) => {
			if (signal?.aborted) throw new Error("aborted");
			const guestCwd = toGuestPath(localCwd, guestWorkspace, cwd, realLocalCwd, skillMounts);
			const controller = new AbortController();
			const onAbort = () => controller.abort();
			signal?.addEventListener("abort", onAbort, { once: true });

			let timedOut = false;
			const timer =
				timeout && timeout > 0
					? setTimeout(() => {
							timedOut = true;
							controller.abort();
						}, timeout * 1000)
					: undefined;

			try {
				const proc = vm.exec([shellPath, "-lc", command], {
					cwd: guestCwd,
					env: guestEnv,
					signal: controller.signal,
					stdout: "pipe",
					stderr: "pipe",
				});
				for await (const chunk of proc.output()) onData(chunk.data);
				const result = await proc;
				return { exitCode: result.exitCode };
			} catch (error) {
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				throw error;
			} finally {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		},
	};
}
