import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";

import { describe, setSystemTime, test } from "bun:test";
import { initTheme, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, visibleWidth, type Component, type OverlayOptions, type TUI } from "@earendil-works/pi-tui";

import teamExtension from "../index.ts";
import { glyphs } from "../render-support/glyphs.ts";
import { composeTeamBriefing } from "../team-briefing.ts";
import { openTeamOverview, type TeamSnapshot } from "../team-ui.ts";
import { appendTeamLog, timeOfDay, type TeamLogEntry } from "../teamlog.ts";
import { piModelRegistry } from "./model-registry.ts";

type JsonRecord = Record<string, unknown>;
type EventHandler = (event: JsonRecord, context: ExtensionContext) => Promise<unknown> | unknown;
type ToolResult = { content: Array<{ type: string; text: string }>; details?: JsonRecord };
type RegisteredTool = {
	name: string;
	execute: (toolCallId: string, params: JsonRecord, signal: AbortSignal, onUpdate: undefined, context: ExtensionContext) => Promise<ToolResult>;
};
type RegisteredCommand = {
	handler: (args: string, context: ExtensionCommandContext) => Promise<void> | void;
};
type OverlaySettings = { overlay?: boolean; overlayOptions?: OverlayOptions };
type OverlayDriver = (component: Component, settings: OverlaySettings) => void;

const identityTheme = {
	bold: (text: string) => text,
	bg: (_token: string, text: string) => text,
	fg: (_token: string, text: string) => text,
};
const boldTheme = {
	...identityTheme,
	bold: (text: string): string => `\x1b[1m${text}\x1b[22m`,
};
const accentTheme = {
	...identityTheme,
	fg: (token: string, text: string): string => token === "borderAccent" ? `\x1b[34m${text}\x1b[39m` : text,
};

function accentHeading(widget: string): RegExp {
	return new RegExp(`\\x1b\\[34m╭─ \\x1b\\[39m${widget} ·`);
}

class TeamCommandHost {
	readonly commands = new Map<string, RegisteredCommand>();
	readonly tools = new Map<string, RegisteredTool>();
	readonly shutdownHandlers: EventHandler[] = [];
	readonly notifications: string[] = [];
	readonly context: ExtensionCommandContext;
	private overlayDriver?: OverlayDriver;

	constructor(rows = 40, modelRegistry: Pick<ModelRegistry, "getAvailable" | "find"> = { getAvailable: () => [], find: () => undefined }, theme = identityTheme) {
		const tui = {
			terminal: { rows },
			requestRender: () => undefined,
		} as unknown as TUI;
		const ui = {
			theme,
			notify: (message: string) => this.notifications.push(message),
			setWidget: () => undefined,
			custom: async (
				factory: (tui: TUI, theme: typeof identityTheme, keybindings: unknown, done: (value: unknown) => void) => Component,
				settings: OverlaySettings,
			): Promise<unknown> =>
				new Promise((resolve, reject) => {
					const component = factory(tui, theme, {}, resolve);
					try {
						assert.ok(this.overlayDriver, "Expected the test to provide an overlay driver.");
						this.overlayDriver(component, settings);
					} catch (error) {
						(component as Component & { dispose?: () => void }).dispose?.();
						reject(error);
					}
				}),
		};
		this.context = {
			mode: "tui",
			hasUI: true,
			ui,
			scopedModels: [],
			modelRegistry,
			sessionManager: { getSessionFile: () => "/tmp/pi-simple-team-test-session.jsonl", getSessionId: () => "team-command-test-session", getEntries: () => [] },
		} as unknown as ExtensionCommandContext;

		const api = {
			on: (event: string, handler: EventHandler) => {
				if (event === "session_shutdown") this.shutdownHandlers.push(handler);
				if (event === "session_start") handler({ reason: "startup" }, this.context);
			},
			registerCommand: (name: string, command: RegisteredCommand) => this.commands.set(name, command),
			getCommands: () => [],
			registerToolRenderer: () => undefined,
			registerMessageRenderer: () => undefined,
			events: { on: () => () => undefined, emit: () => undefined },
			registerTool: (tool: RegisteredTool) => this.tools.set(tool.name, tool),
			sendMessage: () => undefined,
		} as unknown as ExtensionAPI;
		teamExtension(api);
	}

	async spawnEmptyTeam(name: string): Promise<void> {
		const tool = this.tools.get("team_spawn");
		assert.ok(tool, "Expected team_spawn to be registered.");
		await tool.execute(
			"test-call",
			{ teamName: name, startIdle: true, commonPrompt: "Team command test.", teammates: [] },
			new AbortController().signal,
			undefined,
			this.context,
		);
	}

	async openTeam(driver: OverlayDriver): Promise<void> {
		const command = this.commands.get("team");
		assert.ok(command, "Expected /team to be registered.");
		this.overlayDriver = driver;
		await command.handler("", this.context);
	}

	async openSnapshots(source: () => readonly TeamSnapshot[], driver: OverlayDriver): Promise<void> {
		this.overlayDriver = driver;
		await openTeamOverview(this.context, source);
	}

	async shutdown(): Promise<void> {
		for (const handler of this.shutdownHandlers) await handler({ reason: "quit" }, this.context);
	}
}

/** Today's local clock time as an ISO timestamp, so a status row shows it without a date. */
function todayAt(hours: number, minutes: number): string {
	const date = new Date();
	date.setHours(hours, minutes, 0, 0);
	return date.toISOString();
}

function close(component: Component): void {
	component.handleInput?.("\u001b");
}

function assertLargeCenteredOverlay(settings: OverlaySettings): void {
	assert.deepEqual(settings, {
		overlay: true,
		overlayOptions: { anchor: "center", width: "90%", maxHeight: "90%" },
	});
}

function logEntry(overrides: Partial<TeamLogEntry> & Pick<TeamLogEntry, "sequence" | "kind">): TeamLogEntry {
	return {
		timestamp: "August 12, 10:00:00",
		epochMilliseconds: 1_786_531_200_000 + overrides.sequence * 1_000,
		team: "live-team-command-test",
		teammate: "reviewer",
		direction: "runtime",
		summary: `event ${overrides.sequence}`,
		...overrides,
	};
}

function liveSnapshot(log: TeamLogEntry[], statusPhrase = "Standing by"): TeamSnapshot {
	return {
		name: "live-team-command-test",
		created: "August 12, 09:59:00",
		roster: ["reviewer"],
		statuses: {
			main: { word: "waiting", phrase: "Watching the team", updated: "August 12, 10:00:00" },
			reviewer: { word: "working", phrase: statusPhrase, updated: "August 12, 10:00:01" },
		},
		teammates: { reviewer: { name: "reviewer", live: true, model: "openai-codex/gpt-6-luna", thinking: "high", contextPercent: 42 } },
		dossiers: { reviewer: { brief: "Review the change.", sessionId: "session-reviewer", firstLogSequence: 1 } },
		log,
	};
}

function codeModeRun(sequence: number, texts: string[], isError = false): TeamLogEntry[] {
	const tool = { toolCallId: `code-${sequence}`, toolName: "codemode" };
	return [
		logEntry({ sequence, kind: "tool_start", details: { ...tool, args: { code: "// summarize the order fixtures" } } }),
		logEntry({
			sequence: sequence + 1,
			kind: "tool_end",
			details: { ...tool, isError, result: { content: texts.map((text) => ({ type: "text", text })) } },
		}),
	];
}

function openZoomedLog(component: Component): void {
	component.render(100);
	component.handleInput?.("\u001b[B");
	component.handleInput?.("\r");
}

const zoomTheme = {
	...boldTheme,
	fg: (token: string, text: string): string => token === "accent" ? `\x1b[38;5;75m${text}\x1b[39m` : text,
};
const selectionBar = `\x1b[38;5;75m${glyphs().codeBar}\x1b[39m`;
const up = "\u001b[A";
const down = "\u001b[B";
const enter = "\r";

function expectSelected(rendered: string, pattern: RegExp): void {
	const marked = rendered.split("\n").filter((line) => line.includes(selectionBar)).join("\n");
	assert.match(stripVTControlCharacters(marked), pattern, `Expected a selected row matching ${pattern}. Got:\n${rendered}`);
}

async function withZoom(source: () => TeamSnapshot, drive: OverlayDriver, rows = 26, theme = zoomTheme): Promise<void> {
	initTheme("dark");
	const host = new TeamCommandHost(rows, undefined, theme);
	try {
		await host.openSnapshots(() => [source()], (component, settings) => {
			drive(component, settings);
			close(component);
			close(component);
		});
	} finally {
		await host.shutdown();
	}
}

describe("/team zoom selection and disclosure", () => {
	const updates = (length: number, first = 1): TeamLogEntry[] => Array.from({ length }, (_, index) =>
		logEntry({ sequence: index + first, kind: "status", details: { word: "working", phrase: `update ${index + first}` } }));

	test("selects the newest event even when it isn't Code Mode", async () => {
		await withZoom(() => liveSnapshot(updates(5)), (component) => {
			openZoomedLog(component);
			expectSelected(component.render(100).join("\n"), /#5 .*update 5/);
		});
	});

	test("Up and Down walk all rows and keep the selection visible at both ends", async () => {
		await withZoom(() => liveSnapshot(updates(40)), (component) => {
			openZoomedLog(component);
			for (const key of [up, down]) {
				for (let index = 0; index < 41; index++) {
					component.handleInput?.(key);
					const sequence = key === up ? Math.max(1, 39 - index) : Math.min(40, 2 + index);
					expectSelected(component.render(100).join("\n"), new RegExp(`#${sequence} `));
				}
			}
		});
	});

	test("follows new rows from the newest selection but pins an older selection by sequence", async () => {
		const entries = updates(1000);
		await withZoom(() => liveSnapshot(entries), (component) => {
			openZoomedLog(component);
			const render = (): string => component.render(100).join("\n");
			const append = (sequence: number): void => { entries.shift(); entries.push(...updates(1, sequence)); };
			render();
			append(1001);
			expectSelected(render(), /#1001 /);
			component.handleInput?.(up);
			append(1002);
			append(1003);
			expectSelected(render(), /#1000 /);
		});
	});

	test("when the selected row is evicted, selects the oldest surviving row without reopening it", async () => {
		const retained = { log: updates(1000), nextLogSequence: 1001 };
		await withZoom(() => liveSnapshot(retained.log), (component) => {
			openZoomedLog(component);
			component.handleInput?.(up);
			expectSelected(component.render(100).join("\n"), /#999 /);
			component.handleInput?.(enter);
			assert.equal(component.render(100).join("\n").match(/update 999/g)?.length, 2);
			for (let sequence = 1001; sequence <= 1999; sequence++) {
				appendTeamLog(retained, { team: "live-team-command-test", kind: "error", summary: `new event ${sequence}` });
			}
			assert.equal(retained.log.length, 1000);
			const visible = component.render(100).join("\n");
			expectSelected(visible, /#1000 /);
			assert.equal(visible.match(/update 1000/g)?.length, 1, "The evicted row's expansion cannot move to its successor.");
		});
	});

	test("reveals both previews when Enter opens the newest call at the bottom of a full viewport", async () => {
		const [start, end] = codeModeRun(61, [Array.from({ length: 20 }, (_, index) => `output-${index}`).join("\n")]);
		start!.details!.args = { code: Array.from({ length: 20 }, (_, index) => `// input-${index}`).join("\n") };
		const snapshot = liveSnapshot([...updates(60), start!, end!]);
		await withZoom(() => snapshot, (component) => {
			openZoomedLog(component);
			const frame = (): string => component.render(100).join("\n");
			expectSelected(frame(), /#61 /);
			component.handleInput?.(enter);
			const opened = frame();
			expectSelected(opened, / input {2}\/\/ input-0/);
			assert.match(stripVTControlCharacters(opened), /#61 [\s\S]* input {2}\/\/ input-0[\s\S]*input-19[\s\S]* output {2}output-0[\s\S]*output-19/);
		}, 30);
	});

	test("counts a long single line's hidden display lines against all of its display lines", async () => {
		const [start, end] = codeModeRun(1, ["short output"]);
		start!.details!.args = { code: "X".repeat(1000) };
		const snapshot = liveSnapshot([start!, end!]);
		await withZoom(() => snapshot, (component) => {
			openZoomedLog(component);
			component.handleInput?.(enter);
			const opened = stripVTControlCharacters(component.render(109).join("\n"));
			const xRows = opened.split("\n").filter((line) => /X{10}/.test(line) && !line.includes("codemode"));
			assert.equal(xRows.length, 4, "A long section keeps two display lines at each end.");
			const shown = xRows[0]!.match(/X+/)![0].length;
			const total = Math.ceil(1000 / shown);
			assert.match(opened, new RegExp(`⋯ ${total - 4} of ${total} lines hidden · Enter shows all`));
			assert.match(opened, / output {2}short output/);
			assert.doesNotMatch(opened, /\d+ lines?\s*│/, "Fully shown sections carry no count.");
		});
	});

	test("refreshes Log relative times at the row's own age boundary without a new event", async () => {
		const timestamp = Date.parse("2026-12-03T09:10:20Z");
		const snapshot = liveSnapshot([logEntry({ sequence: 1, kind: "stderr", summary: "age probe", epochMilliseconds: timestamp })]);
		setSystemTime(new Date(timestamp + 59_999));
		try {
			await withZoom(() => snapshot, (component) => {
				openZoomedLog(component);
				const frame = (): string => stripVTControlCharacters(component.render(100).join("\n"));
				assert.match(frame(), /#1 now /);
				setSystemTime(new Date(timestamp + 60_000));
				assert.match(frame(), /#1 1m /, "The time label must turn over within the same wall-clock minute.");
			});
		} finally {
			setSystemTime();
		}
	});

	test("Enter opens both previews with Input selected; Enter shows the hidden middle inline", async () => {
		const [start, end] = codeModeRun(1, ["Script failed", "Error: refund ledger missing for order 1042"], true);
		start!.details!.args = { code: Array.from({ length: 12 }, (_, index) => `// script-line-${String(index + 1).padStart(2, "0")}`).join("\n") };
		await withZoom(() => liveSnapshot([start!, end!]), (component) => {
			openZoomedLog(component);
			const frame = (): string => component.render(100).join("\n");
			frame();
			component.handleInput?.(enter);
			const opened = frame();
			expectSelected(opened, / input {2}/);
			assert.match(opened, /script-line-01[\s\S]*⋯ 8 of 12 lines hidden · Enter shows all[\s\S]*script-line-12/);
			assert.doesNotMatch(opened, /script-line-06/);
			assert.match(opened, / output {2}[^\n]*Failed[\s\S]*refund ledger missing/, "The old viewer's partial failure text remains readable.");
			component.handleInput?.(enter);
			assert.match(frame(), /script-line-06/);
			component.handleInput?.(enter);
			assert.doesNotMatch(frame(), /script-line-06/);
		});
	});

	test("walks header → Input → Output → next header and pairs reused call IDs by teammate", async () => {
		const [firstStart, firstEnd] = codeModeRun(1, ["reviewer's retained result"]);
		const [secondStart, secondEnd] = codeModeRun(1, ["builder's retained result"]);
		const entries = [firstStart!, { ...secondStart!, sequence: 2, teammate: "builder" },
			{ ...firstEnd!, sequence: 3 }, { ...secondEnd!, sequence: 4, teammate: "builder" }];
		await withZoom(() => liveSnapshot(entries), (component) => {
			openZoomedLog(component);
			const frame = (): string => component.render(110).join("\n");
			frame();
			for (const [key, expected] of [
				[up, /#1 /], [enter, / input {2}/], [down, / output {2}/], [down, /#2 /],
				[up, / output {2}/], [down, /#2 /],
			] as const) {
				component.handleInput?.(key);
				expectSelected(frame(), expected);
			}
			assert.match(frame(), /reviewer's retained result/);
			assert.doesNotMatch(frame(), /builder's retained result/);
			component.handleInput?.(enter);
			assert.match(frame(), /reviewer's retained result[\s\S]*builder's retained result/, "Opening a second call keeps the first open.");
			for (const [key, expected] of [
				[down, / output {2}/], [up, / input {2}/], [up, /#2 /], [up, / output {2}/], [up, / input {2}/], [up, /#1 /],
			] as const) {
				component.handleInput?.(key);
				expectSelected(frame(), expected);
			}
			component.handleInput?.(enter);
			assert.doesNotMatch(frame(), /reviewer's retained result/, "Enter on an open call's header collapses only that call.");
			assert.match(frame(), /builder's retained result/);
			close(component);
			component.handleInput?.(enter);
			expectSelected(frame(), /#2 /);
			assert.doesNotMatch(frame(), /retained result/, "Reopening the zoom clears both open calls.");
		});
	});

	test("distinguishes pending, evicted input, image, empty text and Pi's own truncation", async () => {
		const [pending] = codeModeRun(4, []);
		const end = (sequence: number, content: unknown[], details = {}) => logEntry({
			sequence, kind: "tool_end",
			details: { toolCallId: "trimmed-start", toolName: "codemode", result: { content, details } },
		});
		const entries = [end(1, [{ type: "image", data: "aW1hZ2U=" }]), end(2, [{ type: "text", text: "" }]),
			end(3, [{ type: "text", text: "retained excerpt" }], { truncation: { truncated: true }, fullOutputPath: "/tmp/stale.txt" }), pending!];
		await withZoom(() => liveSnapshot(entries), (component) => {
			openZoomedLog(component);
			const frame = (): string => component.render(110).join("\n");
			frame();
			for (const pattern of [/ output {2}Pending/, / output {2}Pi truncated output/, / output {2}Empty output/, / output {2}Image output \(1\)/]) {
				component.handleInput?.(enter);
				assert.match(frame(), pattern);
				component.handleInput?.(up);
				component.handleInput?.(enter);
				frame();
				component.handleInput?.(up);
				frame();
			}
			component.handleInput?.(enter);
			assert.match(frame(), / input {2}Not retained/);
			assert.doesNotMatch(frame(), /aW1hZ2U=/);
		});
	});

	test("expands retained runtime details literally without passing through terminal controls", async () => {
		const entry = logEntry({ sequence: 1, kind: "error", summary: "Tool process failed",
			details: { error: "\x1b[31m**literal diagnostic**\x1b[39m\nRetained last line" } });
		await withZoom(() => liveSnapshot([entry]), (component) => {
			openZoomedLog(component);
			assert.doesNotMatch(component.render(100).join("\n"), /literal diagnostic/);
			component.handleInput?.(enter);
			const visible = component.render(100).join("\n");
			assert.match(visible, /\*\*literal diagnostic\*\*[\s\S]*Retained last line/);
			assert.doesNotMatch(visible, /\x1b\[31m/);
		});
	});

	test("Messages opens full Markdown on the selected row, with literal fenced code and the same selection on collapse", async () => {
		initTheme("dark");
		const text = `**A complete sentence** ${"omitted ".repeat(18)} tail\n\n`
			+ ["```text", "**literal**", "```"].join("\n");
		await withZoom(() => liveSnapshot([logEntry({ sequence: 1, kind: "main_message", details: { message: text } })]), (component) => {
			component.render(90);
			component.handleInput?.(enter);
			const frame = (): string => component.render(90).join("\n");
			const preview = frame();
			component.handleInput?.(enter);
			const full = frame();
			expectSelected(full, /reviewer/);
			assert.match(full, /\x1b\[1mA complete sentence\x1b\[(?:0|22)m/);
			assert.match(full, /\*\*literal\*\*/);
			assert.doesNotMatch(stripVTControlCharacters(full.split("\n").filter((line) => line.includes(selectionBar)).join("\n")), /…/);
			component.handleInput?.(enter);
			assert.equal(frame(), preview);
		});
	});

	test("Messages follows the newest entry, scrolls with Up, then holds the pinned selection", async () => {
		const message = (sequence: number): TeamLogEntry => logEntry({
			sequence, kind: "main_message", details: { message: `notice ${sequence}` }, teammate: `sender-${sequence}`,
		});
		const entries = Array.from({ length: 40 }, (_, index) => message(index + 1));
		await withZoom(() => liveSnapshot(entries), (component) => {
			component.render(100);
			component.handleInput?.(enter);
			const frame = (): string => component.render(100).join("\n");
			frame();
			entries.push(message(41));
			expectSelected(frame(), /sender-41\b/);
			for (let index = 0; index < 12; index++) {
				component.handleInput?.(up);
				frame();
			}
			assert.doesNotMatch(frame(), /notice 41/);
			entries.push(message(42));
			expectSelected(frame(), /sender-29\b/);
		});
	});
});

describe("/team zoom expanded calls (issues 74 and 75)", () => {
	const ruleSgr = "\x1b[38;5;240m";
	const ruleTheme = { ...zoomTheme, fg: (token: string, text: string): string => token === "borderMuted" ? `${ruleSgr}${text}\x1b[39m` : zoomTheme.fg(token, text) };
	const script = (name: string): string => Array.from({ length: 12 }, (_, index) => `// ${name}-line-${String(index + 1).padStart(2, "0")}`).join("\n");
	const recentCall = (sequence: number, code: string, output: string, teammate = "reviewer"): TeamLogEntry[] =>
		codeModeRun(sequence, [output]).map((entry, index) => ({
			...entry, teammate, epochMilliseconds: Date.now() - 90_000, details: index === 0 ? { ...entry.details, args: { code } } : entry.details,
		}));
	const plain = (lines: string[]): string[] => lines.map((line) => stripVTControlCharacters(line));

	test("keeps two calls open, toggles each one's sections independently, and collapsing one leaves the other open", async () => {
		const entries = [...recentCall(1, script("alpha"), "alpha result"), ...recentCall(3, script("beta"), "beta result", "builder")];
		await withZoom(() => liveSnapshot(entries), (component) => {
			openZoomedLog(component);
			const frame = (): string => component.render(110).join("\n");
			frame();
			component.handleInput?.(enter);
			component.handleInput?.(up);
			component.handleInput?.(up);
			component.handleInput?.(up);
			expectSelected(frame(), /#1 /);
			component.handleInput?.(enter);
			const both = stripVTControlCharacters(frame());
			assert.match(both, /alpha-line-01[\s\S]*⋯ 8 of 12 lines hidden[\s\S]*alpha result[\s\S]*beta-line-01[\s\S]*⋯ 8 of 12 lines hidden[\s\S]*beta result/);
			for (const [key, expected] of [
				[down, / output {2}alpha result/], [down, /#3 /], [down, / input {2}\/\/ beta-line-01/], [down, / output {2}beta result/],
				[up, / input {2}\/\/ beta-line-01/],
			] as const) {
				component.handleInput?.(key);
				expectSelected(frame(), expected);
			}
			component.handleInput?.(enter);
			const betaFull = stripVTControlCharacters(frame());
			assert.match(betaFull, /beta-line-06/, "Enter shows all of the selected section.");
			assert.doesNotMatch(betaFull, /alpha-line-06/, "The other call's section stays folded.");
			assert.equal(betaFull.match(/lines hidden/g)?.length, 1, "A fully shown section carries no count.");
			for (let index = 0; index < 5; index++) component.handleInput?.(up);
			expectSelected(frame(), /#1 /);
			component.handleInput?.(enter);
			const collapsed = stripVTControlCharacters(frame());
			assert.doesNotMatch(collapsed, /input {2}\/\/ alpha-line-01|alpha result/);
			assert.match(collapsed, /beta-line-01[\s\S]*beta-line-06[\s\S]*beta result/, "Collapsing one call keeps the other open and fully shown.");
		}, 60);
	});

	test("rules start at the teammate-name column above Input and between Input and Output, and one blank row follows the call", async () => {
		const entries = [...recentCall(1, "// first\n// second", "done"), ...recentCall(3, "// next", "next done", "builder")];
		await withZoom(() => liveSnapshot(entries), (component) => {
			openZoomedLog(component);
			component.render(110);
			component.handleInput?.(up);
			component.handleInput?.(enter);
			const styled = component.render(110);
			const rows = plain(styled);
			const header = rows.findIndex((row) => row.includes("#1 "));
			const actor = rows[header]!.indexOf("reviewer");
			const isRule = (index: number): boolean => /^[│ ]*$/.test(rows[index]!.slice(0, actor))
				&& /^─{20,}/.test(rows[index]!.slice(actor)) && styled[index]!.includes(`${ruleSgr}─`);
			assert.ok(isRule(header + 1), `Expected a rule from column ${actor} above Input. Got:\n${rows.join("\n")}`);
			assert.equal(rows[header + 2]!.slice(actor - "input".length, actor + 2), "input  ");
			assert.equal(rows[header + 2]!.slice(actor + 2, actor + 10), "// first");
			assert.equal(rows[header + 3]!.slice(actor + 2, actor + 11), "// second");
			assert.ok(isRule(header + 4), "Expected a rule between Input and Output.");
			assert.equal(rows[header + 5]!.slice(actor - "output".length, actor + 6), "output  done");
			assert.match(rows[header + 6]!, /^[│ ]*$/, "One blank row follows the open call.");
			assert.match(rows[header + 7]!, /#3 /);
		}, 40, ruleTheme);
	});

	for (const sequence of [9, 1234]) {
		test(`lays out #${sequence}'s margin labels without overlapping the focus bar or the content`, async () => {
			await withZoom(() => liveSnapshot(recentCall(sequence, "// probe input", "probe output")), (component) => {
				openZoomedLog(component);
				component.render(100);
				component.handleInput?.(enter);
				component.handleInput?.(down);
				const rows = plain(component.render(100));
				const header = rows.findIndex((row) => row.includes(`#${sequence} 1m `));
				assert.ok(header >= 0, `Expected a short-time header for #${sequence}. Got:\n${rows.join("\n")}`);
				const actor = rows[header]!.indexOf("reviewer");
				const bar = rows[header]!.indexOf(`#${sequence}`) - 2;
				for (const [index, label, content] of [[header + 2, "input", "// probe input"], [header + 4, "output", "probe output"]] as const) {
					const row = rows[index]!;
					assert.equal(row.slice(actor - label.length, actor + 2 + content.length), `${label}  ${content}`, `Row ${index}:\n${rows.join("\n")}`);
					assert.match(row.slice(bar + 1, actor - label.length), /^ +$/, "The label leaves the focus-bar column and a space before it.");
				}
				assert.equal(rows[header + 4]![bar], glyphs().codeBar, "The focus bar marks the selected Output.");
			});
		});
	}
});

describe("/team zoomed Status (issue 73)", () => {
	const now = Date.parse("2026-12-03T14:00:00Z");
	const minutesAgo = (minutes: number): number => now - minutes * 60_000;
	const event = (minutes: number, teammate: string, kind: TeamLogEntry["kind"], details: Record<string, unknown> = {}): TeamLogEntry =>
		logEntry({ sequence: 0, kind, teammate, details, epochMilliseconds: minutesAgo(minutes), timestamp: new Date(minutesAgo(minutes)).toISOString() });
	/** A message as the log records it. To a teammate: published, then delivered, then accepted by its process. */
	const send = (minutes: number, from: string, to: string, message: string, steps = 3): TeamLogEntry[] => to === "main" ? [event(minutes, from, "main_message", { message })]
		: [event(minutes, to, "send", { from, to, message }), event(minutes, to, "deliver", { from, to }), event(minutes, to, "ack")].slice(0, steps).map((entry) => ({ ...entry, summary: message }));
	const call = (minutes: number, teammate: string, id: string, command: string, outcome?: "ok" | "failed"): TeamLogEntry[] => [
		event(minutes, teammate, "tool_start", { toolCallId: id, toolName: "bash", args: { command } }),
		...(outcome ? [event(minutes, teammate, "tool_end", { toolCallId: id, toolName: "bash", isError: outcome === "failed", result: { content: [] } })] : []),
	];

	function team(roster: string[], entries: TeamLogEntry[], overrides: Partial<TeamSnapshot> = {}): TeamSnapshot {
		const each = <Value>(value: (name: string) => Value): Record<string, Value> => Object.fromEntries(roster.map((name) => [name, value(name)]));
		return {
			name: "zoomed", created: new Date(minutesAgo(90)).toISOString(), roster,
			statuses: { ...each((name) => ({ word: "reading", phrase: `${name} says hello`, updated: new Date(minutesAgo(9)).toISOString() })), main: { word: "available", phrase: "Main agent", updated: new Date(minutesAgo(90)).toISOString() } },
			teammates: each((name) => ({ name, live: true, model: "fake/model", thinking: "high", contextPercent: 42 })),
			dossiers: each((name) => ({ brief: `Brief of ${name}.`, sessionId: `session-${name}`, workChangedAt: minutesAgo(25), firstLogSequence: 1 })),
			log: entries.map((entry, index) => ({ ...entry, sequence: index + 1 })),
			...overrides,
		};
	}

	async function withStatus(source: () => TeamSnapshot, drive: (tools: { frame: () => string; press: (...keys: string[]) => void; component: Component }) => void, rows = 44): Promise<void> {
		setSystemTime(new Date(now));
		try {
			await withZoom(source, (component) => {
				const frame = (): string => component.render(100).join("\n");
				const press = (...keys: string[]): void => { for (const key of keys) { frame(); component.handleInput?.(key); } };
				press(up, enter);
				drive({ frame, press, component });
			}, rows);
		} finally {
			setSystemTime();
		}
	}
	const plain = stripVTControlCharacters;
	const lineWith = (frame: string, text: string): string => {
		const line = frame.split("\n").find((candidate) => plain(candidate).includes(text));
		assert.ok(line, `Expected a line with ${JSON.stringify(text)}. Got:\n${plain(frame)}`);
		return line;
	};

	test("shows every teammate closed, from the first, and Enter opens the selected one below its row", async () => {
		const roster = Array.from({ length: 7 }, (_, index) => `mate-${index + 1}`);
		await withStatus(() => team(roster, [...call(5, "mate-2", "a", "npm test", "failed"), ...send(4, "mate-2", "main", "Tests\n\nfail"), ...send(3, "main", "mate-2", "Fix them")]), ({ frame, press }) => {
			for (const name of roster) assert.match(plain(frame()), new RegExp(`${name} says hello`));
			assert.doesNotMatch(plain(frame()), /Main agent|Brief of/, "Main is not a teammate, and a team of several starts closed.");
			expectSelected(frame(), /mate-1 /);
			press(down, enter);
			assert.match(plain(frame()), /mate-2 says hello[\s\S]*last {2}bash · npm test[\s\S]*calls {2}1 · 1 failed[\s\S]*sent {2}Tests fail +4m[\s\S]*received {2}Fix them +3m[\s\S]*brief {2}Brief of mate-2\.[\s\S]*session {2}session-mate-2[\s\S]*mate-3 says hello/);
			expectSelected(frame(), /mate-2 /);
			press(enter);
			assert.doesNotMatch(plain(frame()), /Brief of/, "Enter on an open teammate closes it.");
		});
	});

	test("labels end under the name and every text starts under the status word", async () => {
		await withStatus(() => team(["a-long-teammate-name"], [...send(4, "a-long-teammate-name", "main", "Half done")]), ({ frame }) => {
			const rows = plain(frame()).split("\n");
			const column = rows.find((row) => row.includes("reading"))!.indexOf("reading");
			for (const [label, text] of [["", "a-long-teammate-name says hello"], ["sent", "Half done"], ["brief", "Brief of"], ["session", "session-a"]] as const) {
				const row = rows.find((candidate) => candidate.includes(`${label}  ${text}`));
				assert.equal(row?.indexOf(text), column, `${label || "phrase"}:\n${rows.join("\n")}`);
			}
		});
	});

	test("a team of one opens by itself, and stays closed once Enter closes it", async () => {
		await withStatus(() => team(["solo"], []), ({ frame, press }) => {
			assert.match(plain(frame()), /Brief of solo\./);
			press(enter);
			assert.doesNotMatch(plain(frame()), /Brief of solo\./);
		});
	});

	test("shows the running call and the pulse while a teammate works, then its last call and idle time", async () => {
		const working = { working: { names: ["solo"], pulse: "●••" } };
		await withStatus(() => team(["solo"], [...call(6, "solo", "a", "first", "ok"), ...call(4, "solo", "b", "second"), ...call(3, "solo", "c", "third", "ok")], working), ({ frame }) => {
			assert.match(plain(frame()), /now {2}bash · second +4m/, "The call still running, not the latest one that ended.");
			assert.match(plain(lineWith(frame(), "42% context")), /●•• 25m/);
		});
		await withStatus(() => team(["solo"], [...call(4, "solo", "b", "second"), event(2, "solo", "agent_settled")]), ({ frame }) => {
			assert.match(plain(frame()), /last {2}bash · second +4m/);
			assert.match(plain(lineWith(frame(), "42% context")), /idle 25m/);
		});
		const stopped = team(["solo"], []);
		stopped.teammates.solo!.live = false;
		await withStatus(() => stopped, ({ frame }) => {
			assert.match(plain(lineWith(frame(), "42% context")), /high +│/, "A stopped teammate neither works nor idles.");
		});
	});

	test("counts a message as received once the teammate's process accepted it", async () => {
		const entries = [...send(9, "main", "solo", "Accepted"), ...send(8, "main", "solo", "Refused", 2), ...send(7, "main", "solo", "Still waiting", 1)];
		await withStatus(() => team(["solo"], entries), ({ frame }) => {
			assert.match(plain(frame()), /received {2}Accepted +9m/);
		});
		const [first, second] = [send(9, "main", "solo", "First"), send(9, "main", "solo", "Second")];
		await withStatus(() => team(["solo"], [first[0]!, second[0]!, ...first.slice(1)]), ({ frame }) => {
			assert.match(plain(frame()), /received {2}First/, "The second message is published, but not delivered yet.");
		});
	});

	test("shows no time in the first minute of working or idling", async () => {
		const source = team(["solo", "busy"], [], { working: { names: ["busy"], pulse: "●••" } });
		source.dossiers.solo!.workChangedAt = now - 59_000;
		source.dossiers.busy!.workChangedAt = now - 59_000;
		await withStatus(() => source, ({ frame }) => {
			assert.match(plain(frame()), /high +idle│[\s\S]*high +●••│/);
		});
	});

	test("names the other side only when it isn't main, and never shows the startup briefing as a message", async () => {
		const briefing = composeTeamBriefing("zoomed", "Shared", "solo", "Brief of solo.", ["solo"]);
		await withStatus(() => team(["solo"], [...send(30, "main", "solo", briefing)]), ({ frame }) => {
			assert.doesNotMatch(plain(frame()), /received|sent/, "A teammate without messages has no message rows.");
		});
		await withStatus(() => team(["solo", "peer"], [...send(8, "peer", "solo", "Your turn"), ...send(7, "solo", "peer", "Taking it")]), ({ frame, press }) => {
			press(enter);
			assert.match(plain(frame()), /sent {2}to peer: Taking it[\s\S]*received {2}peer: Your turn/);
		});
	});

	test("Down stops only at texts with more to show, and Enter shows them whole", async () => {
		const brief = Array.from({ length: 60 }, (_, index) => `- rule ${index + 1}`).join("\n");
		const message = `**Start** ${"middle ".repeat(20)} end-of-message`;
		const source = team(["solo", "next"], [...send(4, "solo", "main", "Short"), ...send(3, "main", "solo", message)]);
		source.dossiers.solo!.brief = brief;
		await withStatus(() => source, ({ frame, press, component }) => {
			press(enter, down);
			expectSelected(frame(), /received {2}Start middle/);
			assert.doesNotMatch(plain(frame()), /end-of-message/);
			press(enter);
			assert.match(plain(frame()), /end-of-message/);
			press(down);
			expectSelected(frame(), /brief {2}- rule 1/);
			assert.match(plain(frame()), /rule 4\b[\s\S]*⋯ 56 of 60 lines hidden · Enter shows all/);
			press(enter);
			assert.doesNotMatch(plain(frame()), /lines hidden/);
			for (let page = 0; page < 3; page++) press("\x1b[6~");
			assert.match(plain(frame()), /rule 60\b[\s\S]*session-solo/, "A brief longer than the view scrolls to its end.");
			press(down);
			expectSelected(frame(), /next /);
			assert.equal(component.render(100).length, 39, "The frame keeps its height.");
		});
	});

	test("opening a teammate at the bottom scrolls its details into view", async () => {
		const roster = Array.from({ length: 12 }, (_, index) => `mate-${index + 1}`);
		await withStatus(() => team(roster, []), ({ frame, press }) => {
			for (let index = 0; index < 11; index++) press(down);
			press(enter);
			expectSelected(frame(), /mate-12 /);
			assert.match(plain(frame()), /session-mate-12/);
		}, 26);
	});

	test("the selected teammate stays selected and open while others join or leave", async () => {
		let source = team(["first", "second", "third"], []);
		await withStatus(() => source, ({ frame, press }) => {
			press(down, enter);
			source = team(["second", "third", "fourth"], []);
			expectSelected(frame(), /second /);
			assert.match(plain(frame()), /Brief of second\./);
			source = team(["third", "fourth"], []);
			expectSelected(frame(), /third /);
			assert.doesNotMatch(plain(frame()), /Brief of/);
		});
	});

	test("an empty team says so, and Enter goes back", async () => {
		await withStatus(() => team([], []), ({ frame, press }) => {
			assert.match(plain(frame()), /No teammates\./);
			press(enter);
			assert.match(plain(frame()), /Status · latest/);
		});
	});

	test("up to 72 columns, details start at the selection bar's column, each label on a line of its own", async () => {
		const palette: Record<string, string> = { dim: "\x1b[38;5;240m", borderMuted: "\x1b[38;5;236m" };
		const narrowTheme = { ...zoomTheme, fg: (token: string, text: string): string => palette[token] ? `${palette[token]}${text}\x1b[39m` : zoomTheme.fg(token, text) };
		const source = team(["solo"], [...call(6, "solo", "a", "npm test", "failed"), ...send(4, "solo", "main", `Half done ${"and more ".repeat(20)}`)]);
		setSystemTime(new Date(now));
		try {
			await withZoom(() => source, (component) => {
				const overlayWidth = (columns: number): number => Math.floor(columns * 0.9);
				const frame = (columns: number): string => component.render(overlayWidth(columns)).join("\n");
				frame(46);
				component.handleInput?.(up);
				component.handleInput?.(enter);
				const rows = frame(46).split("\n");
				const seen = rows.map(plain);
				const bar = seen.find((row) => row.includes("solo "))!.indexOf(glyphs().codeBar);
				const at = (text: string): number => seen.findIndex((row) => row.slice(bar).startsWith(text));
				assert.ok(at("── last ─") > 0 && at("── calls 1 · 1 failed ─") > 0 && at("── brief ─") > 0, seen.join("\n"));
				assert.match(seen[at("── sent ─")]!, /─ 4m│/);
				assert.equal(at("Half done and more"), at("── sent ─") + 1, "The text starts under its label, at the bar's column.");
				assert.equal(at("  fake/model"), at("── last ─") - 1, "The facts that left the teammate's row stand above the first label.");
				assert.ok(rows[at("── sent ─")]!.includes(`${palette.borderMuted}─\x1b[39m ${palette.dim}sent\x1b[39m ${palette.borderMuted}─`), "A label is dim on a borderMuted line.");

				component.handleInput?.(down);
				expectSelected(frame(46), /▌─ sent ─/);
				assert.match(plain(frame(72)), /── brief ─/);
				assert.match(plain(frame(73)), / brief {2}Brief of solo\./, "From 73 columns, labels sit in the margin.");
				expectSelected(frame(73), / sent {2}Half done/);
			}, 44, narrowTheme);
		} finally {
			setSystemTime();
		}
	});

	test("keeps the frame's width at every terminal width", async () => {
		await withStatus(() => team(["solo"], [...call(4, "solo", "a", "npm test"), ...send(4, "solo", "main", "Long ".repeat(40))]), ({ component }) => {
			for (let width = 1; width <= 160; width += width < 20 ? 1 : 7) {
				for (const line of component.render(width)) assert.equal(visibleWidth(line), width, `At ${width}: ${plain(line)}`);
			}
		});
	});
});

describe("/team", () => {
	test("shows an empty state and excludes teams owned by another session", async () => {
		const foreignHost = new TeamCommandHost();
		const host = new TeamCommandHost();
		try {
			await foreignHost.spawnEmptyTeam("foreign-team-command-test");
			await host.openTeam((component, settings) => {
				assertLargeCenteredOverlay(settings);
				const lines = component.render(90);
				assert.equal(lines.length, 36, "Expected the component to fill 90% of a 40-row terminal.");
				assert.match(lines.join("\n"), /No teams running in this session\./);
				assert.doesNotMatch(lines.join("\n"), /foreign-team-command-test/);
				for (const line of component.render(2)) assert.ok(visibleWidth(line) <= 2);
				close(component);
			});
		} finally {
			await host.shutdown();
			await foreignHost.shutdown();
		}
	});

	test("opens the only team without a selection step", async () => {
		const host = new TeamCommandHost();
		try {
			await host.spawnEmptyTeam("single-team-command-test");
			await host.openTeam((component, settings) => {
				assertLargeCenteredOverlay(settings);
				const text = component.render(90).join("\n");
				assert.match(text, /Team: single-team-command-test/);
				assert.match(text, /╭─ Status · latest 1 of 1/);
				assert.doesNotMatch(text, /Teams · /);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("selects a team before opening its overview when several teams exist", async () => {
		const host = new TeamCommandHost();
		try {
			await host.spawnEmptyTeam("first-team-command-test");
			await host.spawnEmptyTeam("second-team-command-test");
			await host.openTeam((component, settings) => {
				assertLargeCenteredOverlay(settings);
				const selectionText = component.render(90).join("\n");
				assert.match(selectionText, /Teams · 2/);
				assert.match(selectionText, /first-team-command-test/);
				assert.match(selectionText, /second-team-command-test/);

				component.handleInput?.("\u001b[B");
				component.handleInput?.("\r");
				const overviewText = component.render(90).join("\n");
				assert.match(overviewText, /Team: second-team-command-test/);
				assert.doesNotMatch(overviewText, /Teams · 2/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("wraps the team dashboard in an external border", async () => {
		const host = new TeamCommandHost();
		try {
			await host.openSnapshots(() => [liveSnapshot([])], (component) => {
				const lines = component.render(90);
				assert.equal(lines.length, 36);
				for (const line of lines) assert.equal(visibleWidth(line), 90);
				assert.match(lines[0]!, /^╭─+╮$/);
				assert.match(lines[1]!, /^│╭─ Team: live-team-command-test/);
				assert.match(lines[2]!, /^││/);
				assert.match(lines.at(-1)!, /^╰─+╯$/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("log rows under an hour old show short relative time and older rows keep absolute time (issue 37)", async () => {
		const host = new TeamCommandHost();
		const now = 1_786_531_200_000 + 3 * 3_600_000;
		const entries = [
			logEntry({ sequence: 1, kind: "stderr", summary: "two hours ago", epochMilliseconds: now - 2 * 3_600_000 }),
			logEntry({ sequence: 2, kind: "stderr", summary: "forty-four minutes ago", epochMilliseconds: now - 44 * 60_000 - 30_000 }),
			logEntry({ sequence: 3, kind: "stderr", summary: "seconds ago", epochMilliseconds: now - 20_000 }),
		];
		setSystemTime(new Date(now));
		try {
			await host.openSnapshots(() => [liveSnapshot(entries)], (component) => {
				const text = component.render(120).join("\n");
				assert.match(text, new RegExp(`#1 ${timeOfDay(now - 2 * 3_600_000)}`), "Expected the two-hour-old row to keep absolute time.");
				assert.match(text, /#2 44m\s/, "Expected the 44-minute-old row to show 44m.");
				assert.match(text, /#3 now\s/, "Expected the sub-minute row to show now.");
				assert.doesNotMatch(text, new RegExp(`#2 ${timeOfDay(now - 44 * 60_000 - 30_000)}`));
				close(component);
			});
		} finally {
			setSystemTime();
			await host.shutdown();
		}
	});

	test("team status and log rows show Pi model names from the session's model registry (issue 14)", async () => {
		const host = new TeamCommandHost(40, await piModelRegistry());
		const snapshot: TeamSnapshot = {
			...liveSnapshot([logEntry({ sequence: 1, kind: "spawn", teammate: "aliased", details: { model: "anthropic/claude-opus-5-5", thinking: "high" } })]),
			roster: ["aliased", "builtin", "unknown"],
			statuses: {
				aliased: { word: "working", phrase: "a", updated: "August 12, 10:00:03" },
				builtin: { word: "working", phrase: "b", updated: "August 12, 10:00:02" },
				unknown: { word: "working", phrase: "c", updated: "August 12, 10:00:01" },
			},
			teammates: {
				aliased: { name: "aliased", live: true, model: "anthropic/claude-opus-5-5", thinking: "high" },
				builtin: { name: "builtin", live: true, model: "openai-codex/gpt-6-luna", thinking: "high" },
				unknown: { name: "unknown", live: true, model: "local-none/unlisted", thinking: "high" },
			},
		};
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const lines = component.render(120);
				const row = (name: string) => lines.find((line) => line.includes(` ${name} `)) ?? "";
				assert.match(row("aliased"), /working +opus +high/, "Expected the user's models.json name for the built-in model.");
				assert.match(row("builtin"), /working +GPT-6 Luna +high/, "Expected Pi's built-in name.");
				assert.match(row("unknown"), /working +local-none\/unlisted +high/, "Expected the full ID for a model Pi does not know.");
				assert.match(lines.join("\n"), /spawn · opus · high/, "Expected the spawn log row to show the model name.");
				assert.doesNotMatch(lines.join("\n"), /claude-opus-5-5|gpt-6-luna/, "Expected no ID where Pi has a name.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("keeps fixed bordered regions and bounds statuses by latest update", async () => {
		const host = new TeamCommandHost();
		const names = ["main", ...Array.from({ length: 7 }, (_, index) => `teammate-${index + 1}`)];
		const statuses: TeamSnapshot["statuses"] = Object.fromEntries(
			names.map((name, index) => [name, { word: "idle", phrase: `status ${name}`, updated: `August 12, 10:00:0${index + 1}` }]),
		);
		const snapshot: TeamSnapshot = {
			...liveSnapshot([]),
			roster: names.slice(1),
			statuses,
		};

		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const lines = component.render(90);
				assert.equal(lines.length, 36);
				for (const line of lines) assert.equal(visibleWidth(line), 90);
				assert.match(lines[1]!, /Team: live-team-command-test/);
				assert.match(lines[4]!, /Status/);
				assert.match(lines[20]!, /Messages/);
				assert.ok(lines.some((line) => line.includes("╭─ Log ·")));

				const statusRows = lines.slice(5, 19).join("\n");
				assert.match(statusRows, /teammate-7[\s\S]*teammate-6[\s\S]*teammate-5[\s\S]*teammate-4[\s\S]*teammate-3/);
				assert.doesNotMatch(statusRows, /teammate-[12]/);
				assert.doesNotMatch(statusRows, /\bmain\b/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("a short terminal with a full team still shows the latest multi-line message and log event", async () => {
		const teammateNames = ["alpha", "beta", "gamma", "delta"];
		const snapshot: TeamSnapshot = {
			...liveSnapshot([
				logEntry({ sequence: 1, kind: "send", teammate: "alpha", summary: "Older note", details: { from: "alpha", to: "beta", message: "Older note" } }),
				logEntry({ sequence: 2, kind: "send", teammate: "alpha", summary: "LATEST MESSAGE BODY", details: { from: "alpha", to: "main", message: "LATEST MESSAGE BODY\nIt has ceased to be.\nIt is an ex-parrot." } }),
				logEntry({ sequence: 3, kind: "error", teammate: "delta", summary: "LATEST LOG EVENT" }),
			]),
			roster: teammateNames,
			statuses: Object.fromEntries(["main", ...teammateNames].map((name, index) => [name, { word: "working", phrase: `${name} works`, updated: `August 12, 10:00:0${index + 1}` }])),
		};

		for (const rows of [24, 25, 26, 27, 28, 29, 30]) {
			const host = new TeamCommandHost(rows);
			try {
				await host.openSnapshots(() => [snapshot], (component) => {
					const text = component.render(90).join("\n");
					assert.match(text, /LATEST MESSAGE BODY/, `Expected the latest message body on a ${rows}-row terminal. Got:\n${text}`);
					assert.match(text, /LATEST LOG EVENT/, `Expected the latest log event on a ${rows}-row terminal. Got:\n${text}`);
					assert.match(text, /delta works/, `Expected the most recent status to stay visible on a ${rows}-row terminal. Got:\n${text}`);
					close(component);
				});
			} finally {
				await host.shutdown();
			}
		}
	});

	test("aligns status columns, shows teammate facts, and right-aligns the clock times under them", async () => {
		const host = new TeamCommandHost();
		const snapshot = liveSnapshot([]);
		snapshot.statuses = {
			main: { word: "waiting", phrase: "STATUS-BEGIN-" + "x".repeat(120) + "-STATUS-END", updated: todayAt(10, 12) },
			reviewer: { word: "working", phrase: "Short phrase", updated: todayAt(9, 58) },
		};

		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const rows = component.render(100).slice(5, 10);
				const mainRow = rows.find((row) => row.includes("main"));
				const reviewerRow = rows.find((row) => row.includes("reviewer"));
				const mainPhrase = rows.find((row) => row.includes("STATUS-BEGIN"));
				const reviewerPhrase = rows.find((row) => row.includes("Short phrase"));
				assert.ok(mainRow && reviewerRow && mainPhrase && reviewerPhrase);
				assert.equal(mainRow.indexOf("main"), reviewerRow.indexOf("reviewer"));
				assert.equal(mainRow.indexOf("waiting"), reviewerRow.indexOf("working"));
				assert.match(reviewerRow, /working +openai-codex\/gpt-6-luna +▄42% context +high/);
				assert.equal(mainPhrase.indexOf("STATUS-BEGIN"), reviewerPhrase.indexOf("Short phrase"));
				assert.ok(mainPhrase.endsWith("10:12am││"), `Expected the wider timestamp flush right. Got: ${JSON.stringify(mainPhrase.slice(-14))}`);
				assert.ok(reviewerPhrase.endsWith(" 9:58am││"), `Expected the narrower timestamp left-padded to align right. Got: ${JSON.stringify(reviewerPhrase.slice(-14))}`);
				assert.match(stripVTControlCharacters(mainPhrase), /STATUS-BEGIN-x+… 10:12am/, "A long phrase ends with an ellipsis before its timestamp, as in Team Status.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("middle-truncates message and team-log rows", async () => {
		const host = new TeamCommandHost();
		const middle = "x".repeat(140);
		const log = [
			logEntry({
				sequence: 1,
				kind: "send",
				direction: "main->teammate",
				summary: "message",
				details: { from: "main", to: "reviewer", message: `MESSAGE-BEGIN-${middle}-MESSAGE-END` },
			}),
			logEntry({ sequence: 2, kind: "error", teammate: "main", summary: `LOG-BEGIN-${middle}-LOG-END` }),
		];
		const snapshot = liveSnapshot(log, `STATUS-BEGIN-${middle}-STATUS-END`);

		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const lines = component.render(100);
				const messageLine = lines.find((line) => line.includes("MESSAGE-BEGIN"));
				const logLine = lines.find((line) => line.includes("LOG-BEGIN"));
				for (const line of [messageLine, logLine]) {
					assert.ok(line);
					assert.match(line, /…/);
				}
				assert.match(messageLine, /MESSAGE-END/);
				assert.match(logLine, /LOG-END/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("message headers keep the sent time, not the chat's word count (issue 82)", async () => {
		const host = new TeamCommandHost();
		const timestamp = new Date(Date.now() - 12.5 * 60_000).toISOString();
		const snapshot = liveSnapshot([logEntry({ sequence: 1, kind: "send", timestamp, details: { from: "reviewer", to: "main", message: "three short words" } })]);
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const header = component.render(100).map((line) => stripVTControlCharacters(line)).find((line) => line.includes(`reviewer ${glyphs().arrow} main`)) ?? "";
				assert.match(header, new RegExp(`live-team-command-test${glyphs().dot}12m ago`));
				assert.doesNotMatch(header, /words?\b/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("renders only retained message fragments as Markdown (issue 76)", async () => {
		const host = new TeamCommandHost(40, undefined, boldTheme);
		const omission = "hidden".repeat(100);
		const message = [
			`Foo **bar       ${omission}${" baz".padEnd(16, "!")}`,
			`Foo **bar baz** ${omission}${" qux".padEnd(16, "!")}`,
			`Foo **bar baz   ${omission}${" qux**".padEnd(16, "!")}`,
		].join("\n");
		const snapshot = liveSnapshot([logEntry({
			sequence: 1, kind: "send", details: { from: "reviewer", to: "main", message },
		})]);
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const lines = component.render(40);
				const [unclosed, complete, across] = lines.filter((line) => line.includes("Foo"));
				assert.match(stripVTControlCharacters(unclosed ?? ""), /Foo \*\*bar +… baz!/);
				assert.match(complete ?? "", /\x1b\[1mbar baz\x1b\[(?:0|22)m/, "A complete span before the cut must render bold.");
				assert.match(stripVTControlCharacters(complete ?? ""), /Foo bar baz … qux!/);
				assert.match(stripVTControlCharacters(across ?? ""), /Foo \*\*bar baz +… qux\*\*!/);
				assert.doesNotMatch(`${unclosed}${across}`, /\x1b\[1m/, "An unmatched span must not style either fragment.");
				for (const line of lines) assert.equal(visibleWidth(line), 40);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("highlights the issue 76 screenshot text in a clipped preview", async () => {
		const host = new TeamCommandHost(40, undefined, boldTheme);
		const message = `My answer for Gilad: **The prompt is good, not just OK.** What helps ${"is useful context, ".repeat(24)} when the curator has noticed the relevance in the first place.`;
		const snapshot = liveSnapshot([logEntry({ sequence: 1, kind: "main_message", teammate: "current", details: { message } })]);
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const line = component.render(150).find((line) => line.includes("The prompt")) ?? "";
				assert.match(line, /\x1b\[1mThe prompt is good, not just OK\.\x1b\[(?:0|22)m/, "The retained words must be bold, not surrounded by visible asterisks.");
				assert.match(stripVTControlCharacters(line), /What helps.*….*noticed the relevance in the first place\./);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("clips the Status phrase before its timestamp and renders retained Log details (issue 76)", async () => {
		const host = new TeamCommandHost(40, undefined, boldTheme);
		const omitted = "x".repeat(180);
		const wide = "測定".repeat(20);
		const snapshot = liveSnapshot([
			logEntry({ sequence: 1, kind: "status", details: { word: "working", phrase: `LOG-BEGIN ${omitted} ${wide} **tail bold**` } }),
		], `STATUS-BEGIN **validated** ${omitted} **not visible**`);
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				for (const width of [108, 128]) {
					const lines = component.render(width);
					const status = lines.find((line) => line.includes("STATUS-BEGIN")) ?? "";
					const log = lines.find((line) => line.includes("tail bold")) ?? "";
					assert.match(status, /\x1b\[1mvalidated\x1b\[22m/);
					assert.match(stripVTControlCharacters(status), /… +[^…]*\d(?:am|pm)││$/);
					assert.doesNotMatch(status, /not visible/);
					assert.match(log, /….*測定.*\x1b\[1mtail bold\x1b\[22m/);
					for (const line of lines) assert.equal(visibleWidth(line), width);
				}
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("preserves literal Log tool details and runtime summaries (issue 76)", async () => {
		const host = new TeamCommandHost(40, undefined, boldTheme);
		const command = 'rg -n "foo\\|bar" src/__tests__/x.ts';
		const path = "pkg/__init__.py";
		const failure = "Error evaluating a*b*c";
		const snapshot = liveSnapshot([
			logEntry({ sequence: 1, kind: "tool_start", details: { toolName: "bash", args: { command } } }),
			logEntry({ sequence: 2, kind: "tool_end", details: { toolName: "read", result: { content: [{ type: "text", text: path }] } } }),
			logEntry({ sequence: 3, kind: "tool_end", details: { toolName: "python", isError: true, result: { content: [{ type: "text", text: failure }] } } }),
			logEntry({ sequence: 4, kind: "stderr", summary: "unexpected **literal** marker" }),
		]);
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				openZoomedLog(component);
				const text = stripVTControlCharacters(component.render(110).join("\n"));
				for (const literal of [command, path, failure, "unexpected **literal** marker"]) {
					assert.ok(text.includes(literal), `Expected the log to preserve ${JSON.stringify(literal)} verbatim. Got:\n${text}`);
				}
				close(component);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("restores the Log phrase's muted foreground after inline code and links (issue 76)", async () => {
		initTheme("dark");
		const muted = "\x1b[38;5;245m";
		const host = new TeamCommandHost(40, undefined, {
			...boldTheme,
			fg: (token, text) => token === "muted" ? `${muted}${text}\x1b[39m` : text,
		});
		const phrase = "Fixing `team-ui.ts` then review [docs](https://example.com) and report";
		const snapshot = liveSnapshot([logEntry({ sequence: 1, kind: "status", details: { word: "working", phrase } })]);
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const row = component.render(150).find((line) => line.includes("Fixing")) ?? "";
				assert.ok(row.includes(`${muted} then review `), `Expected muted text after inline code: ${JSON.stringify(row)}`);
				assert.ok(row.includes(`${muted} and report`), `Expected muted text after the link: ${JSON.stringify(row)}`);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test.each([["````bash", "```", "````"], ["~~~python", "```", "~~~~"]])("keeps code fenced by %s literal until its matching close (issue 76)", async (opening, notClosing, closing) => {
		const host = new TeamCommandHost(40, undefined, boldTheme);
		const command = `rg -n 'foo\\|bar' pkg/__init__.py`;
		const message = [opening, command, notClosing, "print(a*b*c) **literal**", closing, "**After the fence**"].join("\n");
		const snapshot = liveSnapshot([logEntry({ sequence: 1, kind: "send", details: { from: "reviewer", to: "main", message } })]);
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const screen = component.render(100).join("\n");
				for (const literal of [opening, command, notClosing, "print(a*b*c) **literal**", closing]) {
					assert.ok(screen.includes(literal), `Expected ${JSON.stringify(literal)} to remain literal. Got:\n${screen}`);
				}
				assert.match(screen, /\x1b\[1mAfter the fence\x1b\[22m/, "Markdown should resume after the matching closing fence.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("does not style omitted history or reparse retained fragments on a steady redraw (issue 76)", async () => {
		const styled: string[] = [];
		const host = new TeamCommandHost(24, undefined, {
			...identityTheme,
			bold: (text) => {
				if (text.startsWith("probe-")) styled.push(text);
				return boldTheme.bold(text);
			},
		});
		const messages = Array.from({ length: 500 }, (_, index) => logEntry({ sequence: index, kind: "send",
			details: { from: "reviewer", to: "main", message: "**probe-old**" } }));
		const log = Array.from({ length: 500 }, (_, index) => logEntry({ sequence: index + 500, kind: "status",
			details: { word: "working", phrase: "**probe-old-log**" } }));
		const message = [
			`**probe-visible** ${"x".repeat(90)} **probe-cut** ${"y".repeat(90)} tail`,
			...Array.from({ length: 50 }, () => "**probe-omitted-row**"),
		].join("\n");
		const snapshot = liveSnapshot([...messages, ...log,
			logEntry({ sequence: 1000, kind: "send", details: { from: "reviewer", to: "main", message } }),
			...Array.from({ length: 12 }, (_, index) => logEntry({ sequence: index + 1001, kind: "error", summary: `latest ${index}` })),
		]);
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const first = component.render(90);
				assert.match(first.join("\n"), /… 50 message lines omitted …/);
				assert.deepEqual(styled, ["probe-visible"]);
				for (let redraw = 0; redraw < 8; redraw++) assert.deepEqual(component.render(90), first);
				assert.deepEqual(styled, ["probe-visible"], "An unchanged view should not need any more Markdown styling.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("reads fresh team data on every live render", async () => {
		const host = new TeamCommandHost();
		let snapshot = liveSnapshot([]);
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				assert.doesNotMatch(component.render(90).join("\n"), /Finished live update/);
				snapshot = liveSnapshot([
					logEntry({ sequence: 1, kind: "status", summary: "done Finished live update", details: { word: "done", phrase: "Finished live update" } }),
				], "Finished live update");
				assert.match(component.render(90).join("\n"), /Finished live update/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("opens a team that appears while the empty overlay is open", async () => {
		const host = new TeamCommandHost();
		let snapshots: TeamSnapshot[] = [];
		try {
			await host.openSnapshots(() => snapshots, (component) => {
				assert.match(component.render(90).join("\n"), /No teams running in this session\./);
				snapshots = [liveSnapshot([])];
				const text = component.render(90).join("\n");
				assert.match(text, /Team: live-team-command-test/, "Expected the dashboard of the team that appeared after the empty state.");
				assert.doesNotMatch(text, /No teams running in this session\./);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("shows the selector when several teams appear while the empty overlay is open", async () => {
		const host = new TeamCommandHost();
		let snapshots: TeamSnapshot[] = [];
		try {
			await host.openSnapshots(() => snapshots, (component) => {
				assert.match(component.render(90).join("\n"), /No teams running in this session\./);
				snapshots = [
					{ ...liveSnapshot([]), name: "first-appeared-team" },
					{ ...liveSnapshot([]), name: "second-appeared-team" },
				];
				const text = component.render(90).join("\n");
				assert.match(text, /Teams · 2/, "Expected the picker once several teams appeared after the empty state.");
				assert.match(text, /first-appeared-team/);
				assert.match(text, /second-appeared-team/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("falls back to the empty state when the viewed team vanishes", async () => {
		const host = new TeamCommandHost();
		let snapshots: TeamSnapshot[] = [liveSnapshot([])];
		try {
			await host.openSnapshots(() => snapshots, (component) => {
				assert.match(component.render(90).join("\n"), /Team: live-team-command-test/);
				snapshots = [];
				const text = component.render(90).join("\n");
				assert.match(text, /No teams running in this session\./, "Expected the empty state after the viewed team vanished.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("names dashboard panels without a title chevron and keeps the accent border (issue 71)", async () => {
		const host = new TeamCommandHost(40, undefined, accentTheme);
		try {
			await host.openSnapshots(() => [liveSnapshot([])], (component) => {
				const text = component.render(90).join("\n");
				assert.match(text, accentHeading("Messages"), "The focused title has no chevron; its border remains accented.");
				assert.match(text, /╭─ Status · latest 2 of 2/);
				assert.match(text, /╭─ Log · latest 1 rows · 0 events/);
				assert.match(text, /Created .* · 1 teammate · ↑↓ widget · Enter zoom · Esc close/);
				assert.doesNotMatch(text, /RPC|Herdr/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("moves widget focus with Up and Down, clamped at both ends", async () => {
		const host = new TeamCommandHost(40, undefined, accentTheme);
		try {
			await host.openSnapshots(() => [liveSnapshot([])], (component) => {
				const focusedLog = accentHeading("Log");
				const focusedMessages = accentHeading("Messages");

				component.render(90);
				component.handleInput?.("\u001b[B");
				let text = component.render(90).join("\n");
				assert.match(text, focusedLog, "Expected Down to focus the team log widget.");
				assert.doesNotMatch(text, focusedMessages);

				component.handleInput?.("\u001b[B");
				assert.match(component.render(90).join("\n"), focusedLog, "Expected focus to clamp on the last widget.");

				component.handleInput?.("\u001b[A");
				text = component.render(90).join("\n");
				assert.match(text, focusedMessages, "Expected Up to focus the messages widget again.");
				assert.doesNotMatch(text, focusedLog);

				for (const reason of ["Expected Up to focus the status widget.", "Expected focus to clamp on the first widget."]) {
					component.handleInput?.("\u001b[A");
					text = component.render(90).join("\n");
					assert.match(text, accentHeading("Status"), reason);
					assert.doesNotMatch(text, focusedMessages);
				}
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test.each(["Messages", "Log"])("Enter toggles zoom for %s and preserves focus", async (widget) => {
		const host = new TeamCommandHost(40, undefined, accentTheme);
		try {
			await host.openSnapshots(() => [liveSnapshot([])], (component) => {
				component.render(90);
				if (widget === "Log") component.handleInput?.("\u001b[B");
				component.handleInput?.("\r");
				assert.doesNotMatch(component.render(90).join("\n"), /Status · latest/, "Expected Enter to zoom the widget.");
				component.handleInput?.("\r");
				const text = component.render(90).join("\n");
				assert.match(text, /Status · latest/, "Expected Enter to return to the dashboard.");
				assert.match(text, accentHeading(widget), "Expected the same widget to keep focus.");
				component.handleInput?.("\r");
				assert.doesNotMatch(component.render(90).join("\n"), /Status · latest/, "Expected Enter to zoom again.");
				component.handleInput?.("\u001b");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("zooms the messages widget with Enter and returns to the dashboard with Esc", async () => {
		const host = new TeamCommandHost(24);
		const messages = Array.from({ length: 6 }, (_, index) =>
			logEntry({
				sequence: index + 1,
				kind: "send",
				direction: "main->teammate",
				summary: `message ${index + 1}`,
				details: { from: "main", to: "reviewer", message: `message ${index + 1}` },
			}),
		);
		const snapshot = liveSnapshot(messages);

		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const dashboardText = component.render(90).join("\n");
				assert.doesNotMatch(dashboardText, /message 3/, "Expected the dashboard message region to be too small for message 3.");

				component.handleInput?.("\r");
				const zoomedLines = component.render(90);
				const zoomedText = zoomedLines.join("\n");
				assert.equal(zoomedLines.length, 21, "Expected the zoomed view to keep the overlay height.");
				assert.match(zoomedText, /Team: live-team-command-test/, "Expected the header to stay in the zoomed view.");
				assert.match(zoomedText, /Messages/, "Expected the zoomed messages widget.");
				assert.doesNotMatch(zoomedText, /Status · latest/, "Expected the status region to leave the zoomed view.");
				assert.doesNotMatch(zoomedText, /╭─ Log ·/, "Expected the log region to leave the zoomed view.");
				assert.match(zoomedText, /message 3[\s\S]*message 6/, "Expected the zoomed view to fit more messages chronologically.");
				assert.match(zoomedText, /Esc back/, "Expected the zoomed header to hint the way back.");

				component.handleInput?.("\u001b");
				const backText = component.render(90).join("\n");
				assert.match(backText, /Status · latest/, "Expected Esc to restore the full dashboard.");
				assert.match(backText, /╭─ Log ·/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("zooms the team log widget and reaches entries beyond the dashboard cap", async () => {
		const host = new TeamCommandHost();
		const logs = Array.from({ length: 30 }, (_, index) =>
			logEntry({ sequence: index + 1, kind: "error", teammate: "reviewer", summary: `zoomlog-${String(index + 1).padStart(2, "0")}` }),
		);
		const snapshot = liveSnapshot(logs);

		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const dashboardText = component.render(90).join("\n");
				assert.doesNotMatch(dashboardText, /zoomlog-10/, "Expected the dashboard log region to be too small for entry 10.");

				component.handleInput?.("\u001b[B");
				component.handleInput?.("\r");
				const zoomedText = component.render(90).join("\n");
				assert.match(zoomedText, /╭─ Log ·/, "Expected the zoomed log panel.");
				assert.doesNotMatch(zoomedText, /Status · latest/, "Expected the status region to leave the zoomed view.");
				assert.doesNotMatch(zoomedText, /Messages/, "Expected the messages region to leave the zoomed view.");
				assert.match(zoomedText, /zoomlog-10[\s\S]*zoomlog-30/, "Expected the zoomed log to reach past the dashboard cap, chronologically.");
				component.handleInput?.("\u001b");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("zoomed log draws from the full retained log, not a fixed entry cap", async () => {
		const host = new TeamCommandHost(140);
		const logs = Array.from({ length: 130 }, (_, index) =>
			logEntry({ sequence: index + 1, kind: "error", teammate: "reviewer", summary: `caplog-${String(index + 1).padStart(3, "0")}` }),
		);
		const snapshot = liveSnapshot(logs);

		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				component.render(90);
				component.handleInput?.("\u001b[B");
				component.handleInput?.("\r");
				const zoomedText = component.render(90).join("\n");
				assert.match(zoomedText, /caplog-020[\s\S]*caplog-130/, "Expected a tall zoomed log to reach entries older than the last 100.");
				component.handleInput?.("\u001b");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("honors rebound selection keys for widget focus", async () => {
		const previousKeybindings = getKeybindings();
		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.down": "j", "tui.select.confirm": "z" }));
		const host = new TeamCommandHost(40, undefined, accentTheme);
		try {
			await host.openSnapshots(() => [liveSnapshot([])], (component) => {
				component.render(90);
				component.handleInput?.("j");
				const text = component.render(90).join("\n");
				assert.match(text, accentHeading("Log"), "Expected the rebound down key to move widget focus.");
				component.handleInput?.("z");
				assert.doesNotMatch(component.render(90).join("\n"), /Status · latest/, "Expected the rebound confirm key to zoom.");
				component.handleInput?.("z");
				assert.match(component.render(90).join("\n"), /Status · latest/, "Expected the rebound confirm key to return to the dashboard.");
				close(component);
			});
		} finally {
			await host.shutdown();
			setKeybindings(previousKeybindings);
		}
	});

	test("zoomed views show a breadcrumb, keep the widget highlighted, and spell out the way back", async () => {
		const host = new TeamCommandHost(40, undefined, accentTheme);
		try {
			await host.openSnapshots(() => [liveSnapshot([])], (component) => {
				const chevron = glyphs().chevron;
				component.render(90);
				component.handleInput?.("\r");
				const messagesText = component.render(90).join("\n");
				assert.match(messagesText, new RegExp(`Team: live-team-command-test ${chevron} Messages`), "Expected a breadcrumb path in the zoomed header.");
				assert.match(messagesText, accentHeading("Messages"), "Expected the zoomed widget to keep its accent border.");
				assert.match(messagesText, /Enter\/Esc back to team view/, "Expected the hint to name both ways back.");

				component.handleInput?.("\u001b");
				component.handleInput?.("\u001b[B");
				component.handleInput?.("\r");
				const logText = component.render(90).join("\n");
				assert.match(logText, new RegExp(`Team: live-team-command-test ${chevron} Log`), "Expected the breadcrumb to match the zoomed log panel.");
				component.handleInput?.("\u001b");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("a 103-column terminal shows the zoomed Log's whole header while someone works", async () => {
		const host = new TeamCommandHost();
		const snapshot = { ...liveSnapshot([logEntry({ sequence: 1, kind: "status" })]), created: new Date(Date.now() - 45 * 60_000).toISOString(), working: { names: ["reviewer"], pulse: "●••" } };
		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				openZoomedLog(component);
				const header = stripVTControlCharacters(component.render(Math.floor(103 * 0.9))[2]!);
				assert.match(header, /Created 45m ago · 1 teammate · ●•• 1 working · ↑↓ select · Enter toggle · Esc back/);
				component.handleInput?.("\u001b");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("drops the zoomed view when the viewed team vanishes", async () => {
		const host = new TeamCommandHost();
		let snapshots: TeamSnapshot[] = [liveSnapshot([])];
		try {
			await host.openSnapshots(() => snapshots, (component) => {
				component.render(90);
				component.handleInput?.("\r");
				assert.match(component.render(90).join("\n"), /Esc back/, "Expected Enter to zoom the focused widget.");

				snapshots = [];
				assert.match(component.render(90).join("\n"), /No teams running in this session\./, "Expected the empty state after the zoomed team vanished.");

				snapshots = [liveSnapshot([])];
				const text = component.render(90).join("\n");
				assert.match(text, /Status · latest/, "Expected the reappeared team to open on the dashboard, not zoomed.");
				assert.doesNotMatch(text, /Esc back/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("shows the newest fitting messages and logs chronologically without scrolling", async () => {
		const host = new TeamCommandHost(24);
		const messages = Array.from({ length: 6 }, (_, index) =>
			logEntry({
				sequence: index + 1,
				kind: "send",
				direction: "main->teammate",
				summary: `message ${index + 1}`,
				details: { from: "main", to: "reviewer", message: `message ${index + 1}` },
			}),
		);
		const logs = Array.from({ length: 8 }, (_, index) =>
			logEntry({ sequence: index + 7, kind: "error", teammate: "reviewer", summary: `log ${index + 1}` }),
		);
		let snapshot = liveSnapshot([]);

		try {
			await host.openSnapshots(() => [snapshot], (component) => {
				const emptyLines = component.render(90);
				snapshot = liveSnapshot([...messages, ...logs]);
				const populatedLines = component.render(90);
				const borderIndexes = (lines: string[]) => lines.flatMap((line, index) => (/Messages|╭─ Log ·/.test(line) ? [index] : []));
				assert.deepEqual(borderIndexes(populatedLines), borderIndexes(emptyLines));

				const text = populatedLines.join("\n");
				assert.doesNotMatch(text, /message [1-5]/);
				assert.match(text, /message 6/);
				assert.doesNotMatch(text, /log [1-6]/);
				assert.match(text, /log 7[\s\S]*log 8/);
				component.handleInput?.("\u001b[6~");
				assert.deepEqual(component.render(90), populatedLines, "Expected paging keys to leave the view untouched.");
				component.handleInput?.("\u001b[B");
				assert.deepEqual(borderIndexes(component.render(90)), borderIndexes(populatedLines), "Expected a focus move to keep every region in place.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});
});

describe("/team picker (issue 83)", () => {
	const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
	const tagTheme = {
		bold: (text: string): string => `«bold:${text}»`,
		bg: (_token: string, text: string): string => text,
		fg: (token: string, text: string): string => `«${token}:${text}»`,
	};
	const accentPulseTheme = { ...identityTheme, fg: (token: string, text: string): string => token === "accent" ? `\x1b[36m${text}\x1b[39m` : text };

	function pickerTeam(name: string, phrases: Record<string, string>, working?: string[]): TeamSnapshot {
		return {
			name,
			created: minutesAgo(185),
			roster: Object.keys(phrases),
			statuses: {
				main: { word: "available", phrase: "Main agent", updated: minutesAgo(90) },
				...Object.fromEntries(Object.entries(phrases).map(([teammate, phrase]) => [teammate, { word: "idle", phrase, updated: minutesAgo(1) }])),
			},
			teammates: Object.fromEntries(Object.keys(phrases).map((teammate) => [teammate, { name: teammate, live: true }])),
			log: [],
			...(working ? { working: { names: working, pulse: "●••" } } : {}),
		};
	}

	/** The display column where `needle` starts in a rendered row. */
	function columnOf(line: string, needle: string): number {
		const index = line.indexOf(needle);
		assert.ok(index >= 0, `Expected ${JSON.stringify(needle)} in ${JSON.stringify(line)}`);
		return visibleWidth(line.slice(0, index));
	}

	function rowWith(lines: string[], needle: string): string {
		const line = lines.find((candidate) => candidate.includes(needle));
		assert.ok(line, `Expected a row with ${JSON.stringify(needle)} in:\n${lines.join("\n")}`);
		return line;
	}

	test("aligns Created after the widest team name, and puts each phrase two cells after its own teammate name, by display width", async () => {
		const host = new TeamCommandHost();
		const teams = [
			pickerTeam("short", { ab: "phrase-ab" }),
			pickerTeam("測定-team-🙂", { 名前: "phrase-kanji", x: "phrase-x" }),
			pickerTeam("a-much-longer-team-name", { reviewer: "phrase-reviewer" }),
		];
		try {
			await host.openSnapshots(() => teams, (component) => {
				const lines = component.render(120);
				const widestTeam = Math.max(...teams.map((team) => visibleWidth(team.name)));
				// Border, pad, then the 2-cell selection bar column before every name.
				const nameStart = 4;
				for (const team of teams) {
					const header = rowWith(lines, team.name);
					assert.equal(columnOf(header, team.name), nameStart);
					assert.equal(columnOf(header, "Created 3h 05m ago"), nameStart + widestTeam + 2, `Created column for ${team.name}`);
					assert.doesNotMatch(header, /teammate|working/, "The header row carries only the name and Created.");
				}
				for (const [name, phrase] of [["ab", "phrase-ab"], ["名前", "phrase-kanji"], ["x", "phrase-x"], ["reviewer", "phrase-reviewer"]] as const) {
					const row = rowWith(lines, phrase);
					assert.equal(columnOf(row, name), nameStart + 2 + 4, `Names share one column after the indent and the pulse column: ${name}`);
					assert.equal(columnOf(row, phrase), nameStart + 2 + 4 + visibleWidth(name) + 2, `The phrase starts two cells after its own name, not in a shared column: ${name}`);
					assert.match(row, new RegExp(`${phrase} · 1m ago`), "No colon after the name; the time follows the phrase.");
					assert.doesNotMatch(row, new RegExp(`${name}:`));
				}
				assert.doesNotMatch(lines.join("\n"), /Main agent/, "Main is not a teammate row.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("reserves a 4-cell pulse column: the shared pulse in accent on working rows only, blank when nobody works", async () => {
		const host = new TeamCommandHost(40, undefined, accentPulseTheme);
		let teams = [pickerTeam("alpha", { builder: "phrase-builder", curator: "phrase-curator" }, ["builder"]), pickerTeam("beta", { solo: "phrase-solo" })];
		try {
			await host.openSnapshots(() => teams, (component) => {
				let lines = component.render(100);
				assert.match(rowWith(lines, "phrase-builder"), /  \x1b\[36m●••\x1b\[39m builder/, "A working teammate shows the pulse in accent, then one space, then its name.");
				for (const phrase of ["phrase-curator", "phrase-solo"]) assert.doesNotMatch(rowWith(lines, phrase), /[●•]/, "Idle rows leave the pulse column blank.");
				const nameColumns = ["builder", "curator", "solo"].map((name) => columnOf(rowWith(lines, `phrase-${name}`), name));
				assert.deepEqual(new Set(nameColumns).size, 1, "Every name starts in one column, working or not.");

				teams = [pickerTeam("alpha", { builder: "phrase-builder", curator: "phrase-curator" }), pickerTeam("beta", { solo: "phrase-solo" })];
				lines = component.render(100);
				assert.doesNotMatch(lines.join("\n"), /[●•]/, "Nobody works: no pulse anywhere.");
				assert.deepEqual(["builder", "curator", "solo"].map((name) => columnOf(rowWith(lines, `phrase-${name}`), name)), nameColumns, "The column stays reserved when nobody works.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("draws the phrase of a failed or crashed teammate in the error token; idle, working and stopped stay muted, and only the names of those that do not run are dim", async () => {
		const host = new TeamCommandHost(40, undefined, tagTheme);
		const team = pickerTeam("alpha", { builder: "phrase-working", curator: "phrase-idle", stopper: "phrase-stopped", crasher: "phrase-crashed", errorer: "phrase-error", failer: "phrase-failed" }, ["builder"]);
		team.statuses.stopper = { ...team.statuses.stopper!, word: "stopped" };
		team.statuses.errorer = { ...team.statuses.errorer!, word: "error" };
		team.statuses.failer = { ...team.statuses.failer!, word: "failed" };
		team.statuses.crasher = { ...team.statuses.crasher!, word: "stopped" };
		team.teammates.stopper = { name: "stopper", live: false };
		team.teammates.crasher = { name: "crasher", live: false, crashed: true };
		try {
			await host.openSnapshots(() => [team, pickerTeam("beta", { solo: "phrase-solo" })], (component) => {
				const lines = component.render(120);
				for (const phrase of ["phrase-error", "phrase-failed", "phrase-crashed"]) assert.match(rowWith(lines, phrase), new RegExp(`«error:${phrase}»`), `Expected ${phrase} in the error token.`);
				for (const phrase of ["phrase-working", "phrase-idle", "phrase-stopped", "phrase-solo"]) assert.match(rowWith(lines, phrase), new RegExp(`«muted:${phrase}»`), `Expected ${phrase} unchanged, in muted.`);
				assert.deepEqual([...lines.join("\n").matchAll(/\x1b\[2m«\w+:(.*?)»\x1b\[22m/g)].map((match) => match[1]), ["stopper", "crasher"], "Dim means that a teammate does not run; one whose last run failed still does.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("inside a team, the status text of a failed or crashed teammate is red, on the dashboard and zoomed", async () => {
		const redTheme = { ...identityTheme, fg: (token: string, text: string): string => token === "error" ? `\x1b[31m${text}\x1b[39m` : text };
		const host = new TeamCommandHost(40, undefined, redTheme);
		const roster = ["runner", "crasher", "stopper"];
		const team = pickerTeam("alpha", { runner: "phrase-error", crasher: "phrase-crashed", stopper: "phrase-stopped" });
		team.statuses.runner = { ...team.statuses.runner!, word: "error" };
		team.teammates.crasher = { name: "crasher", live: false, crashed: true };
		team.teammates.stopper = { name: "stopper", live: false };
		team.dossiers = Object.fromEntries(roster.map((name) => [name, { brief: "", firstLogSequence: 1 }]));
		const redPhrases = (lines: string[]): string[] => [...lines.join("\n").matchAll(/\x1b\[31m(phrase-\w+)/g)].map((match) => match[1]!).sort();
		try {
			await host.openSnapshots(() => [team], (component) => {
				assert.deepEqual(redPhrases(component.render(120)), ["phrase-crashed", "phrase-error"]);
				component.handleInput?.("\x1b[A");
				component.handleInput?.("\r");
				const zoomed = component.render(120);
				assert.match(zoomed.join("\n"), /Status · 3/);
				assert.deepEqual(redPhrases(zoomed), ["phrase-crashed", "phrase-error"]);
				assert.deepEqual(redPhrases(component.render(60)), ["phrase-crashed", "phrase-error"], "Also in the narrow layout.");
				component.handleInput?.("\u001b");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("titles the picker Teams · N in the text token, bold, not accent, and the empty state alike", async () => {
		const host = new TeamCommandHost(40, undefined, tagTheme);
		let teams: TeamSnapshot[] = [pickerTeam("alpha", { builder: "a" }), pickerTeam("beta", { solo: "b" })];
		try {
			await host.openSnapshots(() => teams, (component) => {
				const title = component.render(100)[1]!;
				assert.match(title, /«text:«bold:Teams · 2»»/);
				assert.doesNotMatch(title, /accent/);
				teams = [];
				assert.match(component.render(100)[1]!, /«text:«bold:Teams»»/);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("pads every picker row, and the empty state, 1 cell in from the frame", async () => {
		const host = new TeamCommandHost(24);
		let teams: TeamSnapshot[] = [pickerTeam("alpha", { builder: "phrase-builder" }), pickerTeam("beta", { solo: "phrase-solo" })];
		try {
			await host.openSnapshots(() => teams, (component) => {
				const assertPadded = (lines: string[], firstGlyphRows: string[]): void => {
					for (const line of lines.slice(1, -1)) assert.match(line, /^│ /, `Expected a 1-cell pad: ${JSON.stringify(line)}`);
					for (const text of firstGlyphRows) assert.ok(lines.some((line) => line.startsWith(`│ ${text}`)), `Expected ${JSON.stringify(text)} 1 cell in from the frame.`);
				};
				const picker = component.render(90);
				assertPadded(picker, ["Teams · 2", "↑↓ select", `${glyphs().codeBar} alpha`, "  beta"]);
				teams = [];
				assertPadded(component.render(90), ["Teams", "No teams running in this session.", "Esc close"]);
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("Up and Down move the selection across team blocks, wrap around, and keep the selected block whole in a short terminal", async () => {
		// 14 rows: a 12-row overlay, 10 inside the frame, 6 for team blocks after the title and the key hint.
		const host = new TeamCommandHost(14);
		const sizes = { t0: 3, t1: 1, t2: 4, t3: 1 };
		const teams = Object.entries(sizes).map(([name, size]) =>
			pickerTeam(name, Object.fromEntries(Array.from({ length: size }, (_, index) => [`${name}-m${index}`, `${name} phrase ${index}`]))));
		try {
			await host.openSnapshots(() => teams, (component) => {
				const bar = glyphs().codeBar;
				const assertSelected = (name: keyof typeof sizes): void => {
					const lines = component.render(90);
					assert.equal(lines.length, 12);
					const marked = lines.filter((line) => line.startsWith(`│ ${bar} `));
					assert.equal(marked.length, sizes[name] + 1, `Expected the whole ${name} block marked:\n${lines.join("\n")}`);
					assert.match(marked[0]!, new RegExp(`${bar} ${name} +Created`), `Expected ${name}'s header first in its block.`);
					for (let index = 0; index < sizes[name]; index++) assert.match(marked[index + 1]!, new RegExp(`${name}-m${index} +${name} phrase ${index}`));
				};
				assertSelected("t0");
				for (const name of ["t1", "t2", "t3", "t0"] as const) {
					component.handleInput?.("\u001b[B");
					assertSelected(name);
				}
				component.handleInput?.("\u001b[A");
				assertSelected("t3");
				component.handleInput?.("\u001b[A");
				assertSelected("t2");
				component.handleInput?.("\r");
				assert.match(component.render(90).join("\n"), /Team: t2/, "Enter opens the selected team's dashboard.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("a team taller than the picker shows its header and the teammates that fit", async () => {
		const host = new TeamCommandHost(14);
		const big = pickerTeam("big", Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`big-m${index}`, `phrase ${index}`])));
		try {
			await host.openSnapshots(() => [pickerTeam("small", { solo: "solo phrase" }), big], (component) => {
				component.render(90);
				component.handleInput?.("\u001b[B");
				const lines = component.render(90);
				assert.equal(lines.length, 12);
				const blockRows = lines.slice(3, 9);
				assert.match(blockRows[0]!, /big +Created/, "The selected block starts at the top of the list.");
				assert.match(blockRows[5]!, /big-m4 +phrase 4/);
				assert.match(lines[10]!, /↑↓ select/, "The key hint keeps its place.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("truncates a long phrase so its time stays visible, and never exceeds the frame", async () => {
		const host = new TeamCommandHost();
		const teams = [pickerTeam("alpha", { builder: `LONG-BEGIN ${"word ".repeat(40)}LONG-END` }), pickerTeam("beta", { solo: "line one\nline two" })];
		try {
			await host.openSnapshots(() => teams, (component) => {
				for (const width of [60, 80, 120]) {
					const lines = component.render(width);
					for (const line of lines) assert.equal(visibleWidth(line), width);
					const row = rowWith(lines, "LONG-BEGIN");
					assert.match(stripVTControlCharacters(row), /LONG-BEGIN[^│]*… · 1m ago *│$/, `Expected the phrase cut before its time at width ${width}: ${JSON.stringify(row)}`);
					assert.doesNotMatch(row, /LONG-END/);
					assert.match(rowWith(lines, "line one"), /line one line two · 1m ago/, "A multi-line phrase stays on its row.");
				}
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});

	test("formats only the visible teammate rows on a redraw", async () => {
		const host = new TeamCommandHost(14);
		let reads = 0;
		const teams = Array.from({ length: 40 }, (_, index) => {
			const team = pickerTeam(`team-${index}`, { [`member-${index}`]: `phrase ${index}` });
			const entry = team.statuses[`member-${index}`]!;
			Object.defineProperty(team.statuses, `member-${index}`, { enumerable: true, get: () => (reads++, entry) });
			return team;
		});
		try {
			await host.openSnapshots(() => teams, (component) => {
				component.render(90);
				reads = 0;
				const lines = component.render(90);
				const visible = lines.filter((line) => /member-\d+/.test(line)).length;
				assert.equal(visible, 2, "Two 2-row blocks and a separator fit in 6 rows.");
				assert.equal(reads, visible, "A redraw reads statuses only for the rows it draws.");
				close(component);
			});
		} finally {
			await host.shutdown();
		}
	});
});
