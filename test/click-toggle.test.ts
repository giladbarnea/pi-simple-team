import { beforeAll, describe, expect, test } from "bun:test";
import { CustomMessageComponent, initTheme, type CustomMessage, type ExtensionAPI, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

import teamExtension from "../index.ts";
import { registerChildTools } from "../child-tools.ts";
import { stripAnsi } from "../render-support/ansi.ts";

beforeAll(() => initTheme("dark"));

const WIDTH = 80;

/** The team message renderer an extension registers, through a fake Pi that records it. */
function registeredRenderer(register: (api: ExtensionAPI) => void): MessageRenderer {
	let renderer: MessageRenderer | undefined;
	register({
		on: () => undefined,
		registerCommand: () => undefined,
		registerToolRenderer: () => undefined,
		events: { on: () => () => undefined, emit: () => undefined },
		registerTool: () => undefined,
		sendMessage: () => undefined,
		registerMessageRenderer: (customType: string, registered: MessageRenderer) => {
			if (customType === "pi-simple-team") renderer = registered;
		},
	} as unknown as ExtensionAPI);
	return renderer!;
}

const childRenderer = (): MessageRenderer => registeredRenderer((api) => registerChildTools(api, {
	callbackUrl: "http://127.0.0.1:1/callback",
	callbackToken: "unused",
	teamName: "release-review",
	teammateName: "fixer",
	processId: "test-process",
	participants: ["reviewer", "fixer", "main"],
	canManageOwnTeams: false,
}));

const mainRenderer = (): MessageRenderer => registeredRenderer((api) => teamExtension(api));

/** A team message as Pi rebuilds it from the session: a fresh object each time, with the same details. */
function teamMessage(from: string, sentAt: string): CustomMessage {
	const body = ["one", "two", "three", "four", "five", "six"].map((word) => `${from} line ${word}`).join("\n");
	return {
		role: "custom",
		customType: "pi-simple-team",
		content: body,
		display: true,
		details: { team: "release-review", from, to: "main", sentAt, message: body },
		timestamp: Date.parse(sentAt),
	};
}

/** The chat row Pi builds for a custom message: its own component, set to the global Ctrl+O state. */
function chatRow(renderer: MessageRenderer, message: CustomMessage, globalExpanded = false): CustomMessageComponent {
	const row = new CustomMessageComponent(message, renderer);
	row.setExpanded(globalExpanded);
	return row;
}

const text = (row: CustomMessageComponent): string => row.render(WIDTH).map(stripAnsi).join("\n");
const isCollapsed = (row: CustomMessageComponent): boolean => text(row).includes("more lines");
const isExpanded = (row: CustomMessageComponent): boolean => text(row).includes("line six") && !isCollapsed(row);

/** A mouse event at the row's first body line: below Pi's spacer and the message header. */
function mouse(row: CustomMessageComponent, type: TuiMouseEvent["type"], button: TuiMouseEvent["button"]) {
	const height = row.render(WIDTH).length;
	return row.handleMouse({ type, button, x: 6, y: 2, screenX: 6, screenY: 2, width: WIDTH, height, shift: false, alt: false, ctrl: false });
}

const click = (row: CustomMessageComponent) => mouse(row, "click", "left");

/** Pi's Ctrl+O: every chat row gets the new global state. */
function ctrlO(rows: CustomMessageComponent[], expanded: boolean): void {
	for (const row of rows) row.setExpanded(expanded);
}

describe("a left click toggles one team message (issue 81)", () => {
	test.each([
		["teammate", childRenderer],
		["main", mainRenderer],
	])("in the %s runtime, a click expands the message and a second click collapses it", (_runtime, renderer) => {
		const row = chatRow(renderer(), teamMessage("reviewer", "2026-12-05T08:00:00.000Z"));
		expect(isCollapsed(row)).toBe(true);
		expect(click(row)).toMatchObject({ handled: true });
		expect(isExpanded(row)).toBe(true);
		expect(click(row)).toMatchObject({ handled: true });
		expect(isCollapsed(row)).toBe(true);
	});

	test("its neighbours stay as they were", () => {
		const renderer = childRenderer();
		const [above, clicked, below] = ["reviewer", "fixer", "main"].map((from, index) => chatRow(renderer, teamMessage(from, `2026-12-05T08:00:0${index}.000Z`)));
		click(clicked!);
		expect(isExpanded(clicked!)).toBe(true);
		expect(isCollapsed(above!)).toBe(true);
		expect(isCollapsed(below!)).toBe(true);
	});

	test("other buttons and mouse events leave it alone and fall through", () => {
		const row = chatRow(childRenderer(), teamMessage("reviewer", "2026-12-05T08:00:00.000Z"));
		expect(mouse(row, "click", "right")).toBeUndefined();
		expect(mouse(row, "press", "left")).toBeUndefined();
		expect(mouse(row, "wheel", "none")).toBeUndefined();
		expect(isCollapsed(row)).toBe(true);
	});

	test("Ctrl+O stays the master switch: a change of the global state clears every clicked message", () => {
		const renderer = childRenderer();
		const clicked = chatRow(renderer, teamMessage("reviewer", "2026-12-05T08:00:00.000Z"));
		const neighbour = chatRow(renderer, teamMessage("fixer", "2026-12-05T08:00:01.000Z"));
		const rows = [clicked, neighbour];
		click(clicked);

		ctrlO(rows, true);
		expect(rows.every(isExpanded)).toBe(true);
		ctrlO(rows, false);
		expect(rows.every(isCollapsed)).toBe(true);

		click(clicked);
		expect(isExpanded(clicked)).toBe(true);
		expect(isCollapsed(neighbour)).toBe(true);
	});

	test("a message that arrives while Ctrl+O has expanded everything is expanded, and Ctrl+O collapses it with the rest", () => {
		const renderer = childRenderer();
		const earlier = chatRow(renderer, teamMessage("reviewer", "2026-12-05T08:00:00.000Z"));
		ctrlO([earlier], true);
		const arrived = chatRow(renderer, teamMessage("fixer", "2026-12-05T08:00:01.000Z"), true);
		expect(isExpanded(arrived)).toBe(true);
		ctrlO([earlier, arrived], false);
		expect(isCollapsed(earlier)).toBe(true);
		expect(isCollapsed(arrived)).toBe(true);
	});

	test("a clicked message stays expanded when Pi rebuilds the chat from the session", () => {
		const renderer = childRenderer();
		click(chatRow(renderer, teamMessage("reviewer", "2026-12-05T08:00:00.000Z")));
		const rebuilt = chatRow(renderer, teamMessage("reviewer", "2026-12-05T08:00:00.000Z"));
		expect(isExpanded(rebuilt)).toBe(true);
	});

	test("malformed details still fall back to Pi's default custom message", () => {
		const row = chatRow(childRenderer(), { ...teamMessage("reviewer", "2026-12-05T08:00:00.000Z"), details: { team: "release-review" } });
		expect(text(row)).toContain("[pi-simple-team]");
	});
});
