import { getMarkdownTheme, type ExtensionAPI, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { useModelNames } from "./model-names.ts";
import { clickToggledTeamMessages, contentMessageKey, renderReattachedMessage, renderTeamToolCall, renderTeamToolResult, teamToolNames, type TeamToolName } from "./render.ts";

type RowContext = Parameters<typeof renderTeamToolCall>[3];

export const reattachedMessageType = "pi-simple-team-reattached";

export function teamRowRenderers(tool: TeamToolName, roster: string[]): ToolRenderers {
	return {
		renderShell: "self",
		renderCall: (args, theme, context) => renderTeamToolCall(tool, args as Record<string, unknown>, theme, context as RowContext, roster),
		renderResult: (result, options, theme, context) => renderTeamToolResult(tool, result, options, theme, context as RowContext, getMarkdownTheme(), roster),
	};
}

/**
 * Draws saved Team rows whose tool this session doesn't have: main's rows in a teammate forked from it, a teammate's rows in its session opened alone,
 * and Team Spawn while Pi redraws the chat before session_start. Offers only a look, never a tool.
 */
export function offerTeamRows(pi: ExtensionAPI, roster: string[]): void {
	pi.on("session_start", (_event, context) => useModelNames(context.modelRegistry));
	const offered = new Map<string, ToolRenderers>(teamToolNames.map((tool) => [tool, teamRowRenderers(tool, roster)]));
	pi.registerToolRenderer((toolName, next) => next() ?? offered.get(toolName));
	pi.registerMessageRenderer(reattachedMessageType, clickToggledTeamMessages((message, options, theme) => renderReattachedMessage(message, options, theme, roster), contentMessageKey));
}
