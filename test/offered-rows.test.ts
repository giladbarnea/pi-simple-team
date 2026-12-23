import assert from "node:assert/strict";
import { beforeAll, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { CustomMessageComponent, initTheme, ToolExecutionComponent, type CustomMessage, type ExtensionAPI, type MessageRenderer, type ToolDefinition, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import teamExtension from "../index.ts";
import { useModelNames } from "../model-names.ts";
import { offerTeamRows } from "../offered-rows.ts";
import { composeReattachmentMessage } from "../resume-message.ts";

beforeAll(() => initTheme("dark"));

type Resolver = (toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined;

/** One load of the extension: the tools it registers, and the renderers Pi then finds for a saved row. */
function load(environment: Record<string, string> = {}) {
	const tools = new Map<string, ToolDefinition>();
	const messageRenderers = new Map<string, MessageRenderer>();
	const resolvers: Resolver[] = [];
	const api = {
		on: () => undefined,
		registerCommand: () => undefined,
		events: { on: () => () => undefined, emit: () => undefined },
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		registerMessageRenderer: (customType: string, renderer: MessageRenderer) => messageRenderers.set(customType, renderer),
		registerToolRenderer: (resolver: Resolver) => resolvers.push(resolver),
	} as unknown as ExtensionAPI;
	Object.assign(process.env, environment);
	try {
		teamExtension(api);
	} finally {
		for (const name of Object.keys(environment)) delete process.env[name];
	}
	/** As Pi resolves it: each resolver in load order, then the registered tool. */
	const resolve = (toolName: string): ToolRenderers | undefined => {
		const from = (index: number): ToolRenderers | undefined => index < resolvers.length ? resolvers[index]!(toolName, () => from(index + 1)) : tools.get(toolName);
		return from(0);
	};
	return { tools, messageRenderers, resolve };
}

const loadTeammate = () => load({
	PI_SIMPLE_TEAM_CHILD: "1", PI_SIMPLE_TEAM_CALLBACK_URL: "http://127.0.0.1:9/callback", PI_SIMPLE_TEAM_CALLBACK_TOKEN: "unused", PI_SIMPLE_TEAM_TEAM: "demo-id", PI_SIMPLE_TEAM_TEAM_NAME: "demo",
	PI_SIMPLE_TEAM_MEMBER: "builder", PI_SIMPLE_TEAM_PROCESS: "test-process", PI_SIMPLE_TEAM_PARTICIPANTS: '["main","builder","reviewer"]', PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS: "0",
});

const builder = { name: "builder", model: "faux/faux-model", thinking: "high", contextPercent: 12, live: true, active: false };
const team = { teamName: "demo", teamId: "demo-id" };
/** main's saved calls: their arguments and result details. */
const savedCalls: Record<string, { args: object; details: object; header: RegExp }> = {
	team_spawn: { args: { teamName: "demo", commonPrompt: "Work together.", teammates: [{ name: "builder", systemPrompt: "Build it." }] }, details: { ...team, teammates: [{ ...builder, systemPrompt: "Build it." }] }, header: /^● Team Spawn demo · 1 teammate$/ },
	team_list: { args: {}, details: { teams: [{ ...team, state: "active", teammates: [builder], updatedAt: "2026-12-23T07:00:00.000Z" }] }, header: /^● Team List · 1 team/ },
	team_resume: { args: { team: "demo" }, details: { ...team, teammates: [{ ...builder, contextRestored: true }] }, header: /^● Team Resume demo · 1 resumed$/ },
	team_add_teammates: { args: { team: "demo", teammates: [{ name: "builder", systemPrompt: "Build it." }] }, details: { ...team, addedTeammates: [{ ...builder, systemPrompt: "Build it." }], status: { main: {}, builder: {} } }, header: /^● Team Add demo/ },
	team_update_teammates: { args: { team: "demo", teammates: [{ teammate: "builder" }] }, details: { ...team, teammates: [{ ...builder, held: false }] }, header: /^● Team Update demo · 1 updated$/ },
	team_reload_teammates: { args: { team: "demo", teammates: ["builder"] }, details: { ...team, teammates: [{ name: "builder", active: false, interrupted: false, contextRestored: true }] }, header: /^● Team Reload demo · 1 reloaded$/ },
	team_remove_teammates: { args: { team: "demo", teammates: ["builder"] }, details: { ...team, removed: [builder] }, header: /^● Team Remove demo/ },
	team_log: { args: { team: "demo" }, details: { teams: [{ ...team, roster: ["builder"], entries: [], totalMatched: 0 }] }, header: /^● Team Log demo/ },
	team_shutdown: { args: { team: "demo" }, details: { ...team, teammates: [builder] }, header: /^● Team Shutdown demo/ },
};

/** Pi's own row for a saved call. */
function savedRow(renderers: ToolRenderers | undefined, toolName: string, args: object, details: object, expanded: boolean): string[] {
	const row = new ToolExecutionComponent(toolName, "saved-call", args, undefined, renderers, { requestRender() {} } as TUI, "/tmp");
	row.updateResult({ content: [{ type: "text", text: JSON.stringify(details) }], details, isError: false });
	row.setExpanded(expanded);
	return row.render(100).map((line) => stripVTControlCharacters(line).trimEnd());
}

test("a teammate that cannot start teams draws main's saved Team rows as main does, and gets none of main's tools", () => {
	const main = load();
	const teammate = loadTeammate();
	assert.deepEqual([...teammate.tools.keys()].sort(), ["get_context_window_usage", "send_main_message", "team_send_message", "team_status"]);
	for (const [toolName, { args, details, header }] of Object.entries(savedCalls)) {
		for (const expanded of [false, true]) {
			const row = savedRow(teammate.resolve(toolName), toolName, args, details, expanded);
			assert.match(row[1]!, header, `${toolName}, ${expanded ? "expanded" : "collapsed"}`);
			assert.deepEqual(row, savedRow(main.resolve(toolName), toolName, args, details, expanded));
		}
	}
	for (const [name, tool] of teammate.tools) assert.equal(teammate.resolve(name), tool, `${name} keeps the teammate's own renderers`);
	assert.equal(teammate.resolve("another_tool"), undefined);
});

test("a teammate draws the reattach notice it inherited from main as main does", () => {
	const message: CustomMessage = { role: "custom", customType: "pi-simple-team-reattached", content: composeReattachmentMessage([{ ...team, reattached: ["builder", "reviewer"], working: ["builder"], inPanes: [] }]), display: true, timestamp: 0 };
	const draw = ({ messageRenderers }: ReturnType<typeof load>): string[] => new CustomMessageComponent(message, messageRenderers.get(message.customType)).render(100).map((line) => stripVTControlCharacters(line).trimEnd());
	assert.deepEqual(draw(loadTeammate()), ["", "● Team Reattached · demo builder, reviewer · 1 was working · ctrl+o to read"]);
	assert.deepEqual(draw(loadTeammate()), draw(load()));
});

test("a teammate's session opened on its own draws send_main_message as the teammate did, without the tool", () => {
	const alone = load();
	const args = { message: "First line.\nSecond line." };
	assert.equal(alone.tools.has("send_main_message"), false);
	for (const expanded of [false, true]) {
		const row = savedRow(alone.resolve("send_main_message"), "send_main_message", args, { published: true }, expanded);
		assert.match(row[1]!, /^● Team Send → main/);
		assert.deepEqual(row, savedRow(loadTeammate().resolve("send_main_message"), "send_main_message", args, { published: true }, expanded));
	}
});

test("offered rows name models as main's rows do, from the session's model registry", () => {
	const handlers: Array<(event: object, context: object) => void> = [];
	let resolver: Resolver | undefined;
	offerTeamRows({
		on: (event: string, handler: (typeof handlers)[number]) => event === "session_start" && handlers.push(handler),
		registerMessageRenderer: () => undefined,
		registerToolRenderer: (registered: Resolver) => { resolver = registered; },
	} as unknown as ExtensionAPI, ["main", "builder"]);
	const { args, details } = savedCalls.team_list!;
	const draw = (): string => savedRow(resolver!("team_list", () => undefined), "team_list", args, details, true).join("\n");
	try {
		assert.match(draw(), /faux\/faux-model/);
		for (const handler of handlers) handler({}, { modelRegistry: { find: () => ({ name: "Faux Model" }) } });
		assert.match(draw(), /Faux Model/);
	} finally {
		useModelNames({ find: () => undefined });
	}
});
