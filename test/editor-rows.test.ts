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

// Gilad's one-atom-dark-conservative theme, where the hues are much lighter than muted.
const giladRgb: Record<string, [number, number, number]> = { accent: [97, 175, 239], muted: [118, 118, 118], mdCode: [86, 182, 194], customMessageLabel: [198, 120, 221], mdHeading: [229, 192, 123] };
const ansi = (token: string) => `\x1b[38;2;${giladRgb[token]!.join(";")}m`;
const giladTheme = { fg: (token: string, text: string) => `${ansi(token)}${text}\x1b[39m`, getFgAnsi: ansi, getColorMode: () => "truecolor" } as unknown as Theme;

/** OKLab lightness of an sRGB color. */
function lightness([red, green, blue]: number[]): number {
	const [r, g, b] = [red!, green!, blue!].map((channel) => (channel / 255 <= 0.04045 ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
}

function nameColors(row: string): Map<string, number[]> {
	return new Map([...row.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m([^\x1b]+)/g)].map((match) => [match[4]!.trim(), [match[1], match[2], match[3]].map(Number)]));
}

function workingRow(width: number, working = workers, theme = taggingTheme): string {
	let widget: Component | undefined;
	const ui = {
		setWidget: (_key: string, factory?: (tui: TUI, theme: Theme) => Component) => {
			widget = factory?.({ requestRender: () => undefined } as unknown as TUI, theme);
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
		expect(workingRow(120)).toBe(" «accent:●••» «mdCode:reviewer»«muted: · »«customMessageLabel:fixer»«muted: · »«mdHeading:integration-tester-with-a-long-name»");
	});

	test("keeps the muted label's lightness, within 0.01 OKLab L, in a theme whose hues are lighter", () => {
		const colors = nameColors(workingRow(120, workers, giladTheme));
		const muted = lightness(giladRgb.muted!);
		for (const { name, hue } of workers) {
			const color = colors.get(name)!;
			expect(Math.abs(lightness(color) - muted)).toBeLessThan(0.01);
			expect(Math.abs(lightness(giladRgb[hue]!) - muted)).toBeGreaterThan(0.1);
			const [red, green, blue] = giladRgb[hue]!;
			expect(color.indexOf(Math.max(...color))).toBe([red, green, blue].indexOf(Math.max(red, green, blue)));
		}
		expect(new Set(workers.map(({ name }) => String(colors.get(name)))).size).toBe(3);
	});

	test("uses the plain hue token in a 256-color terminal", () => {
		const theme = { ...taggingTheme, getFgAnsi: ansi, getColorMode: () => "256color" } as unknown as Theme;
		expect(workingRow(120, workers.slice(0, 1), theme)).toBe(" «accent:●••» «mdCode:reviewer»");
	});

	test("collapses to +N with hued names that fit, without the word working", () => {
		expect(workingRow(30)).toBe(" «accent:●••» «mdCode:reviewer»«muted: · »«customMessageLabel:fixer»«muted: · +1»");
		expect(workingRow(25)).toBe(" «accent:●••» «mdCode:reviewer»«muted: · +2»");
	});

	test("truncates a single long name inside its hue, using the width the word working freed", () => {
		expect(workingRow(30, workers.slice(2))).toBe(" «accent:●••» «mdHeading:integration-tester-with-\x1b[0m…\x1b[0m»");
	});

	test("falls back to a muted count when no name fits", () => {
		expect(workingRow(10)).toBe("«muted:3 working»");
	});
});
