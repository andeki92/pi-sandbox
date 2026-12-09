// Default-deny tool policy. Only the tools pi-sandbox routes into the VM run
// inside it; any other tool (extensions, MCP, Pi's own powershell) runs on the
// host, so it is denied unless [tools] in sandbox.toml allows or asks for it.
import type { SandboxFileConfig } from "./config.ts";

/** Pi's built-in tools that pi-sandbox re-registers to execute inside the VM. */
export const ROUTED_TOOLS: readonly string[] = ["read", "write", "edit", "bash", "grep", "find", "ls"];

/**
 * Meta-tools that reach other tools: codemode scripts run in QuickJS with no
 * file system or network, and every tool they or tool_search call passes this
 * policy again on its own.
 */
export const META_TOOLS: readonly string[] = ["codemode", "tool_search"];

export type ToolDecision = "allow" | "ask" | "deny";

export interface ToolPolicy {
	allow: string[];
	ask: string[];
	deny: string[];
}

export interface ToolVerdict {
	decision: ToolDecision;
	/** The rule that decided: a configured pattern, "sandbox" (routed or meta tool) or "default". */
	rule: string;
}

const NAME_PATTERN = /^[A-Za-z0-9_.:*-]+$/;

function matches(pattern: string, name: string): boolean {
	if (!pattern.includes("*")) return pattern === name;
	const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
	return re.test(name);
}

/** Deny, then ask, then allow: the first list with a match decides. Unlisted host tools are denied. */
export function decideTool(name: string, policy: ToolPolicy): ToolVerdict {
	const hit = (list: string[]) => list.find((p) => matches(p, name));
	const denied = hit(policy.deny);
	if (denied) return { decision: "deny", rule: denied };
	if (ROUTED_TOOLS.includes(name) || META_TOOLS.includes(name)) return { decision: "allow", rule: "sandbox" };
	const asked = hit(policy.ask);
	if (asked) return { decision: "ask", rule: asked };
	const allowed = hit(policy.allow);
	if (allowed) return { decision: "allow", rule: allowed };
	return { decision: "deny", rule: "default" };
}

/** Validates [tools]; a rule that would allow every tool, or a malformed name, fails closed. */
export function loadToolPolicy(cfg: Pick<SandboxFileConfig, "tools">): ToolPolicy {
	const check = (list: string[], key: keyof ToolPolicy) => {
		for (const p of list) {
			if (!NAME_PATTERN.test(p)) {
				throw new Error(`Invalid tools.${key} entry ${JSON.stringify(p)}: use tool names, with * as a wildcard.`);
			}
			if (key === "allow" && /^\*+$/.test(p)) {
				throw new Error(`tools.${key} cannot be "${p}": allowing every host tool would turn the sandbox off. List tools by name or prefix.`);
			}
		}
		return [...new Set(list)];
	};
	return {
		allow: check(cfg.tools.allow, "allow"),
		ask: check(cfg.tools.ask, "ask"),
		deny: check(cfg.tools.deny, "deny"),
	};
}
