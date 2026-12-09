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

async function walkGuestFiles(
	vm: VM,
	root: string,
	visit: (guestPath: string, relativePath: string) => Promise<boolean>,
	signal?: AbortSignal,
): Promise<boolean> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const stat = await vm.fs.stat(root, { signal });
	if (!stat.isDirectory()) return visit(root, path.posix.basename(root));

	const walkDirectory = async (dir: string, relativeDir: string): Promise<boolean> => {
		if (signal?.aborted) throw new Error("Operation aborted");
		const entries = await vm.fs.listDir(dir, { signal });
		for (const entry of entries) {
			if (entry === ".git" || entry === "node_modules") continue;
			const guestPath = path.posix.join(dir, entry);
			const relativePath = relativeDir ? path.posix.join(relativeDir, entry) : entry;
			let entryStat: Awaited<ReturnType<VM["fs"]["stat"]>>;
			try {
				entryStat = await vm.fs.stat(guestPath, { signal });
			} catch {
				continue;
			}
			if (entryStat.isDirectory()) {
				if (!(await walkDirectory(guestPath, relativePath))) return false;
			} else if (!(await visit(guestPath, relativePath))) {
				return false;
			}
		}
		return true;
	};

	return walkDirectory(root, "");
}

function matchesToolGlob(relativePath: string, pattern: string): boolean {
	const normalizedPattern = toPosix(pattern).replace(/^(?:\.\/)+/, "");
	if (normalizedPattern.includes("/")) return path.posix.matchesGlob(relativePath, normalizedPattern);
	return path.posix.matchesGlob(path.posix.basename(relativePath), normalizedPattern);
}

export function guestFindOps(
	g: GuestContext,
): FindOperations {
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
		glob: async (pattern, cwd, options) => {
			const root = toGuestPath(localCwd, guestWorkspace, cwd, realLocalCwd, skillMounts);
			const results: string[] = [];
			await walkGuestFiles(vm, root, async (guestPath, relativePath) => {
				if (results.length >= options.limit) return false;
				if (matchesToolGlob(relativePath, pattern)) results.push(guestPath);
				return results.length < options.limit;
			});
			return results;
		},
	};
}

function createLineMatcher(
	pattern: string,
	literal: boolean | undefined,
	ignoreCase: boolean | undefined,
) {
	if (literal) {
		const needle = ignoreCase ? pattern.toLowerCase() : pattern;
		return (line: string) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
	}
	const regex = new RegExp(pattern, ignoreCase ? "i" : undefined);
	return (line: string) => regex.test(line);
}

function appendGrepBlock(params: {
	outputLines: string[];
	lines: string[];
	relativePath: string;
	lineIndex: number;
	contextLines: number;
}): boolean {
	let linesTruncated = false;
	const start =
		params.contextLines > 0 ? Math.max(0, params.lineIndex - params.contextLines) : params.lineIndex;
	const end =
		params.contextLines > 0
			? Math.min(params.lines.length - 1, params.lineIndex + params.contextLines)
			: params.lineIndex;

	for (let index = start; index <= end; index++) {
		const rawLine = params.lines[index] ?? "";
		const { text, wasTruncated } = truncateLine(rawLine.replace(/\r/g, ""));
		if (wasTruncated) linesTruncated = true;
		const separator = index === params.lineIndex ? ":" : "-";
		params.outputLines.push(`${params.relativePath}${separator}${index + 1}${separator} ${text}`);
	}
	return linesTruncated;
}

export async function executeGuestGrep(
	g: GuestContext,
	params: GrepToolInput,
	signal?: AbortSignal,
): Promise<TextToolResult<GrepToolDetails>> {
	const { vm, localCwd, realLocalCwd, guestWorkspace, skillMounts } = g;
	const root = toGuestPath(
		localCwd,
		guestWorkspace,
		params.path ?? ".",
		realLocalCwd,
		skillMounts,
	);
	const rootStat = await vm.fs.stat(root, { signal });
	const rootIsDirectory = rootStat.isDirectory();
	const matcher = createLineMatcher(params.pattern, params.literal, params.ignoreCase);
	const contextLines = params.context && params.context > 0 ? params.context : 0;
	const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
	const outputLines: string[] = [];
	const details: GrepToolDetails = {};
	let matchCount = 0;
	let matchLimitReached = false;
	let linesTruncated = false;

	await walkGuestFiles(
		vm,
		root,
		async (guestPath, relativePath) => {
			if (matchCount >= effectiveLimit) return false;
			if (params.glob && !matchesToolGlob(relativePath, params.glob)) return true;
			let content: string;
			try {
				content = await vm.fs.readFile(guestPath, { encoding: "utf8", signal });
			} catch {
				return true;
			}
			const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
			const displayPath = rootIsDirectory ? relativePath : path.posix.basename(guestPath);
			for (let index = 0; index < lines.length; index++) {
				if (signal?.aborted) throw new Error("Operation aborted");
				if (!matcher(lines[index] ?? "")) continue;
				matchCount++;
				if (
					appendGrepBlock({
						outputLines,
						lines,
						relativePath: displayPath,
						lineIndex: index,
						contextLines,
					})
				) {
					linesTruncated = true;
				}
				if (matchCount >= effectiveLimit) {
					matchLimitReached = true;
					return false;
				}
			}
			return true;
		},
		signal,
	);

	if (matchCount === 0) {
		return { content: [{ type: "text", text: "No matches found" }], details: undefined };
	}

	const rawOutput = outputLines.join("\n");
	const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
	const notices: string[] = [];
	let output = truncation.content;

	if (matchLimitReached) {
		details.matchLimitReached = effectiveLimit;
		notices.push(`${effectiveLimit} matches limit reached`);
	}
	if (linesTruncated) {
		details.linesTruncated = true;
		notices.push("long lines truncated");
	}
	if (truncation.truncated) {
		details.truncation = truncation;
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
	}
	if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;

	return {
		content: [{ type: "text", text: output }],
		details: Object.keys(details).length > 0 ? details : undefined,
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
