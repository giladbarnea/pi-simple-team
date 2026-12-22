import { beforeAll, describe, expect, test } from "bun:test";
import { CustomMessageComponent, initTheme, type CustomMessage, type ExtensionAPI, type MessageRenderer } from "@earendil-works/pi-coding-agent";

import teamExtension from "../index.ts";
import { stripAnsi } from "../render-support/ansi.ts";
import { actorHueToken, renderReattachedMessage, type ThemeLike } from "../render.ts";
import { composeReattachmentMessage, type Reattachment } from "../resume-message.ts";

beforeAll(() => initTheme("dark"));

const reattachedType = "pi-simple-team-reattached";

/** The renderer main registers for the reattach notice, through a fake Pi that records it. */
function registeredRenderer(): MessageRenderer | undefined {
	let renderer: MessageRenderer | undefined;
	teamExtension({
		on: () => undefined,
		registerCommand: () => undefined,
		registerToolRenderer: () => undefined,
		events: { on: () => () => undefined, emit: () => undefined },
		registerTool: () => undefined,
		sendMessage: () => undefined,
		registerMessageRenderer: (customType: string, registered: MessageRenderer) => {
			if (customType === reattachedType) renderer = registered;
		},
	} as unknown as ExtensionAPI);
	return renderer;
}

const team = (overrides: Partial<Reattachment>): Reattachment => ({ teamName: "renderer-inventory", teamId: "main-renderer-inventory", reattached: [], working: [], inPanes: [], ...overrides });

/** The notice as main's start sends it, then as Pi stores and replays it. */
function notice(reattachments: Reattachment[]): CustomMessage {
	return { role: "custom", customType: reattachedType, content: composeReattachmentMessage(reattachments), display: true, timestamp: Date.parse("2026-12-09T07:00:00.000Z") };
}

const oneWorking = notice([team({ reattached: ["builder", "reviewer"], working: ["builder"] })]);
const failedHerdr = notice([team({ teamName: "reattached-pane", teamId: "main-reattached-pane", error: "showOnHerdrPanes requires HERDR_TAB_ID in the main Pi process", remedy: "Start main inside Herdr to reattach it, or run team_resume to bring it back in the background." })]);

function row(message: CustomMessage, expanded: boolean, renderer = registeredRenderer(), width = 100): string[] {
	const component = new CustomMessageComponent(message, renderer);
	component.setExpanded(expanded);
	return component.render(width).map((line) => stripAnsi(line).trimEnd());
}

const taggingTheme: ThemeLike = { bold: (text) => text, fg: (token, text) => `«${token}:${text}»` };
const plainTheme: ThemeLike = { bold: (text) => text, fg: (_token, text) => text };
const lines = (message: CustomMessage, expanded: boolean, theme: ThemeLike = plainTheme, roster: string[] = [], width = 100) =>
	renderReattachedMessage(message, { expanded }, theme, roster)!.render(width);

describe("the reattach notice as a one-line Team header", () => {
	test("collapsed, Pi's row is one header line: the team, its teammates, how many were working, and the hint", () => {
		expect(row(oneWorking, false)).toEqual(["", "● Team Reattached · renderer-inventory builder, reviewer · 1 was working · ctrl+o to read"]);
	});

	test("expanded, the full notice is quoted under the header, which drops the hint", () => {
		const text = String(oneWorking.content);
		expect(row(oneWorking, true, registeredRenderer(), 200)).toEqual([
			"",
			"● Team Reattached · renderer-inventory builder, reviewer · 1 was working",
			...text.split("\n").map((line) => `  ▌ ${line}`.trimEnd()),
		]);
	});

	test("each teammate name has its own teammate hue, the one the Status rows and /team use", () => {
		const roster = ["reviewer", "builder"];
		const header = lines(oneWorking, false, taggingTheme, roster, 400)[0]!;
		const builder = actorHueToken("builder", roster);
		const reviewer = actorHueToken("reviewer", roster);
		expect(builder).not.toBe(reviewer);
		expect(header).toContain(`«${builder}:builder»`);
		expect(header).toContain(`«${reviewer}:reviewer»`);
		expect(header).toContain("«accent:renderer-inventory»");
	});

	test("with none working, the header has no working count", () => {
		const header = lines(notice([team({ reattached: ["builder"] })]), false)[0]!;
		expect(header).toBe("● Team Reattached · renderer-inventory builder · ctrl+o to read");
	});

	test("several working, across two teams, are counted together and each team is listed", () => {
		const message = notice([team({ reattached: ["builder", "reviewer"], working: ["builder", "reviewer"] }), team({ teamName: "docs", teamId: "main-docs", reattached: ["writer"], working: ["writer"] })]);
		expect(lines(message, false, plainTheme, [], 200)[0]).toBe("● Team Reattached · renderer-inventory builder, reviewer · docs writer · 3 were working · ctrl+o to read");
	});

	test("pane teammates left alone after a crash are counted as a warning", () => {
		const message = notice([team({ reattached: ["worker"], working: ["worker"], inPanes: ["idler"] })]);
		const header = lines(message, false, taggingTheme, [], 400)[0]!;
		expect(header).toContain("«warning:1 was working»");
		expect(header).toContain("«warning:1 left in its pane»");
	});

	test("a failed reattachment is drawn in look C: red bullet, the failure's first line in red, then the whole notice under Ctrl+O, with no repeat", () => {
		const collapsed = lines(failedHerdr, false, taggingTheme, [], 400);
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0]).toStartWith("«error:● »");
		expect(collapsed[0]).toContain(`«error:${String(failedHerdr.content)}»`);
		expect(collapsed[0]).not.toContain("ctrl+o");
		const [, shown, ...more] = row(failedHerdr, false);
		expect(more).toEqual([]);
		expect(shown).toStartWith('● Team Reattached · Could not reattach team "reattached-pane" (team ID: main-reattached-pane): sho');
		expect(shown).toEndWith("…");
		const expanded = lines(failedHerdr, true, taggingTheme, [], 400);
		expect(expanded).toEqual(["«error:● »«text:Team Reattached»", `  «muted:▌» «error:${String(failedHerdr.content)}»`]);
	});

	test("with a failure beside a reattached team, only the failure paragraphs turn red when expanded", () => {
		const message = notice([team({ reattached: ["builder"] }), team({ teamName: "docs", teamId: "main-docs", error: "pending import" })]);
		const expanded = lines(message, true, taggingTheme, [], 400);
		expect(lines(message, false, taggingTheme, [], 400)[0]).toContain('«dim: · »«error:Could not reattach team "docs" (team ID: main-docs): pending import. Inspect the blocking state before resuming.»');
		expect(expanded[0]).toBe("«error:● »«text:Team Reattached»«dim: · »«accent:renderer-inventory» «text:builder»");
		expect(expanded.filter((line) => line.includes("«error:Could not"))).toHaveLength(1);
		expect(expanded.find((line) => line.includes("Simple Team reattached"))).not.toContain("«error:");
	});

	test("a malformed or unrecognized message falls back to Pi's default box without throwing", () => {
		const renderer = registeredRenderer()!;
		const theme = { fg: (_token: string, text: string) => text, bold: (text: string) => text } as unknown as Parameters<MessageRenderer>[2];
		for (const content of [undefined, null, 42, {}, "", "Some other prose.", [{ type: "text", text: String(oneWorking.content) }]]) {
			for (const expanded of [false, true]) expect(renderer({ ...oneWorking, content } as unknown as CustomMessage, { expanded } as Parameters<MessageRenderer>[1], theme)).toBeUndefined();
		}
		for (const content of ["", "Some other prose.", [{ type: "text", text: String(oneWorking.content) }]]) {
			expect(row({ ...oneWorking, content } as CustomMessage, false, renderer).join("\n")).toContain(`[${reattachedType}]`);
		}
	});

	test("rendering and clicking leave the message the model receives unchanged", () => {
		const before = JSON.stringify(oneWorking);
		const component = new CustomMessageComponent(oneWorking, registeredRenderer());
		for (const expanded of [false, true]) {
			component.setExpanded(expanded);
			component.render(100);
			component.handleMouse({ type: "click", button: "left", x: 6, y: 1, screenX: 6, screenY: 1, width: 100, height: 2, shift: false, alt: false, ctrl: false });
			component.render(46);
		}
		expect(JSON.stringify(oneWorking)).toBe(before);
	});

	test("a left click expands one notice, as on team messages", () => {
		const component = new CustomMessageComponent(oneWorking, registeredRenderer());
		component.setExpanded(false);
		expect(component.render(100)).toHaveLength(2);
		expect(component.handleMouse({ type: "click", button: "left", x: 6, y: 1, screenX: 6, screenY: 1, width: 100, height: 2, shift: false, alt: false, ctrl: false })).toMatchObject({ handled: true });
		expect(component.render(100).length).toBeGreaterThan(2);
	});

	test("its lines are cached per width", () => {
		const view = renderReattachedMessage(oneWorking, { expanded: true }, plainTheme, [])!;
		const first = view.render(80);
		expect(view.render(80)).toBe(first);
		expect(view.render(46)).not.toBe(first);
	});
});
