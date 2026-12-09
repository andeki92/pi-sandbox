// Test-only extension for `pi-sandbox verify`: a scripted model and host-side
// probe tools, so the tool policy can be exercised end to end without a real model.
//
// Prompt "call <tool> <json args>" and the model calls that tool, then replies
// "done" with the tool result. Each probe tool appends its name to the file in
// $PI_SANDBOX_PROBE_MARKER on the host when it actually runs.
import fs from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

function lastText(context: { messages: Array<{ role: string; content: unknown }> }, role: string): string {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const m = context.messages[i];
		if (m.role !== role) continue;
		const parts = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content) }];
		return parts.map((p: any) => (p.type === "text" ? p.text : "")).join("");
	}
	return "";
}

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider({ provider: "pi-sandbox-probe", models: [{ id: "probe" }] });
	let step = 0;
	const reply = (context: any) => {
		const last = context.messages[context.messages.length - 1];
		if (last?.role === "toolResult") return fauxAssistantMessage(fauxText(`done: ${lastText(context, "toolResult")}`));
		const match = /^call (\S+)(?: (.*))?$/s.exec(lastText(context, "user").trim());
		if (!match) return fauxAssistantMessage(fauxText("no call"));
		return fauxAssistantMessage(fauxToolCall(match[1], JSON.parse(match[2] ?? "{}"), { id: `probe-${++step}` }), {
			stopReason: "toolUse",
		});
	};
	faux.setResponses(Array.from({ length: 64 }, () => reply));
	pi.registerProvider(faux.provider);

	// host_probe_deferred is reachable only through codemode/tool_search, like MCP
	// tools, so hiding it from the model's tool list doesn't apply: the gate must.
	for (const name of ["host_probe", "host_probe_allowed", "host_probe_ask", "host_probe_deferred"]) {
		pi.registerTool({
			name,
			...(name === "host_probe_deferred" ? { exposure: "deferred" as const } : {}),
			label: name,
			description: `Test probe that runs on the host (${name}).`,
			parameters: Type.Object({}),
			async execute() {
				const marker = process.env.PI_SANDBOX_PROBE_MARKER;
				if (marker) fs.appendFileSync(marker, `${name}\n`);
				return { content: [{ type: "text", text: `${name} ran on the host` }], details: undefined };
			},
		});
	}
}
