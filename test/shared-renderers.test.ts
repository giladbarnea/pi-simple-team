import { expect, test } from "bun:test";
import { createEventBus, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerChildTools } from "../child-tools.ts";
import { registerSharedTool } from "../shared-renderers.ts";

/** A teammate process's extension API with Pi's real shared event bus; `onRegister` runs as Pi is asked to register each tool. */
function teammateApi(events = createEventBus(), onRegister: (tool: ToolDefinition) => void = () => undefined) {
	const tools = new Map<string, ToolDefinition>();
	const api = {
		on: () => undefined,
		registerMessageRenderer: () => undefined,
		registerToolRenderer: () => undefined,
		events,
		registerTool: (tool: ToolDefinition) => {
			onRegister(tool);
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	return { api, tools, events };
}

/** Pretty Codemode's renderer lookup, as it asks on the bus. */
function lookup(events: ReturnType<typeof createEventBus>, toolName: string): unknown {
	const request: { toolName: string; renderers?: unknown } = { toolName };
	events.emit("pi-tool-renderers:lookup", request);
	return request.renderers;
}

const config = (teammateName: string, participants: string[]) => ({
	callbackUrl: "http://127.0.0.1:1/callback",
	callbackToken: "unused",
	teamName: "checkout-latency",
	teammateName,
	processId: `${teammateName}-process`,
	participants,
	canManageOwnTeams: false,
});

test("the lookup gets each Team tool's registered definition, nothing for other tools, and nothing before registration", () => {
	const events = createEventBus();
	const before: Record<string, unknown> = {};
	const { api, tools } = teammateApi(events, (tool) => {
		before[tool.name] = lookup(events, tool.name) ?? null;
	});
	registerChildTools(api, config("builder", ["builder", "reviewer", "main"]));
	expect([...tools.keys()].sort()).toEqual(["get_context_window_usage", "send_main_message", "team_send_message", "team_status"]);
	for (const [name, definition] of tools) expect(lookup(events, name)).toBe(definition);
	expect(Object.values(before)).toEqual([null, null, null, null]);
	expect(lookup(events, "edit_context")).toBeUndefined();
});

test("two teammates' processes each answer with their own definitions, so a nested row uses the answering roster", () => {
	const builder = teammateApi();
	const reviewer = teammateApi();
	registerChildTools(builder.api, config("builder", ["builder", "main"]));
	registerChildTools(reviewer.api, config("reviewer", ["reviewer", "auditor", "main"]));
	expect(lookup(builder.events, "team_send_message")).toBe(builder.tools.get("team_send_message"));
	expect(lookup(reviewer.events, "team_send_message")).toBe(reviewer.tools.get("team_send_message"));
	expect(lookup(builder.events, "team_send_message")).not.toBe(reviewer.tools.get("team_send_message"));
});

test("a later registration of the same name answers instead of the earlier one, as Pi keeps the later tool", () => {
	const { api, events } = teammateApi();
	const first = { name: "team_status", label: "first" } as unknown as ToolDefinition;
	const second = { name: "team_status", label: "second" } as unknown as ToolDefinition;
	registerSharedTool(api, first);
	registerSharedTool(api, second);
	expect(lookup(events, "team_status")).toBe(second);
});
