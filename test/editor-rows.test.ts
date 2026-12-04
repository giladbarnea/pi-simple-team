import { describe, expect, test } from "bun:test";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

import { EditorRows } from "../editor-rows.ts";

const taggingTheme = { fg: (token: string, text: string) => `«${token}:${text}»` } as unknown as Theme;

const workers = [
	{ team: "backend", name: "reviewer", hue: "mdCode" },
	{ team: "backend", name: "fixer", hue: "customMessageLabel" },
	{ team: "backend", name: "integration-tester-with-a-long-name", hue: "mdHeading" },
];

function workingRow(width: number, working = workers): string {
	let widget: Component | undefined;
	const ui = {
		setWidget: (_key: string, factory?: (tui: TUI, theme: Theme) => Component) => {
			widget = factory?.({ requestRender: () => undefined } as unknown as TUI, taggingTheme);
		},
	} as unknown as ExtensionUIContext;
	const rows = new EditorRows(ui);
	rows.setWorkers(working);
	const line = widget!.render(width)[0]!;
	rows.stop();
	return line;
}

describe("the editor's working row (issue 80)", () => {
	test("colors each name in its roster hue, with muted separators and label", () => {
		expect(workingRow(120)).toBe(" «accent:●••» «mdCode:reviewer»«muted: · »«customMessageLabel:fixer»«muted: · »«mdHeading:integration-tester-with-a-long-name»«muted: working»");
	});

	test("keeps the current brightness: no bold or dim around a name", () => {
		expect(workingRow(120)).not.toMatch(/\x1b\[[12]m/);
	});

	test("collapses to +N with hued names that fit", () => {
		expect(workingRow(40)).toBe(" «accent:●••» «mdCode:reviewer»«muted: · »«customMessageLabel:fixer»«muted: · +1 working»");
		expect(workingRow(30)).toBe(" «accent:●••» «mdCode:reviewer»«muted: · +2 working»");
	});

	test("truncates a single long name inside its hue", () => {
		expect(workingRow(30, workers.slice(2))).toMatch(/^ «accent:●••» «mdHeading:integration-test[^»]*…[^»]*»«muted: working»$/);
	});

	test("falls back to a muted count when no name fits", () => {
		expect(workingRow(10)).toBe("«muted:3 working»");
	});
});
