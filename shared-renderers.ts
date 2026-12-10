import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

/** Pretty Codemode asks on Pi's shared event bus for a nested call's renderers; the extension that registered the tool answers. */
const RENDERERS_CHANNEL = "pi-tool-renderers:lookup";

/** The definitions each extension API registered, by tool name, answered on the bus by one responder per API. */
const definitionsByApi = new WeakMap<ExtensionAPI, Map<string, object>>();

function answerLookups(pi: ExtensionAPI): Map<string, object> {
	const definitions = new Map<string, object>();
	pi.events.on(RENDERERS_CHANNEL, (request) => {
		const definition = definitions.get((request as { toolName: string }).toolName);
		if (definition) Object.assign(request as object, { renderers: definition });
	});
	definitionsByApi.set(pi, definitions);
	return definitions;
}

/** Register a tool with Pi and share the same definition with Pretty Codemode, so a nested call of it inside Code Mode draws like its direct row,
 * with this process's roster and identity. A later registration of a name replaces the earlier one, as in Pi. */
export function registerSharedTool<TParams extends TSchema, TDetails, TState>(pi: ExtensionAPI, tool: ToolDefinition<TParams, TDetails, TState>): void {
	pi.registerTool(tool);
	(definitionsByApi.get(pi) ?? answerLookups(pi)).set(tool.name, tool);
}
