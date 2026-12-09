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
	/** Where ripgrep is; the image's by default. */
	rgPath?: string;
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

/** What grep and find say when the image has no rg (the alpine-base fallback has none). */
export const RG_MISSING_MESSAGE =
	"ripgrep is not at /usr/bin/rg in the guest image, so grep and find cannot run in the sandbox. Run `pi-sandbox build-image --force` (a custom image needs ripgrep at /usr/bin/rg), or search with bash meanwhile.";

/**
 * The image's ripgrep, by absolute path: a [host_commands.rg] shim in /usr/local/bin
 * comes first on the guest PATH, and built-in search must not run on the host.
 */
export const GUEST_RG_PATH = "/usr/bin/rg";

/** How long a stop waits for rg to be killed before it lets go of the exec anyway. */
export const STOP_GRACE_MS = 5_000;

/**
 * Run rg in the guest and hand each stdout record to `onRecord` until it returns false.
 *
 * Aborting a Gondolin exec only drops it on the host, and the guest process stays
 * blocked on its output. So the shell prints rg's pid first (exec keeps it), and an
 * early stop or an abort kills rg in the guest, then reads what is left until it exits.
 * The kill is the guest shell's builtin, so no [host_commands.kill] shim can take it.
 * When the kill fails or rg has not gone within `stopGraceMs`, the exec is cut off so
 * the caller never waits on the guest.
 */
export async function runGuestRg(
	vm: VM,
	args: readonly string[],
	options: {
		cwd: string;
		env: Record<string, string>;
		signal?: AbortSignal;
		rgPath?: string;
		/** What ends each stdout record: a newline, or NUL for `--null` output. */
		separator?: "\n" | "\0";
		stopGraceMs?: number;
	},
	onRecord: (record: string) => boolean,
): Promise<{ exitCode: number; stderr: string; stopped: boolean }> {
	const { signal } = options;
	const separator = options.separator ?? "\n";
	if (signal?.aborted) throw new Error("Operation aborted");
	// Aborted when a stop has to give up: the search exec and the kill exec alike.
	const cutOff = new AbortController();
	const killCutOff = new AbortController();
	// sh's own exit status for an exec that cannot run differs (127 in dash, 126 in bash), so test first.
	const script = 'echo "$$"; [ -x "$0" ] || exit 127; exec "$0" "$@"';
	const proc = vm.exec(["/bin/sh", "-c", script, options.rgPath ?? GUEST_RG_PATH, ...args], {
		cwd: options.cwd,
		env: options.env,
		signal: cutOff.signal,
		stdout: "pipe",
		stderr: "pipe",
	});

	let pid: string | undefined;
	let pidLine = "";
	let stopRequested = false;
	let killSent = false;
	let stopped = false;
	let stderr = "";
	let deadline: ReturnType<typeof setTimeout> | undefined;
	// The unfinished record, kept as pieces so a long one is not rescanned on every chunk.
	let fragments: string[] = [];
	const decoder = new TextDecoder();
	const sendKill = () => {
		if (killSent || pid === undefined) return;
		killSent = true;
		if (!pid) return cutOff.abort();
		// A non-zero kill means rg is already gone or cannot be signalled; either way stop waiting.
		vm.exec(["/bin/sh", "-c", 'kill "$1"', "sh", pid], { env: options.env, signal: killCutOff.signal }).then(
			(result) => result.exitCode !== 0 && cutOff.abort(),
			() => cutOff.abort(),
		);
	};
	const requestStop = () => {
		if (stopRequested) return;
		stopRequested = true;
		deadline = setTimeout(() => {
			cutOff.abort();
			killCutOff.abort();
		}, options.stopGraceMs ?? STOP_GRACE_MS);
		sendKill();
	};
	signal?.addEventListener("abort", requestStop, { once: true });

	// A callback that throws stops rg like one that returns false; its error is rethrown
	// once rg is gone, so a failed call never leaves the search running in the guest.
	let recordError: unknown;
	let hasRecordError = false;
	const deliver = (record: string) => {
		let more: boolean;
		try {
			more = onRecord(record);
		} catch (error) {
			recordError = error;
			hasRecordError = true;
			more = false;
		}
		if (!more) {
			stopped = true;
			requestStop();
		}
	};
	const feed = (text: string) => {
		let start = 0;
		for (let end = text.indexOf(separator); end >= 0 && !stopRequested; end = text.indexOf(separator, start)) {
			fragments.push(text.slice(start, end));
			const record = fragments.join("");
			fragments = [];
			start = end + 1;
			deliver(record);
		}
		if (!stopRequested && start < text.length) fragments.push(text.slice(start));
	};

	try {
		let exitCode: number;
		try {
			for await (const chunk of proc.output()) {
				if (chunk.stream === "stderr") {
					if (stderr.length < 64 * 1024) stderr += chunk.text;
					continue;
				}
				if (killSent) continue;
				let text = decoder.decode(chunk.data, { stream: true });
				if (pid === undefined) {
					const newline = text.indexOf("\n");
					if (newline < 0) {
						pidLine += text;
						continue;
					}
					const line = (pidLine + text.slice(0, newline)).trim();
					pid = /^\d+$/.test(line) ? line : "";
					text = text.slice(newline + 1);
					if (stopRequested) {
						sendKill();
						continue;
					}
				}
				if (!stopRequested) feed(text);
			}
			fragments.push(decoder.decode());
			const last = fragments.join("");
			if (last && pid !== undefined && !stopRequested) deliver(last);
			exitCode = (await proc).exitCode;
		} catch (error) {
			if (!stopRequested) throw error;
			exitCode = 0;
		}
		if (hasRecordError) throw recordError;
		if (signal?.aborted) throw new Error("Operation aborted");
		if (exitCode === 127 && !stopRequested) throw new Error(RG_MISSING_MESSAGE);
		return { exitCode, stderr, stopped };
	} finally {
		clearTimeout(deadline);
		// rg may have exited on its own while the kill was still on its way: stop waiting on it.
		killCutOff.abort();
		signal?.removeEventListener("abort", requestStop);
	}
}

/** Whether a guest directory is inside a git repository, which decides how rg reads .gitignore. */
async function insideGitRepo(vm: VM, dir: string): Promise<boolean> {
	for (let current = dir; ; current = path.posix.dirname(current)) {
		try {
			await vm.fs.access(path.posix.join(current, ".git"));
			return true;
		} catch {}
		if (current === path.posix.dirname(current)) return false;
	}
}

/** Decode a ripgrep JSON text field (path or line). Non-UTF-8 data arrives base64-encoded in `bytes`. */
function decodeRgText(data: { text?: unknown; bytes?: unknown } | undefined): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

/** A grep glob without the leading "./" rg never matches ("./src/*.ts" finds nothing); "!" negates. */
function normalizeGrepGlob(glob: string): string {
	return glob.replace(/^(!?)(?:\.\/)+/, "$1");
}

/**
 * The rg arguments for a grep call: Pi's host grep's, plus .git left out, and .gitignore
 * read outside a git repository too, as find does.
 *
 * Only an excluding glob goes to rg. An including one is an rg override, which takes
 * precedence over .gitignore and the .git exclusion ("**" would search both), so
 * executeGuestGrep applies it to what rg returns instead.
 */
export function rgGrepArgs(params: GrepToolInput, target: string, insideGitRepo = true, limit = DEFAULT_GREP_LIMIT): string[] {
	// --crlf: "$" matches before a CRLF too, as the file walk this replaced did.
	const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden", "--crlf", "--glob", "!.git"];
	if (!insideGitRepo) args.push("--no-require-git");
	if (params.ignoreCase) args.push("--ignore-case");
	if (params.literal) args.push("--fixed-strings");
	const glob = params.glob ? normalizeGrepGlob(params.glob) : undefined;
	if (glob?.startsWith("!")) args.push("--glob", glob);
	const context = grepContext(params);
	if (context > 0) args.push("--context", String(context));
	// rg buffers a file's output until the file is done, so a file with many matches would
	// be read to the end before the collector could stop it. One match past the limit is
	// all the collector needs to know there are more; rg keeps that match's trailing context.
	args.push("--max-count", String(limit + 1));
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
	/** Whether a file's lines belong in the output, by its formatted path. */
	include?: (displayPath: string) => boolean;
}) {
	const { limit, context, formatPath, include } = options;
	const included = new Map<string, boolean>();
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
			if (include) {
				let keep = included.get(filePath);
				if (keep === undefined) included.set(filePath, (keep = include(formatPath(filePath))));
				if (!keep) return true;
			}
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
		hasMatches: () => matchCount > 0,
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
		throw new Error(signal?.aborted ? "Operation aborted" : `Path not found: ${searchPath}`);
	}
	const glob = params.glob ? normalizeGrepGlob(params.glob) : undefined;
	// rg skips --glob for a file named on its command line, so a searched file is matched by name here.
	if (!isDirectory && glob) {
		const excluding = glob.startsWith("!");
		const matches = matchesToolGlob(path.posix.basename(searchPath), searchPath, excluding ? glob.slice(1) : glob, false);
		if (matches === excluding) return { content: [{ type: "text", text: "No matches found" }], details: undefined };
	}
	// Capped so limit + 1 stays an integer String() writes in digits, which rg's --max-count needs.
	const limit = Math.min(Math.max(1, Math.floor(params.limit ?? DEFAULT_GREP_LIMIT)), Number.MAX_SAFE_INTEGER - 1);
	const collector = createRgGrepCollector({
		limit,
		context: grepContext(params),
		formatPath: (rgPath) => {
			if (isDirectory) {
				const relative = path.posix.relative(searchPath, path.posix.resolve(searchPath, rgPath));
				if (relative && relative !== ".." && !relative.startsWith("../")) return relative;
			}
			return path.posix.basename(rgPath);
		},
		// A searched file was matched against the glob above; a directory's files are matched here.
		include: isDirectory && glob && !glob.startsWith("!") ? (displayPath) => matchesGrepGlob(displayPath, glob) : undefined,
	});
	const cwd = isDirectory ? searchPath : path.posix.dirname(searchPath);
	// rg roots --glob at its own cwd, so a directory search runs inside it and searches ".".
	const run = await runGuestRg(
		vm,
		rgGrepArgs(params, isDirectory ? "." : searchPath, await insideGitRepo(vm, cwd), limit),
		{ cwd, env: g.guestEnv, signal, rgPath: g.rgPath },
		collector.onLine,
	);
	// Exit 2 is rg's own: a file it could not read, even if it was stopped at the limit too.
	// Any other code after a stop comes from the kill.
	const failed = run.stopped ? run.exitCode === 2 : run.exitCode !== 0 && run.exitCode !== 1;
	// rg exits 2 for any file it could not read, even with matches from the rest: keep those.
	if (failed && !collector.hasMatches()) {
		throw new Error(run.stderr.trim() || `ripgrep exited with code ${run.exitCode}`);
	}
	const result = collector.result();
	if (failed) {
		const reason = run.stderr.trim().split("\n")[0];
		result.content[0].text += `\n\n[Some files could not be searched${reason ? `: ${reason}` : ""}]`;
	}
	return result;
}

/**
 * Whether a file matches a find pattern, as Pi's host find (fd --glob --hidden) decides:
 * a pattern with a "/" matches the path relative to the search root (or the absolute
 * path, for an absolute pattern), any other the file name; `*` matches dotfiles; an
 * all-lowercase pattern ignores case.
 */
export function matchesFindPattern(relativePath: string, absolutePath: string, pattern: string): boolean {
	const effective = toPosix(pattern).replace(/^(?:\.\/)+/, "");
	return matchesToolGlob(relativePath, absolutePath, effective, effective === effective.toLowerCase());
}

/** The glob rules find and grep share: a "/" anchors at the search root, `*` matches dotfiles. */
function matchesToolGlob(relativePath: string, absolutePath: string, effective: string, ignoreCase: boolean): boolean {
	let candidate = effective.includes("/")
		? path.posix.isAbsolute(effective)
			? absolutePath
			: relativePath
		: path.posix.basename(relativePath);
	if (ignoreCase) candidate = candidate.toLowerCase();
	return globMatches(candidate, effective);
}

/**
 * Whether a file matches an including grep glob, as rg --glob decides: a leading "/"
 * or any other "/" anchors it at the search root, otherwise it matches the file name.
 */
function matchesGrepGlob(relativePath: string, glob: string): boolean {
	if (glob.startsWith("/")) return globMatches(relativePath, glob.slice(1));
	return globMatches(glob.includes("/") ? relativePath : path.posix.basename(relativePath), glob);
}

function globMatches(candidate: string, pattern: string): boolean {
	// path.matchesGlob never lets a wildcard match a leading dot, and has no option to;
	// fd's and rg's do. A private-use stand-in for each segment's leading dot, on both
	// sides, keeps literal dots matching and lets wildcards match dotfiles.
	const hideDots = (value: string) => value.replace(/(^|\/)\./g, "$1\uE000");
	return path.posix.matchesGlob(hideDots(candidate), hideDots(pattern));
}

/** rg globs leaving out what Pi asks a custom find to ignore ("**\/node_modules/**" → "!node_modules"). */
function rgIgnoreGlobs(ignore: readonly string[]): string[] {
	return ignore.flatMap((pattern) => ["--glob", `!${/^\*\*\/([^/*?[\]{}]+)\/\*\*$/.exec(pattern)?.[1] ?? pattern}`]);
}

/** Find operations for one tool call; its signal stops rg, since Pi's glob hook carries none. */
export function guestFindOps(
	g: GuestContext,
	signal?: AbortSignal,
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
			// Pi resolves `cwd` against the session's host directory and relativizes absolute
			// results against it, so results are relative to the root: guest paths would not be.
			const root = toGuestPath(localCwd, guestWorkspace, cwd, realLocalCwd, skillMounts);
			if (signal?.aborted) throw new Error("Operation aborted");
			if (!(await vm.fs.stat(root, { signal })).isDirectory()) {
				if (signal?.aborted) throw new Error("Operation aborted");
				const name = path.posix.basename(root);
				return matchesFindPattern(name, root, pattern) ? [name] : [];
			}
			const args = ["--no-config", "--files", "--null", "--hidden", "--color=never", "--glob", "!.git", ...rgIgnoreGlobs(options.ignore)];
			// Like Pi's host find, honour .gitignore outside a git repository too.
			if (!(await insideGitRepo(vm, root))) args.push("--no-require-git");
			args.push("--", ".");
			// The pattern is matched here, not with rg --glob, which would list gitignored files it matches.
			const results: string[] = [];
			const runOptions = { cwd: root, env: g.guestEnv, signal, rgPath: g.rgPath, separator: "\0" as const };
			const run = await runGuestRg(vm, args, runOptions, (record) => {
				const relativePath = record.replace(/^(?:\.\/)+/, "");
				if (!relativePath) return true;
				const absolutePath = path.posix.join(root, relativePath);
				if (matchesFindPattern(relativePath, absolutePath, pattern)) results.push(relativePath);
				return results.length < options.limit;
			});
			// Pi's find has no way to mark a listing incomplete, so an rg error (a directory it
			// could not enter) fails the call rather than passing part of the tree off as all of it.
			if (!run.stopped && run.exitCode !== 0 && run.exitCode !== 1) {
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
