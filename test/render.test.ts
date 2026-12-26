import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container, Markdown, type TUI } from "@earendil-works/pi-tui";
import { initTheme, ToolExecutionComponent, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MarkdownTheme } from "@earendil-works/pi-tui";

import { registerChildTools } from "../child-tools.ts";
import { stableRenderWidth, stripAnsi, visibleLength } from "../render-support/ansi.ts";
import { GLYPHS, recordProjectTrust } from "../render-support/glyphs.ts";
import {
	TeamLines,
	actorHueToken,
	allTeamsStatusLines,
	formatWordCount,
	renderContextUsageResult,
	renderTeamMessage,
	renderTeamToolCall,
	renderTeamToolResult,
	statusWordToken,
	teamAddLines,
	teamListLines,
	teamLogLines,
	teamMessageLines,
	teamResumeLines,
	teamUpdateLines,
	teamSendLines,
	teamShutdownLines,
	teamLineText,
	teamSpawnLines,
	teamStatusLines,
	statusClockTime,
	teamReloadLines,
	type ThemeLike,
} from "../render.ts";
import { useModelNames } from "../model-names.ts";
import { piModelRegistry } from "./model-registry.ts";
import { monthDay, timeOfDay, type TeamLogEntry } from "../teamlog.ts";

/** Today's local clock time as an ISO timestamp, so a status row shows it without a date. */
function todayAt(hours: number, minutes: number): string {
	const date = new Date();
	date.setHours(hours, minutes, 0, 0);
	return date.toISOString();
}

const previousDirectory = process.cwd();
const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
let testDirectory: string;

beforeAll(() => {
	testDirectory = mkdtempSync(join(tmpdir(), "pi-team-render-"));
	process.env.PI_CODING_AGENT_DIR = testDirectory;
	process.chdir(testDirectory);
	initTheme("dark");
	// Renderer expectations here use model IDs. Another file's session may have left a real model registry behind.
	useModelNames({ find: () => undefined });
});

afterAll(() => {
	process.chdir(previousDirectory);
	if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory;
	rmSync(testDirectory, { recursive: true, force: true });
});

const identityTheme: ThemeLike = {
	bold: (text: string) => text,
	fg: (_token: string, text: string) => text,
};

const taggingTheme: ThemeLike = {
	bold: (text: string) => text,
	fg: (token: string, text: string) => `«${token}:${text}»`,
};

const g = GLYPHS.unicode;

const markdownThemeKeys = ["heading", "link", "linkUrl", "code", "codeBlock", "codeBlockBorder", "quote", "quoteBorder", "hr", "listBullet", "bold", "italic", "strikethrough", "underline"] as const;
const identityMarkdownTheme = Object.fromEntries(markdownThemeKeys.map((key) => [key, (text: string) => text])) as MarkdownTheme;

function logEntry(overrides: Partial<TeamLogEntry>): TeamLogEntry {
	return {
		sequence: 1,
		timestamp: "July 16, 22:48:52",
		epochMilliseconds: 1_784_000_000_000,
		team: "demo-team",
		teammate: "reviewer",
		kind: "status",
		summary: "working Writing findings",
		...overrides,
	};
}

describe("formatWordCount", () => {
	test("counts non-empty runs of non-whitespace, in the shape of the former char count", () => {
		expect(formatWordCount("done")).toBe("1 word");
		expect(formatWordCount("  four\twords,\n\nall   here ")).toBe("4 words");
		expect(formatWordCount("w ".repeat(4463))).toBe("4.5k words");
		expect(formatWordCount("w ".repeat(45210))).toBe("45k words");
	});
});

describe("statusWordToken", () => {
	test("maps known status words to semantic tokens", () => {
		expect(statusWordToken("working")).toBe("success");
		expect(statusWordToken("Waiting")).toBe("warning");
		expect(statusWordToken("stopped")).toBe(statusWordToken("dormant"));
		expect(statusWordToken("error")).toBe("error");
	});

	test("gives free-form activity words the accent token", () => {
		expect(statusWordToken("reviewing")).toBe("accent");
	});
});

describe("teamStatusLines", () => {
	const statuses = {
		implementer: { word: "working", phrase: "Running gates", updated: "July 16, 23:01:01" },
		main: { word: "waiting", phrase: "wake me up when done", updated: "July 16, 22:53:47" },
		reviewer: { word: "waiting", phrase: "Standing by", updated: "July 16, 23:01:10" },
	};

	test("renders a stat-line header and, per member, a fact row, a phrase row, and an empty row before the next", () => {
		const lines = teamStatusLines(identityTheme, "demo-team", statuses).map(teamLineText);
		expect(lines).toHaveLength(9);
		expect(lines[0]).toContain("Team Status demo-team");
		expect(lines[0]).toEndWith("3 members");
		expect(lines[1]).toContain(g.tree.mid.trim());
		expect(lines[2]).toContain("Running gates");
		expect(lines[3]).toBe(`  ${g.tree.stem.trim()}`);
		expect(lines[7]).toContain(g.tree.last.trim());
		expect(lines[8]).toContain("Standing by");
	});

	test("counts the teammates that really work, whatever their own status words say", () => {
		const header = (working?: number): string => renderTeamToolResult("team_status", { details: { teamName: "demo-team", status: statuses, working } }, { expanded: false }, taggingTheme, { args: {} }).render(200)[0]!;
		expect(header(2)).toEndWith("«success:2 working»");
		expect(header(0)).toEndWith("«muted:3 members»");
		expect(header()).toEndWith("«muted:3 members»");
	});

	test("draws the status text red after a failed run and for a teammate that stopped unexpectedly", () => {
		const status = (word: string, phrase: string) => ({ word, phrase, updated: todayAt(9, 5) });
		const details = {
			teamName: "demo-team",
			status: { runner: status("error", "529 Overloaded"), crashed: status("stopped", "Stopped unexpectedly"), closed: status("stopped", "Shut down after SIGHUP") },
			teammates: { runner: { name: "runner", live: true }, crashed: { name: "crashed", live: false, crashed: true }, closed: { name: "closed", live: false } },
		};
		const text = renderTeamToolResult("team_status", { details }, { expanded: false }, taggingTheme, { args: {} }).render(200).join("\n");
		expect([...text.matchAll(/«error:(.*?)»/g)].map((match) => match[1])).toEqual(["error", "529 Overloaded", "Stopped unexpectedly"]);
		expect(text).toMatch(/\u001b\[2m«text:crashed»\u001b\[22m +«muted:stopped»/);
	});

	test("aligns the status word column across rows", () => {
		const lines = teamStatusLines(identityTheme, "demo-team", statuses).map(teamLineText);
		const wordColumns = [lines[1]!.indexOf("working"), lines[4]!.indexOf("waiting"), lines[7]!.indexOf("waiting")];
		expect(new Set(wordColumns).size).toBe(1);
	});

	test("colors each status word by its semantic token", () => {
		const lines = teamStatusLines(taggingTheme, "demo-team", statuses).map(teamLineText);
		expect(lines[1]).toContain("«success:working");
		expect(lines[4]).toContain("«warning:waiting");
	});

	test("uses the Team Log actor colors for member names", () => {
		const lines = teamStatusLines(taggingTheme, "demo-team", statuses, ["implementer", "reviewer"]).map(teamLineText);
		expect(lines[1]).toContain("«mdCode:implementer");
		expect(lines[4]).toContain("«accent:main");
		expect(lines[7]).toContain("«customMessageLabel:reviewer");
	});

	test("renders ISO updated timestamps as the clock time they were set on the phrase row, never as elapsed time", () => {
		const lines = teamStatusLines(identityTheme, "demo-team", {
			implementer: { word: "working", phrase: "Running gates", updated: todayAt(9, 5) },
			main: { word: "waiting", phrase: "Standing by", updated: todayAt(16, 49) },
		}).map(teamLineText);
		expect(lines[2]).toEndWith("Running gates 9:05am");
		expect(lines[5]).toEndWith("Standing by 4:49pm");
		expect(lines.join("\n")).not.toContain("ago");
	});

	test("adds the date to a status set on another day", () => {
		const setAt = new Date(2026, 10, 7, 11, 15);
		expect(statusClockTime(setAt.toISOString(), new Date(2026, 10, 7, 23, 59).getTime())).toBe("11:15am");
		expect(statusClockTime(setAt.toISOString(), new Date(2026, 10, 8, 0, 0).getTime())).toBe("Nov 7, 11:15am");
		expect(statusClockTime(new Date(2026, 11, 9, 0, 0).toISOString(), new Date(2026, 11, 9, 12, 0).getTime())).toBe("12:00am");
		expect(statusClockTime(new Date(2026, 11, 9, 12, 7).toISOString(), new Date(2026, 11, 9, 12, 8).getTime())).toBe("12:07pm");
	});

	test("shows each teammate's facts after its status word, and dims a stopped teammate's name", () => {
		const teammates = {
			implementer: { name: "implementer", live: true, model: "openai-codex/gpt-6-luna", thinking: "high", contextPercent: 16, forkContext: true },
			reviewer: { name: "reviewer", live: false, model: "openai-codex/gpt-6-luna", thinking: "low" },
		};
		const lines = teamStatusLines(identityTheme, "demo-team", statuses, [], teammates).map(teamLineText);
		expect(lines[1]).toMatch(/implementer +working +openai-codex\/gpt-6-luna +▂16% context +⑂ fork +high$/);
		expect(lines[7]).toContain("\u001b[2mreviewer");
	});
});

describe("allTeamsStatusLines", () => {
	test("groups member rows under accent team rows", () => {
		const lines = allTeamsStatusLines(identityTheme, [
			{ teamName: "alpha", status: { main: { word: "waiting", phrase: "", updated: "July 16, 22:00:00" } } },
			{ teamName: "beta", status: { main: { word: "working", phrase: "on it", updated: "July 16, 22:00:01" } } },
		]).map(teamLineText);
		expect(lines[0]).toContain("2 teams");
		expect(lines[1]).toContain("alpha");
		expect(lines[2]).toContain("waiting");
		expect(lines[4]).toContain("beta");
		expect(lines[5]).toContain("working");
	});

	test("keeps member colors across teams", () => {
		const lines = allTeamsStatusLines(
			taggingTheme,
			[
				{ teamName: "alpha", status: { scout: { word: "working", phrase: "", updated: "July 16, 22:00:00" } } },
				{ teamName: "beta", status: { reviewer: { word: "waiting", phrase: "", updated: "July 16, 22:00:01" } } },
			],
			["scout", "reviewer"],
		).map(teamLineText);
		expect(lines.join("\n")).toContain("«mdCode:scout");
		expect(lines.join("\n")).toContain("«customMessageLabel:reviewer");
	});
});

describe("teamSpawnLines", () => {
	test("lists each teammate with model and thinking level", () => {
		const lines = teamSpawnLines(identityTheme, "demo-team", [
			{ name: "implementer", model: "claude-bridge/claude-opus-4-6", thinking: "xhigh" },
			{ name: "reviewer", model: "claude-bridge/claude-sonnet-5", thinking: "high" },
		]).map(teamLineText);
		expect(lines[0]).toContain("Team Spawn demo-team");
		expect(lines[0]).toContain("2 teammates");
		expect(lines[1]).toContain("claude-bridge/claude-opus-4-6");
		expect(lines[1]).toContain("xhigh");
		expect(lines[2]).toContain(g.tree.last.trim());
	});

	test("colors teammate names from the session roster", () => {
		const teammates = [
			{ name: "implementer", model: "model-a" },
			{ name: "reviewer", model: "model-b" },
		];
		const lines = teamSpawnLines(taggingTheme, "demo-team", teammates, ["implementer", "reviewer"]).map(teamLineText);
		expect(lines[1]).toContain("«mdCode:implementer");
		expect(lines[2]).toContain("«customMessageLabel:reviewer");
	});
});

describe("teammate fact rows", () => {
	const everything = { name: "alpha", model: "openai-codex/gpt-6-astra", thinking: "high", contextPercent: 16, forkContext: true, canManageOwnTeams: true, showOnHerdrPane: true, systemPrompt: "" };
	const rowAt = (theme: ThemeLike, width: number, teammate = everything) => new TeamLines(teamSpawnLines(theme, "t", [teammate]), "clip").render(width)[1]!;

	test("a model's Pi name stays in its full and short forms while the row narrows (issue 14)", async () => {
		useModelNames(await piModelRegistry());
		try {
			const rows = new Set<string>();
			for (let width = 200; width >= 12; width--) rows.add(rowAt(identityTheme, width, { ...everything, model: "anthropic/claude-opus-5-5" }));
			const withModel = [...rows].filter((row) => row.includes("opus"));
			expect(withModel.some((row) => row.includes("16% context"))).toBe(true);
			expect(withModel.some((row) => row.includes("16% ctx"))).toBe(true);
			expect([...rows].filter((row) => row.includes("claude-opus-5-5"))).toEqual([]);
		} finally {
			useModelNames({ find: () => undefined });
		}
	});

	test("narrowing shortens labels, then drops their icons, then keeps icons alone, then hides facts", () => {
		const rows: string[] = [];
		for (let width = 200; width >= 12; width--) {
			const row = rowAt(identityTheme, width);
			if (rows.at(-1) !== row) rows.push(row);
		}
		const tree = `  ${g.tree.last}`;
		expect(rows).toEqual([
			`${tree}alpha  openai-codex/gpt-6-astra  ▂16% context  ⑂ fork  〒 team manager  high  ⧉ herdr pane`,
			`${tree}alpha  openai-codex/gpt-6-astra  ▂16% context  ⑂ fork  〒 team manager  high  ⧉ herdr`,
			`${tree}alpha  openai-codex/gpt-6-astra  ▂16% context  ⑂ fork  〒 manager  high  ⧉ herdr`,
			`${tree}alpha  openai-codex/gpt-6-astra  ▂16% ctx  ⑂ fork  〒 manager  high  ⧉ herdr`,
			`${tree}alpha  gpt-6-astra  ▂16% ctx  ⑂ fork  〒 manager  high  ⧉ herdr`,
			`${tree}alpha  gpt-6-astra  ▂16% ctx  ⑂ fork  〒 manager  high  herdr`,
			`${tree}alpha  gpt-6-astra  ▂16% ctx  ⑂ fork  manager  high  herdr`,
			`${tree}alpha  gpt-6-astra  ▂16% ctx  fork  manager  high  herdr`,
			`${tree}alpha  gpt-6-astra  ▂16% ctx  fork  manager  high  ⧉`,
			`${tree}alpha  gpt-6-astra  ▂16% ctx  fork  〒  high  ⧉`,
			`${tree}alpha  gpt-6-astra  ▂16% ctx  ⑂  〒  high  ⧉`,
			`${tree}alpha  gpt-6-astra  ▂16%  ⑂  〒  high  ⧉`,
			`${tree}alpha  gpt-6-astra  ▂16%  ⑂  〒  high`,
			`${tree}alpha  gpt-6-astra  ▂16%  ⑂  〒`,
			`${tree}alpha  gpt-6-astra  ▂16%  ⑂`,
			`${tree}alpha  gpt-6-astra  ▂16%`,
			`${tree}alpha  gpt-6-astra`,
			`${tree}alpha`,
		]);
	});

	test("shrinks a fact for every row at once, so columns stay aligned", () => {
		const lines = new TeamLines(teamSpawnLines(identityTheme, "t", [everything, { ...everything, name: "b", forkContext: false }]), "clip").render(60);
		expect(lines[1]!.indexOf("high")).toBe(lines[2]!.indexOf("high"));
		expect(lines[2]).not.toContain("⑂");
	});

	test("expanded views shrink fact rows the same way instead of wrapping them", () => {
		const args = { teamName: "t", commonPrompt: "Be kind.", teammates: [everything] };
		const lines = renderTeamToolResult("team_spawn", { details: { teamName: "t", teammates: [everything] } }, { expanded: true }, identityTheme, { args }, identityMarkdownTheme).render(40);
		const row = lines.findIndex((line) => line.includes("alpha"));
		expect(lines[row]).toBe(`  ${g.tree.last}alpha  gpt-6-astra  ▂16%  ⑂  〒`);
		expect(lines[row + 1]).toContain("▌");
	});

	test("without truecolor theme values, the gauge and percent take the nearest heat stop's token", () => {
		expect(rowAt(taggingTheme, 200, { ...everything, contextPercent: 95 })).toContain("«error:█95%»«muted: context»");
		expect(rowAt(taggingTheme, 200, { ...everything, contextPercent: 10 })).toContain("«success:▁10%»");
	});

	test("with truecolor theme values, the heat blends between stops", () => {
		const rgb: Record<string, string> = { success: "0;200;0", warning: "200;200;0", error: "200;0;0", dim: "100;100;100" };
		const theme = { ...taggingTheme, getFgAnsi: (token: string) => `\u001b[38;2;${rgb[token]}m`, getColorMode: () => "truecolor" };
		expect(rowAt(theme, 200, { ...everything, contextPercent: 55 })).toContain("\u001b[38;2;100;200;0m▅55%\u001b[39m");
		expect(rowAt({ ...theme, getColorMode: () => "256color" }, 200, { ...everything, contextPercent: 55 })).toContain("«success:▅55%»");
	});

	test("ASCII glyphs show every fact as text, with no icons or gauge", () => {
		writeFileSync(join(testDirectory, "settings.json"), JSON.stringify({ vstack: { extensionManager: { config: { "@vanillagreen/pi-tool-renderer": { glyphStyle: "ascii" } } } } }));
		recordProjectTrust({ cwd: testDirectory });
		try {
			expect(rowAt(identityTheme, 200)).toEndWith("alpha  openai-codex/gpt-6-astra  16% ctx  fork  manager  high  herdr");
		} finally {
			rmSync(join(testDirectory, "settings.json"));
			recordProjectTrust({ cwd: testDirectory });
		}
	});
});

describe("Team Spawn result", () => {
	const teammates = [
		{ name: "implementer", model: "model-a", thinking: "high", systemPrompt: "Build it.\nTest it.", forkContext: false, canManageOwnTeams: true, showOnHerdrPane: true },
		{ name: "reviewer", model: "model-b", thinking: "low", systemPrompt: "Review it.", forkContext: false, canManageOwnTeams: false, showOnHerdrPane: false },
	];
	const args = { teamName: "demo-team", commonPrompt: "Be kind.", teammates };
	const render = (expanded: boolean) =>
		renderTeamToolResult("team_spawn", { details: { teamName: "demo-team", teammates } }, { expanded }, identityTheme, { args }, identityMarkdownTheme).render(80);

	test("expanded renders prompts as Markdown", () => {
		const boldMarkdownTheme = { ...identityMarkdownTheme, bold: (text: string) => `<b>${text}</b>` };
		const markdownTeammates = [{ ...teammates[1], systemPrompt: "**Review** it." }];
		const markdownArgs = { teamName: "demo-team", commonPrompt: "Be **kind**.", teammates: markdownTeammates };
		const text = renderTeamToolResult("team_spawn", { details: { teamName: "demo-team", teammates: markdownTeammates } }, { expanded: true }, identityTheme, { args: markdownArgs }, boldMarkdownTheme)
			.render(80)
			.join("\n");
		expect(text).toContain("<b>kind</b>");
		expect(text).toContain("<b>Review</b> it.");
		expect(text).not.toContain("**");
	});

	test("expanded shows each teammate's full system prompt under its row", () => {
		const lines = render(true);
		const implementerRow = lines.findIndex((line) => line.includes("implementer"));
		expect(lines.slice(implementerRow + 1).join("\n")).toContain("Build it.");
		expect(lines.join("\n")).toContain("Test it.");
		expect(lines.at(-1)).toContain("Review it.");
	});

	test("expanded shows the common prompt as the first tree entry", () => {
		const lines = render(true);
		expect(lines[1]).toContain("common prompt");
		expect(lines[2]).toContain("Be kind.");
	});

	test("labels the common prompt in the team name's accent color", () => {
		const lines = renderTeamToolResult("team_spawn", { details: { teamName: "demo-team", teammates } }, { expanded: true }, taggingTheme, { args }, identityMarkdownTheme).render(200);
		expect(lines[1]).toContain("\u00abaccent:common prompt\u00bb");
	});

	test("expanded separates each teammate with an empty tree row", () => {
		const lines = render(true);
		const implementerRow = lines.findIndex((line) => line.includes("implementer"));
		const reviewerRow = lines.findIndex((line) => line.includes("reviewer"));
		expect(lines[implementerRow - 1]).toBe("  \u2502");
		expect(lines[reviewerRow - 1]).toBe("  \u2502");
	});

	test("expanded names only the flags a teammate has set, in full, on its name row", () => {
		const lines = render(true);
		const implementerRow = lines.find((line) => line.includes("implementer"))!;
		expect(implementerRow).toContain("〒 team manager");
		expect(implementerRow).toContain("⧉ herdr pane");
		expect(lines.join("\n")).not.toContain("fork");
		const reviewerRow = lines.findIndex((line) => line.includes("reviewer"));
		expect(lines[reviewerRow]).not.toContain("〒");
		expect(lines[reviewerRow + 1]).toContain("Review it.");
	});

	test("collapsed keeps one row per teammate and hides prompts", () => {
		const lines = render(false);
		expect(lines).toHaveLength(3);
		expect(lines.join("\n")).not.toContain("Be kind.");
		expect(lines.join("\n")).not.toContain("Build it.");
	});

	test("Team Add expands the same way for the added teammates", () => {
		const addArgs = { team: "demo-team", teammates: [teammates[0]] };
		const details = { teamName: "demo-team", status: { implementer: {}, reviewer: {} }, addedTeammates: [teammates[0]] };
		const lines = renderTeamToolResult("team_add_teammates", { details }, { expanded: true }, identityTheme, { args: addArgs }, identityMarkdownTheme).render(80);
		expect(lines.find((line) => line.includes("implementer"))).toContain("〒 team manager");
		expect(lines.join("\n")).toContain("Test it.");
	});
});

describe("teamAddLines", () => {
	test("summarizes growth and lists each added teammate like Team Spawn", () => {
		const lines = teamAddLines(identityTheme, "demo-team", [
			{ name: "security-scout", model: "anthropic/claude-sonnet-5", thinking: "high" },
			{ name: "release", model: "anthropic/claude-sonnet-5" },
		], 5).map(teamLineText);
		expect(lines[0]).toContain("Team Add demo-team");
		expect(lines[0]).toContain("2 added");
		expect(lines[0]).toContain("5 members");
		expect(lines[1]).toContain("anthropic/claude-sonnet-5");
		expect(lines[1]).toContain("high");
		expect(lines[2]).toContain(g.tree.last.trim());
	});

	test("colors added teammate names from the session roster", () => {
		const lines = teamAddLines(taggingTheme, "demo-team", [{ name: "scout", model: "model-a" }], 3, ["scout"]).map(teamLineText);
		expect(lines[1]).toContain("«mdCode:scout");
	});
});

describe("teamResumeLines", () => {
	test("distinguishes restored history from empty restarts", () => {
		const lines = teamResumeLines(identityTheme, "demo-team", [
			{ name: "scout", restored: true, live: true, active: false },
			{ name: "reviewer", restored: false, live: true, active: false },
		], 3).map(teamLineText);
		expect(lines[0]).toContain("Team Resume demo-team");
		expect(lines[0]).toContain("2 of 3 resumed");
		expect(lines[1]).toContain("resumed");
		expect(lines[2]).toContain("history restored");
		expect(lines[3]).toContain("restarted");
		expect(lines[4]).toContain("empty session");
	});

	test("a full resume drops the of-count", () => {
		const lines = teamResumeLines(identityTheme, "demo-team", [{ name: "scout", restored: true, live: true, active: false }], 1).map(teamLineText);
		expect(lines[0]).toContain("1 resumed");
		expect(lines[0]).not.toContain(" of ");
	});

	test("shows a muted row when nothing was stopped", () => {
		const lines = teamResumeLines(identityTheme, "demo-team", [], 2).map(teamLineText);
		expect(lines[0]).toContain("0 of 2 resumed");
		expect(lines[1]).toContain("no stopped teammates");
	});
});

describe("teamUpdateLines", () => {
	test("separates teammates updated at once from those held until their run settles", () => {
		const lines = teamUpdateLines(identityTheme, "demo-team", [
			{ name: "scout", model: "local/b", thinking: "high", held: false },
			{ name: "reviewer", model: "local/a", thinking: "low", held: true },
		]).map(teamLineText);
		expect(lines[0]).toContain("Team Update demo-team");
		expect(lines[0]).toContain("1 updated, 1 held");
		expect(lines[1]).toContain("updated");
		expect(lines[2]).toContain("restarted, history kept");
		expect(lines[3]).toContain("held");
		expect(lines[4]).toContain("updates when its run settles");
	});
});

describe("Team Reload", () => {
	test("names the teammates on the call line, and shows interrupt in the warning color only when set", () => {
		const call = (args: Record<string, unknown>) => renderTeamToolCall("team_reload_teammates", args, taggingTheme, { executionStarted: true, isPartial: true }).render(200).join("\n");
		expect(stripAnsi(renderTeamToolCall("team_reload_teammates", { team: "review", teammates: ["scout", "critic"] }, identityTheme, { executionStarted: true, isPartial: true }).render(200)[0]!)).toContain(`Team Reload review${g.dot}2 teammates`);
		expect(call({ team: "review", teammates: ["scout"], interrupt: true })).toContain("«warning:interrupt»");
		expect(call({ team: "review", teammates: ["scout"], interrupt: false })).not.toContain("interrupt");
	});

	test("counts reloaded and interrupted teammates, and notes each one's history, run and state", () => {
		const lines = teamReloadLines(identityTheme, "review", [
			{ name: "scout", model: "local/a", thinking: "low", active: false, interrupted: false, contextRestored: true },
			{ name: "critic", active: true, interrupted: false, contextRestored: true },
			{ name: "builder", active: false, interrupted: true, contextRestored: true },
			{ name: "fresh", active: false, interrupted: false, contextRestored: false },
		]).map(teamLineText);
		expect(lines[0]).toEndWith(`Team Reload review${g.dot}4 reloaded, 1 interrupted`);
		expect(lines[1]).toMatch(/scout +reloaded +local\/a/);
		expect(lines).toHaveLength(9);
		expect(lines[2]).toEndWith(`${g.tree.stem}history kept, idle`);
		expect(lines[4]).toEndWith(`${g.tree.stem}history kept, working`);
		expect(lines[6]).toEndWith(`${g.tree.stem}run interrupted, history kept, idle`);
		expect(lines[8]).toEndWith("empty session, idle");
		expect(teamReloadLines(identityTheme, "review", [{ name: "scout", active: false, interrupted: false, contextRestored: true }]).map(teamLineText)[0]).toEndWith(`Team Reload review${g.dot}1 reloaded`);
	});

	test("draws the reloaded status in the success color, and takes each row's model from the result's facts", () => {
		const details = {
			teamName: "review",
			teammates: [{ name: "scout", teammateId: "s-1", live: true, active: false, interrupted: false, contextRestored: true }],
			facts: { scout: { name: "scout", live: true, model: "local/b", thinking: "high" }, critic: { name: "critic", live: true, model: "local/a" } },
		};
		const lines = renderTeamToolResult("team_reload_teammates", { details }, { expanded: false }, taggingTheme, { args: { teammates: ["scout"] } }).render(200);
		expect(lines.join("\n")).toContain("«success:reloaded»");
		expect(lines.join("\n")).toContain("local/b");
		expect(lines.join("\n")).not.toContain("critic");
		expect(lines).toHaveLength(3);
	});
});

describe("teamListLines", () => {
	const MINUTE = 60_000;
	const DAY = 86_400_000;
	const teams = [
		{
			name: "shared-room",
			state: "active",
			leaseState: "claimed",
			members: [
				{ name: "scout", live: true, canManageOwnTeams: false },
				{ name: "reviewer", live: false, canManageOwnTeams: true },
			],
			updatedAt: new Date(Date.now() - 12.5 * MINUTE).toISOString(),
		},
		{
			name: "install-guide-review",
			state: "dormant",
			leaseState: "stale",
			members: [{ name: "writer-a", live: false, canManageOwnTeams: false }],
			updatedAt: new Date(Date.now() - 6.5 * DAY).toISOString(),
			expiresAt: new Date(Date.now() + 20.5 * DAY).toISOString(),
		},
	];

	test("renders one row per team with relative updated and future expires timestamps", () => {
		const lines = teamListLines(identityTheme, teams).map(teamLineText);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toContain("Team List");
		expect(lines[0]).toContain("2 teams");
		expect(lines[0]).toContain("1 active");
		expect(lines[1]).toContain("shared-room");
		expect(lines[1]).toEndWith("updated 12m ago");
		expect(lines[2]).toContain(g.tree.last.trim());
		expect(lines[2]).toEndWith("expires in 2w");
	});

	test("colors the state word, flags a stale lease, and marks overseers", () => {
		const lines = teamListLines(taggingTheme, teams, ["scout", "reviewer"]).map(teamLineText);
		expect(lines[1]).toContain("«success:active");
		expect(lines[1]).toContain("«mdCode:scout»");
		expect(lines[1]).toContain("«customMessageLabel:reviewer»");
		expect(lines[1]).toContain("«customMessageLabel:reviewer»\u001b[22m «muted:〒»");
		expect(lines[2]).toContain("«muted:dormant");
		expect(lines[2]).toContain("«error:stale lease»");
	});

	test.each([false, true])("dims exactly the names of teams and teammates that do not run (issue 101), expanded: %s", (expanded) => {
		const crashedMain = { ...teams[0]!, name: "crashed-main", leaseState: "stale", members: [{ name: "orphan", live: false }] };
		const text = teamListLines(identityTheme, [...teams, crashedMain], [], expanded).map(teamLineText).join("\n");
		const dimmed = [...text.matchAll(/\u001b\[2m(.*?)\u001b\[22m/g)].map((match) => match[1]!.trim());
		expect(dimmed).toEqual(["reviewer", "install-guide-review", "writer-a", "orphan"]);
	});

	test("expanded gives each teammate its own fact row under its team", () => {
		const detailed = [{ ...teams[0]!, members: [{ name: "scout", live: true, model: "openai-codex/gpt-6-luna", thinking: "low", canManageOwnTeams: false }, { name: "reviewer", live: false, model: "openai-codex/gpt-6-luna", thinking: "high", canManageOwnTeams: true }] }];
		const lines = teamListLines(identityTheme, detailed, [], true).map(teamLineText);
		expect(lines).toHaveLength(4);
		expect(lines[1]).not.toContain("scout");
		expect(lines[2]).toMatch(/scout +openai-codex\/gpt-6-luna +low$/);
		expect(lines[3]).toContain("\u001b[2mreviewer");
		expect(lines[3]).toContain("〒 team manager");
	});

	test("a collapsed row names each teammate's model when that row has room for all of them (issue 100)", () => {
		const updatedAt = new Date(Date.now() - 12 * 60_000).toISOString();
		const member = (name: string, contextPercent: number, live = true) => ({ name, live, active: false, model: "openai-codex/gpt-6-luna", thinking: "low", contextPercent });
		const details = { teams: [
			{ teamName: "pair", state: "active", updatedAt, teammates: [member("scout", 23), member("reviewer", 72, false)] },
			{ teamName: "crowd", state: "active", updatedAt, teammates: ["one", "two", "three", "four"].map((name) => member(name, 10)) },
		] };
		const draw = (width: number, theme = identityTheme): string[] => renderTeamToolResult("team_list", { details }, { expanded: false }, theme, { args: {} }).render(width);
		const [, pair, crowd] = draw(90).map(stripAnsi);
		expect(pair).toMatch(/^  ├─ pair   active  scout gpt-6-luna ▂23% · reviewer gpt-6-luna ▆72% {2,}updated 12m ago$/);
		expect(crowd).toMatch(/^  └─ crowd  active  one ▁10% · two ▁10% · three ▁10% · four ▁10% {2,}updated 12m ago$/);

		// The rows keep one column free at the right margin.
		const narrowest = pair!.replace(/ {2,}updated/, "  updated").length + 1;
		expect(stripAnsi(draw(narrowest)[1]!)).toContain("scout gpt-6-luna");
		expect(stripAnsi(draw(narrowest - 1)[1]!)).toContain("scout ▂23% · reviewer ▆72%");

		expect(draw(400, taggingTheme)[1]).toContain("«muted:gpt-6-luna»");
	});

	test("a team another session runs is marked at the row's end, and its model names give way before the mark (issue 102)", () => {
		const updatedAt = new Date(Date.now() - 14 * 60_000).toISOString();
		const member = (name: string) => ({ name, live: true, active: false, model: "openai-codex/gpt-6-luna", contextPercent: 23 });
		const details = { teams: ["here", "there"].map((teamName) => ({ teamName, state: "active", updatedAt, teammates: [member("scout")], otherSession: teamName === "there" })) };
		const draw = (width: number, expanded = false, theme = identityTheme): string[] => renderTeamToolResult("team_list", { details }, { expanded }, theme, { args: {} }).render(width);
		const rows = (width: number, expanded = false): string[] => draw(width, expanded).map(stripAnsi);
		expect(rows(80)[1]).toMatch(/scout gpt-6-luna ▂23% {2,}updated 14m ago$/);
		expect(rows(80)[2]).toMatch(/scout gpt-6-luna ▂23% {2,}other session · 14m ago$/);
		expect(rows(60)[1]).toMatch(/scout gpt-6-luna ▂23% {2,}updated 14m ago$/);
		expect(rows(60)[2]).toMatch(/scout ▂23% {2,}other session · 14m ago$/);
		expect(rows(80, true)[3]).toMatch(/there +active +other session · 14m ago$/);
		expect(draw(80, false, taggingTheme)[2]).toEndWith("«muted:other session»«dim: · 14m ago»");
	});

	test("counts unreadable manifests in the header", () => {
		expect(teamListLines(taggingTheme, [], [], false, 2).map(teamLineText)[0]).toContain("«warning:2 unreadable»");
	});

	test("shows an empty state when no teams exist", () => {
		const lines = teamListLines(identityTheme, []).map(teamLineText);
		expect(lines[0]).toContain("0 teams");
		expect(lines[0]).not.toContain("active");
		expect(lines[1]).toContain("no teams");
	});
});

describe("teamSendLines", () => {
	const message = ["## Review", "Line two", "Line three", "Line four", "Line five"].join("\n");

	test("renders arrow, recipients, and size in the header", () => {
		const lines = teamSendLines(identityTheme, { targets: ["implementer", "reviewer"], message, interrupt: false, expanded: false }).map(teamLineText);
		expect(lines[0]).toContain(`${g.arrow} implementer, reviewer`);
		expect(lines[0]).toEndWith(`${g.dot}10 words`);
		expect(lines[0]).not.toContain("chars");
		expect(lines[0]).not.toContain("interrupt");
	});

	test("the pending call shows the word count too", () => {
		const call = renderTeamToolCall("team_send_message", { targets: ["reviewer"], message }, identityTheme, { executionStarted: true, isPartial: true });
		expect(stripAnsi(call.render(200).join("\n"))).toContain(`Team Send ${g.arrow} reviewer${g.dot}10 words`);
	});

	test("shows the interrupt stat only when set", () => {
		const lines = teamSendLines(identityTheme, { targets: ["reviewer"], message, interrupt: true, expanded: false }).map(teamLineText);
		expect(lines[0]).toContain("interrupt");
	});

	test("colors each recipient from the session roster", () => {
		const lines = teamSendLines(
			taggingTheme,
			{ targets: ["implementer", "reviewer"], message, interrupt: false, expanded: false },
			["implementer", "reviewer"],
		).map(teamLineText);
		expect(lines[0]).toContain("«mdCode:implementer»");
		expect(lines[0]).toContain("«customMessageLabel:reviewer»");
	});

	test("collapsed body shows a quote-barred preview with an expand hint", () => {
		const lines = teamSendLines(identityTheme, { targets: ["reviewer"], message, interrupt: false, expanded: false }).map(teamLineText);
		expect(lines).toHaveLength(5);
		expect(lines[1]).toContain(g.codeBar);
		expect(lines[1]).toContain("## Review");
		expect(lines[4]).toContain("2 more lines");
		expect(lines[4]).toContain("ctrl+o to expand");
	});

	test("expanded body shows every line without a hint", () => {
		const lines = teamSendLines(identityTheme, { targets: ["reviewer"], message, interrupt: false, expanded: true }).map(teamLineText);
		expect(lines).toHaveLength(6);
		expect(lines[5]).toContain("Line five");
	});
});

describe("context use of the agents a tool involves (issue 16)", () => {
	const builder = { name: "builder", contextPercent: 72 };
	const scout = { name: "scout", contextPercent: 16 };
	const sendResult = (agentContext: object[], width: number, theme = identityTheme) => renderTeamToolResult(
		"team_send_message", { details: { published: true, agentContext } }, { expanded: false }, theme,
		{ args: { targets: ["builder"], message: "word ".repeat(654) } }, identityMarkdownTheme,
	).render(width)[0]!;

	test("Team Send shows the receiver's context use before the word count", () => {
		expect(stripAnsi(sendResult([builder], 200))).toEndWith(`Team Send ${g.arrow} builder ▆72% context${g.dot}654 words`);
	});

	test("each recipient's reading sits by its name, and one without a reading shows its name alone", () => {
		expect(stripAnsi(sendResult([builder, scout, { name: "fresh" }], 200))).toEndWith(`Team Send ${g.arrow} builder ▆72% context, scout ▂16% context, fresh${g.dot}654 words`);
	});

	test("at narrower widths the word count gives way before the context reading", () => {
		const atWidth = (width: number) => stripAnsi(sendResult([builder], width));
		expect(atWidth(50)).toEndWith(`Team Send ${g.arrow} builder ▆72% context${g.dot}654 words`);
		expect(atWidth(40)).toEndWith(`Team Send ${g.arrow} builder ▆72% context${g.dot}65${g.ellipsis}`);
		expect(atWidth(36)).toEndWith(`Team Send ${g.arrow} builder ▆72% context ${g.ellipsis}`);
		expect(atWidth(24)).toEndWith(`Team Send ${g.arrow} builder ▆${g.ellipsis}`);
		for (const width of [50, 40, 36, 24, 9]) expect(visibleLength(sendResult([builder], width))).toBeLessThanOrEqual(width);
	});

	test("the reading has the context heat color and a quiet label, as in teammate rows", () => {
		expect(sendResult([builder], 200, taggingTheme)).toContain("«text:builder» «warning:▆72%»«muted: context»«dim: · »«muted:654 words»");
	});

	test("the pending call and older results without readings still name the targets", () => {
		expect(stripAnsi(renderTeamToolResult("team_send_message", { details: { published: true } }, { expanded: false }, identityTheme, { args: { targets: ["builder"], message: "hi" } }, identityMarkdownTheme).render(200)[0]!)).toEndWith(`Team Send ${g.arrow} builder${g.dot}1 word`);
	});

	test("Team Send without a Markdown theme shows the same header", () => {
		const lines = teamSendLines(identityTheme, { targets: ["builder"], agentContext: [builder], message: "hi", interrupt: false, expanded: false }).map(teamLineText);
		expect(stripAnsi(lines[0]!)).toEndWith(`Team Send ${g.arrow} builder ▆72% context${g.dot}1 word`);
	});

	test("Team Shutdown shows each stopped teammate's last context use", () => {
		const component = renderTeamToolResult("team_shutdown", { details: { teamName: "demo-team", teammates: [{ name: "builder" }, { name: "scout" }], agentContext: [builder, scout] } }, { expanded: false }, identityTheme, { args: {} });
		expect(component.render(200).map(stripAnsi)[1]).toEndWith(`${g.tree.last}builder ▆72% context${g.dot}scout ▂16% context`);
		for (const width of [40, 20]) for (const line of component.render(width)) expect(visibleLength(line)).toBeLessThanOrEqual(width);
	});

	test("Team Status, Resume and Update rows already show each teammate's context use in its fact row", () => {
		const status = teamStatusLines(identityTheme, "t", { builder: { word: "working", phrase: "Building", updated: new Date().toISOString() } }, [], { builder: { name: "builder", live: true, contextPercent: 72 } }).map(teamLineText);
		const resumed = teamResumeLines(identityTheme, "t", [{ name: "builder", live: true, active: false, restored: true, contextPercent: 72 }], 1).map(teamLineText);
		const updated = teamUpdateLines(identityTheme, "t", [{ name: "builder", held: false, contextPercent: 72 }]).map(teamLineText);
		for (const lines of [status, resumed, updated]) expect(lines[1]).toMatch(/builder .*▆72% context/);
	});

	test("a collapsed Team List row shows each teammate's context reading by its name", () => {
		const teams = [{ name: "room", state: "active", leaseState: "claimed", members: [{ name: "builder", live: true, contextPercent: 72 }, { name: "scout", live: true }], updatedAt: new Date().toISOString() }];
		expect(stripAnsi(teamLineText(teamListLines(identityTheme, teams)[1]!))).toContain(`builder ▆72%${g.dot}scout`);
	});
});

test("Team Remove names the removed teammate, not the remaining roster", () => {
	const args = { team: "review", teammates: ["scout"] };
	const call = renderTeamToolCall("team_remove_teammates", args, identityTheme, { executionStarted: true, isPartial: true });
	expect(call.render(110).map(stripAnsi)[0]).toContain(`Team Remove review${g.dot}1 teammate`);
	const result = renderTeamToolResult("team_remove_teammates", { details: { teamName: "review", removed: [{ name: "scout" }], teammates: [{ name: "builder" }] } }, { expanded: false }, identityTheme, { args });
	const lines = result.render(110).map(stripAnsi);
	expect(lines[0]).toEndWith(`Team Remove review${g.dot}1 teammate removed`);
	expect(lines[1]).toEndWith(`${g.tree.last}scout`);
	expect(lines).toHaveLength(2);
});

describe("Team Remove pending-wakes notes", () => {
	const pendingWakes = ["Removed scout. 2 pending wakes stay with its session and fire when the session is opened again.", "Removed critic. 1 pending wake stays with its session and fires when the session is opened again."];
	const render = (width: number, notes = pendingWakes) => renderTeamToolResult("team_remove_teammates", { details: { teamName: "review", removed: [{ name: "scout" }, { name: "critic" }], teammates: [], pendingWakes: notes } }, { expanded: false }, identityTheme, { args: { teammates: ["scout", "critic"] } }).render(width).map(stripAnsi);
	const indent = " ".repeat(visibleLength(stripAnsi(render(80)[1]!)) - "scout · critic".length);

	test("wrap onto indented continuation lines in the collapsed row at 80 columns, keeping the other rows", () => {
		const lines = render(80);
		expect(lines[0]).toEndWith(`Team Remove review${g.dot}2 teammates removed`);
		expect(lines[1]).toEndWith(`${g.tree.last}scout${g.dot}critic`);
		expect(lines.slice(2)).toEqual([
			`${indent}Removed scout. 2 pending wakes stay with its session and fire when the`,
			`${indent}session is opened again.`,
			`${indent}Removed critic. 1 pending wake stays with its session and fires when the`,
			`${indent}session is opened again.`,
		]);
	});

	for (const width of [40, 24]) {
		test(`stay within ${width} columns, splitting only between words`, () => {
			const lines = render(width);
			for (const line of lines) expect(visibleLength(line)).toBeLessThanOrEqual(stableRenderWidth(width));
			expect(lines[0]).toEndWith(g.ellipsis);
			const noteLines = lines.slice(2);
			for (const line of noteLines) expect(line.startsWith(indent)).toBe(true);
			const words = noteLines.flatMap((line) => line.trim().split(" "));
			expect(words.join(" ")).toBe(pendingWakes.join(" "));
		});
	}

	test("split a word only when it is longer than the line", () => {
		const word = "x".repeat(40);
		const lines = render(30, [`Removed ${word}. 1 pending wake stays.`]).slice(2);
		for (const line of lines) expect(visibleLength(line)).toBeLessThanOrEqual(stableRenderWidth(30));
		expect(lines.some((line) => /^ *x+$/.test(line))).toBe(true);
		expect(lines.join("").replaceAll(" ", "")).toBe(`Removed ${word}. 1 pending wake stays.`.replaceAll(" ", ""));
	});
});

describe("teamShutdownLines", () => {
	test("summarizes the stop and lists teammate names", () => {
		const lines = teamShutdownLines(identityTheme, "demo-team", [{ name: "implementer" }, { name: "reviewer" }]);
		expect(lines[0]).toContain("Team Shutdown demo-team");
		expect(lines[0]).toContain("2 teammates stopped");
		expect(lines[1]).toContain("implementer");
		expect(lines[1]).toContain("reviewer");
	});

	test("colors stopped teammate names from the session roster", () => {
		const lines = teamShutdownLines(taggingTheme, "demo-team", [{ name: "implementer" }, { name: "reviewer" }], ["implementer", "reviewer"]);
		expect(lines[1]).toContain("«mdCode:implementer»");
		expect(lines[1]).toContain("«customMessageLabel:reviewer»");
	});
});

describe("actorHueToken", () => {
	test("main is accent; teammates cycle hue tokens by roster order", () => {
		expect(actorHueToken("main", ["a", "b"])).toBe("accent");
		expect(actorHueToken("a", ["a", "b", "c", "d"])).toBe("mdCode");
		expect(actorHueToken("b", ["a", "b", "c", "d"])).toBe("customMessageLabel");
		expect(actorHueToken("c", ["a", "b", "c", "d"])).toBe("mdHeading");
		expect(actorHueToken("d", ["a", "b", "c", "d"])).toBe("mdCode");
	});

	test("actors outside the roster fall back to plain text", () => {
		expect(actorHueToken("ghost", ["a"])).toBe("text");
	});
});

describe("teamLogLines", () => {
	const T = 1_784_000_000_000;

	function logView(entries: TeamLogEntry[], overrides: Record<string, unknown> = {}) {
		return {
			team: "demo-team",
			roster: ["implementer", "reviewer"],
			entries,
			totalMatched: entries.length,
			returned: entries.length,
			nowMilliseconds: T,
			...overrides,
		};
	}

	function toolPair(isError: boolean, resultText: string): TeamLogEntry[] {
		return [
			logEntry({ sequence: 10, kind: "tool_start", teammate: "implementer", epochMilliseconds: T, details: { toolCallId: "c1", toolName: "bash", args: { command: "ls -la" } } }),
			logEntry({
				sequence: 11,
				kind: "tool_end",
				teammate: "implementer",
				epochMilliseconds: T + 1000,
				details: { toolCallId: "c1", toolName: "bash", isError, result: { content: [{ type: "text", text: resultText }] } },
			}),
		];
	}

	test("folds a tool pair into one action row with duration and salient arg", () => {
		const lines = teamLogLines(identityTheme, logView(toolPair(false, "total 0")));
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("1 action");
		expect(lines[0]).toContain("2 events");
		expect(lines[1]).toContain("#10");
		expect(lines[1]).toContain("bash");
		expect(lines[1]).toContain("1s");
		expect(lines[1]).toContain("ls -la");
		expect(lines[1]).not.toContain("total 0");
	});

	test("a successful tool colors the chevron with the success token", () => {
		const lines = teamLogLines(taggingTheme, logView(toolPair(false, "total 0")));
		expect(lines[1]).toContain(`«success:${g.chevron}`);
	});

	test("a failed tool colors the chevron red and leads details with the exit code", () => {
		const lines = teamLogLines(taggingTheme, logView(toolPair(true, "boom\nExit code: 1")));
		expect(lines[1]).toContain(`«error:${g.chevron}`);
		expect(lines[1]).toContain("«error:1»");
		expect(lines[1]).toContain("1s");
		expect(lines[1]).toContain("ls -la");
	});

	test("a failure without an exit code falls back to the first result line", () => {
		const lines = teamLogLines(taggingTheme, logView(toolPair(true, "command not found\nmore context")));
		expect(lines[1]).toContain("«error:command not found»");
	});

	test("an unfinished tool stays neutral with an ellipsis in the duration slot", () => {
		const entries = [logEntry({ sequence: 10, kind: "tool_start", teammate: "implementer", epochMilliseconds: T, details: { toolCallId: "c1", toolName: "bash", args: { command: "sleep 60" } } })];
		const lines = teamLogLines(taggingTheme, logView(entries));
		expect(lines[1]).toContain(`«borderMuted:${g.chevron}`);
		expect(lines[1]).toContain(g.ellipsis);
	});

	test("groups consecutive send frames by sender and message into one message row", () => {
		const entries = [
			logEntry({ sequence: 20, kind: "send", teammate: "implementer", summary: "please review", details: { from: "main", to: "implementer" } }),
			logEntry({ sequence: 21, kind: "send", teammate: "reviewer", summary: "please review", details: { from: "main", to: "reviewer" } }),
		];
		const lines = teamLogLines(identityTheme, logView(entries));
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("1 action");
		expect(lines[0]).toContain("2 events");
		expect(lines[1]).toContain("main");
		expect(lines[1]).toContain("message");
		expect(lines[1]).toContain("implementer, reviewer");
		expect(lines[1]).toContain("please review");
	});

	test("recipients keep their owner's hue inside details", () => {
		const entries = [
			logEntry({ sequence: 20, kind: "send", teammate: "implementer", summary: "please review", details: { from: "main", to: "implementer" } }),
			logEntry({ sequence: 21, kind: "send", teammate: "reviewer", summary: "please review", details: { from: "main", to: "reviewer" } }),
		];
		const lines = teamLogLines(taggingTheme, logView(entries));
		expect(lines[1]).toContain("«accent:main");
		expect(lines[1]).toContain("«mdCode:implementer»");
		expect(lines[1]).toContain("«customMessageLabel:reviewer»");
	});

	test("deliver and ack frames never render in the collapsed view", () => {
		const entries = [
			logEntry({ sequence: 20, kind: "send", teammate: "reviewer", summary: "go", details: { from: "main", to: "reviewer" } }),
			logEntry({ sequence: 21, kind: "deliver", teammate: "reviewer", summary: "go", details: { from: "main", to: "reviewer" } }),
			logEntry({ sequence: 22, kind: "ack", teammate: "reviewer", summary: "prompt accepted" }),
		];
		const lines = teamLogLines(identityTheme, logView(entries));
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("1 action");
		expect(lines[0]).toContain("3 events");
		expect(lines[1]).not.toContain("deliver");
		expect(lines[1]).not.toContain("prompt accepted");
	});

	test("interrupt sends carry a warning chip", () => {
		const entries = [logEntry({ sequence: 20, kind: "send", teammate: "reviewer", summary: "stop", details: { from: "main", to: "reviewer", interrupt: true } })];
		const lines = teamLogLines(taggingTheme, logView(entries));
		expect(lines[1]).toContain("«warning:interrupt»");
	});

	test("a report to main renders as a message to main", () => {
		const entries = [logEntry({ sequence: 30, kind: "main_message", teammate: "implementer", summary: "all gates green" })];
		const lines = teamLogLines(taggingTheme, logView(entries));
		expect(lines[1]).toContain("message");
		expect(lines[1]).toContain("«accent:main»");
		expect(lines[1]).toContain("all gates green");
	});

	test("status rows quote word and phrase from details", () => {
		const entries = [logEntry({ sequence: 40, kind: "status", teammate: "reviewer", details: { word: "reporting", phrase: "Writing findings" } })];
		const lines = teamLogLines(identityTheme, logView(entries));
		expect(lines[1]).toContain("status");
		expect(lines[1]).toContain("reporting");
		expect(lines[1]).toContain("Writing findings");
	});

	test("an attempt opens with an ellipsis and closes in place with duration and message count", () => {
		const openOnly = teamLogLines(identityTheme, logView([logEntry({ sequence: 50, kind: "agent_start", teammate: "reviewer", epochMilliseconds: T })]));
		expect(openOnly[1]).toContain("attempt");
		expect(openOnly[1]).toContain(g.ellipsis);

		const closed = teamLogLines(
			identityTheme,
			logView([
				logEntry({ sequence: 50, kind: "agent_start", teammate: "reviewer", epochMilliseconds: T }),
				logEntry({ sequence: 58, kind: "agent_end", teammate: "reviewer", epochMilliseconds: T + 41_000, details: { messageCount: 14 } }),
			]),
		);
		expect(closed).toHaveLength(2);
		expect(closed[1]).toContain("41s");
		expect(closed[1]).toContain("14 messages");
		expect(closed[1]).not.toContain(g.ellipsis);
	});

	test.each([true, false])("final settlement cancellation=%s renders separately without implying success", (aborted) => {
		const entries = [logEntry({ sequence: 59, kind: "agent_settled", teammate: "reviewer", epochMilliseconds: T, details: { aborted } })];
		const lines = teamLogLines(taggingTheme, logView(entries));
		expect(lines[1]).toContain("run");
		expect(lines[1]).toContain(aborted ? "cancelled" : "ended");
		expect(lines[1]).toContain(aborted ? "«warning:" : "«borderMuted:");
		expect(lines[1]).not.toContain("«success:");
	});

	test("spawn rows carry model and thinking from details", () => {
		const entries = [logEntry({ sequence: 1, kind: "spawn", teammate: "reviewer", details: { model: "claude-bridge/claude-fable-5", thinking: "xhigh" } })];
		const lines = teamLogLines(identityTheme, logView(entries));
		expect(lines[1]).toContain("spawn");
		expect(lines[1]).toContain("claude-bridge/claude-fable-5");
		expect(lines[1]).toContain("xhigh");
	});

	test("an unexpected exit is red, and an orderly one stays yellow", () => {
		const row = (details: object): string => teamLogLines(taggingTheme, logView([logEntry({ kind: "exit", teammate: "reviewer", summary: "how it ended", details: { ...details } })]))[1]!;
		expect(row({ crashed: true })).toMatch(/«error:▲ *».*«error:how it ended»/);
		expect(row({})).toMatch(/«warning:▲ *».*«muted:how it ended»/);
	});

	test("a repeated actor dims", () => {
		const entries = [
			logEntry({ sequence: 60, kind: "status", teammate: "reviewer", details: { word: "working", phrase: "a" } }),
			logEntry({ sequence: 61, kind: "status", teammate: "reviewer", details: { word: "working", phrase: "b" } }),
		];
		const lines = teamLogLines(identityTheme, logView(entries));
		expect(lines[1]).not.toContain("\x1b[2m");
		expect(lines[2]).toContain("\x1b[2m");
	});

	test("header shows action and event counts, humanizes since, and keeps the cursor footer", () => {
		const since = new Date(T).toISOString();
		const entries = [logEntry({ sequence: 70, kind: "status", teammate: "reviewer", details: { word: "working", phrase: "" } })];
		const lines = teamLogLines(identityTheme, logView(entries, { totalMatched: 7, nextCursor: "before:70", filters: { kind: ["status", "error"], since } }));
		expect(lines[0]).toContain("Team Log demo-team");
		expect(lines[0]).toContain("1 action");
		expect(lines[0]).toContain("1 of 7 events");
		expect(lines[0]).toContain("kind=status,error");
		expect(lines[0]).toContain(`since ${timeOfDay(T)}`);
		expect(lines.at(-1)).toContain('cursor "before:70"');
	});

	test("renders an empty state row when nothing matched", () => {
		const lines = teamLogLines(identityTheme, { team: "demo-team", entries: [], totalMatched: 0, returned: 0 });
		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain("no matching events");
	});

	test("log rows carry no tree connectors", () => {
		const lines = teamLogLines(identityTheme, logView(toolPair(false, "total 0")));
		expect(lines[1]).not.toContain(g.tree.mid.trim());
		expect(lines[1]).not.toContain(g.tree.last.trim());
		expect(lines[1]).toStartWith("  #10");
	});

	test("opens with a day divider when the first entry is not from today", () => {
		const DAY = 86_400_000;
		const entries = [logEntry({ sequence: 10, kind: "status", teammate: "reviewer", epochMilliseconds: T - DAY, details: { word: "working", phrase: "" } })];
		const lines = teamLogLines(identityTheme, logView(entries));
		expect(lines).toHaveLength(3);
		expect(lines[1]).toContain(monthDay(T - DAY));
		expect(lines[2]).toContain("#10");
	});

	test("inserts a day divider between rows when the local day changes", () => {
		const DAY = 86_400_000;
		const entries = [
			logEntry({ sequence: 10, kind: "status", teammate: "reviewer", epochMilliseconds: T - 2 * DAY, details: { word: "working", phrase: "" } }),
			logEntry({ sequence: 11, kind: "status", teammate: "reviewer", epochMilliseconds: T, details: { word: "done", phrase: "" } }),
		];
		const lines = teamLogLines(identityTheme, logView(entries));
		expect(lines).toHaveLength(5);
		expect(lines[1]).toContain(monthDay(T - 2 * DAY));
		expect(lines[2]).toContain("#10");
		expect(lines[3]).toContain(monthDay(T));
		expect(lines[4]).toContain("#11");
	});

	test("a same-day log renders no day divider", () => {
		const lines = teamLogLines(identityTheme, logView(toolPair(false, "total 0")));
		expect(lines).toHaveLength(2);
		expect(lines.join("\n")).not.toContain(monthDay(T));
	});

	describe("row time (issue 37)", () => {
		const MINUTE = 60_000;
		const statusAt = (sequence: number, epochMilliseconds: number) =>
			logEntry({ sequence, kind: "status", teammate: "reviewer", epochMilliseconds, details: { word: "working", phrase: "" } });
		const rowTime = (line: string) => line.slice("  #10 ".length, line.indexOf(" reviewer")).trim();

		test.each([
			["44 minutes", 44 * MINUTE + 59_000, "44m"],
			["1 minute", MINUTE, "1m"],
			["30 seconds", 30_000, "now"],
			["59 minutes 59 seconds", 60 * MINUTE - 1_000, "59m"],
		])("a row %s old shows short relative time", (_label, age, expected) => {
			const lines = teamLogLines(identityTheme, logView([statusAt(10, T - age)]));
			expect(rowTime(lines[1]!)).toBe(expected);
		});

		test.each([
			["exactly 1 hour", 60 * MINUTE],
			["3 hours", 180 * MINUTE],
		])("a row %s old keeps absolute time", (_label, age) => {
			const lines = teamLogLines(identityTheme, logView([statusAt(10, T - age)]));
			expect(rowTime(lines[1]!)).toBe(timeOfDay(T - age));
		});

		test("mixed relative and absolute rows keep the actor column aligned", () => {
			const lines = teamLogLines(identityTheme, logView([statusAt(10, T - 2 * 60 * MINUTE), statusAt(11, T - 5 * MINUTE), statusAt(12, T)]));
			const actorColumns = lines.slice(1).map((line) => stripAnsi(line).indexOf("reviewer"));
			expect(actorColumns).toEqual([actorColumns[0]!, actorColumns[0]!, actorColumns[0]!]);
			expect(lines[2]).toContain(" 5m ");
			expect(lines[3]).toContain(" now ");
		});

		test("the team_log tool renderer shows the same relative row time as the overlay", () => {
			setSystemTime(new Date(T));
			try {
				const text = renderTeamToolResult(
					"team_log",
					{ details: { teams: [{ teamName: "demo-team", teamId: "id-1", roster: ["reviewer"], entries: [statusAt(10, T - 2 * 60 * MINUTE), statusAt(11, T - 12 * MINUTE)], totalMatched: 2 }] } },
					{ expanded: false },
					identityTheme,
					{},
				).render(200).join("\n");
				expect(text).toContain(`#10 ${timeOfDay(T - 2 * 60 * MINUTE)}`);
				expect(text).toMatch(/#11 12m\s/);
			} finally {
				setSystemTime();
			}
		});
	});
});

describe("teamMessageLines", () => {
	test("renders a speech header and quote-barred full body", () => {
		const lines = teamMessageLines(identityTheme, {
			team: "demo-team",
			from: "reviewer",
			sentAt: new Date(Date.now() - 12.5 * 60_000).toISOString(),
			message: "Checkpoint verified.\n\nWaiting for the final gate.",
		}).map(teamLineText);
		expect(lines[0]).toContain(g.diamond);
		expect(lines[0]).toContain(`reviewer ${g.arrow} main`);
		expect(lines[0]).toContain("demo-team");
		expect(lines[0]).toEndWith(`demo-team${g.dot}7 words`);
		expect(lines[0]).not.toContain("ago");
		expect(lines).toHaveLength(4);
		expect(lines[1]).toContain(g.codeBar);
		expect(lines[1]).toContain("Checkpoint verified.");
		expect(lines[3]).toContain("Waiting for the final gate.");
	});

	test("shows the message's word count instead of its sent time (issue 82)", () => {
		const lines = teamMessageLines(identityTheme, {
			team: "demo-team",
			from: "reviewer",
			sentAt: new Date().toISOString(),
			message: "hi",
		}).map(teamLineText);
		expect(lines[0]).toEndWith(`demo-team${g.dot}1 word`);
		expect(lines[0]).not.toContain("just now");
	});
});

describe("renderTeamMessage", () => {
	test("returns undefined without well-formed details so the default renderer takes over", () => {
		expect(renderTeamMessage({ details: undefined }, { expanded: false }, identityTheme)).toBeUndefined();
		expect(renderTeamMessage({ details: { team: "demo" } }, { expanded: false }, identityTheme)).toBeUndefined();
	});

	test("returns a component for well-formed details", () => {
		const component = renderTeamMessage({ details: { team: "demo", from: "reviewer", sentAt: "July 16, 22:49:46", message: "hi" } }, { expanded: false }, identityTheme);
		expect(component?.render(80)[0]).toContain("reviewer");
	});

	test("the chat header shows the word count, not the sent time (issue 82)", () => {
		const details = { team: "demo", from: "reviewer", sentAt: new Date().toISOString(), message: "Checkpoint verified.\n\nWaiting for **the** final gate." };
		const header = renderTeamMessage({ details }, { expanded: false }, taggingTheme, identityMarkdownTheme)!.render(120)[0]!;
		expect(header).toContain(`«dim:${g.dot}demo${g.dot}7 words»`);
		expect(header).not.toContain("just now");
	});

	test.each([undefined, identityMarkdownTheme])("the notice of a hard failure has a red diamond and bar, any other message has the usual ones", (markdownTheme) => {
		const draw = (failed?: true): string => renderTeamMessage({ details: { team: "demo", from: "runtime", sentAt: new Date().toISOString(), message: "It ended.", failed } }, { expanded: false }, taggingTheme, markdownTheme)!.render(200).join("\n");
		expect(draw(true).match(/«(error|accent):/g)).toEqual(["«error:", "«error:"]);
		expect(draw().match(/«(error|accent):/g)).toEqual(["«accent:", "«accent:"]);
	});

	test("colors the sender from the session roster", () => {
		const component = renderTeamMessage(
			{ details: { team: "demo", from: "reviewer", sentAt: "July 16, 22:49:46", message: "hi" } },
			{ expanded: false },
			taggingTheme,
			identityMarkdownTheme,
			["implementer", "reviewer"],
		);
		expect(component?.render(80)[0]).toContain("«customMessageLabel:reviewer»");
	});

	const longDetails = { team: "demo", from: "reviewer", sentAt: "July 16, 22:49:46", message: "one\ntwo\nthree\nfour\nfive" };

	test.each([
		["markdown", identityMarkdownTheme],
		["plain", undefined],
	])("collapsed %s view previews three body lines with an expand hint", (_label, markdownTheme) => {
		const lines = renderTeamMessage({ details: longDetails }, { expanded: false }, identityTheme, markdownTheme)!.render(80);
		expect(lines).toHaveLength(5);
		expect(lines.join("\n")).not.toContain("four");
		expect(lines[4]).toContain("2 more lines");
		expect(lines[4]).toContain("ctrl+o to expand");
	});

	test.each([
		["markdown", identityMarkdownTheme],
		["plain", undefined],
	])("expanded %s view shows the full body without a hint", (_label, markdownTheme) => {
		const lines = renderTeamMessage({ details: longDetails }, { expanded: true }, identityTheme, markdownTheme)!.render(80);
		expect(lines.join("\n")).toContain("five");
		expect(lines.join("\n")).not.toContain("ctrl+o");
	});
});

describe("collapsed Markdown bodies render only what they show (issue 76)", () => {
	const words = "word ".repeat(2000);
	const boldMarkdownTheme = { ...identityMarkdownTheme, bold: (text: string) => `<b>${text}</b>` };
	const message = (text: string) => ({ team: "demo", from: "reviewer", sentAt: "12:00:00", message: text });
	const collapsed = (text: string, width = 80, markdownTheme: MarkdownTheme = boldMarkdownTheme) =>
		renderTeamMessage({ details: message(text) }, { expanded: false }, identityTheme, markdownTheme)!.render(width);
	const send = (text: string, expanded: boolean) => renderTeamToolResult(
		"team_send_message", { details: { published: true } }, { expanded }, identityTheme, { args: { targets: ["builder"], message: text } }, boldMarkdownTheme,
	).render(80);

	test.each([
		["Foo **bar ... baz", `Foo **bar ${words}baz** qux`, "Foo **bar"],
		["Foo **bar baz ... qux**", `Foo **bar baz ${words}qux**`, "Foo **bar baz"],
	])("an opening ** whose closing ** is cut off is literal, not bold: %s", (_example, text, shown) => {
		for (const lines of [collapsed(text), send(text, false)]) {
			expect(lines.join("\n")).not.toContain("<b>");
			expect(lines[1]).toContain(shown);
		}
	});

	test("a complete bold span above the cut still renders: Foo **bar baz** ... qux", () => {
		for (const lines of [collapsed(`Foo **bar baz** ${words}qux`), send(`Foo **bar baz** ${words}qux`, false)]) {
			expect(lines[1]).toContain("Foo <b>bar baz</b>");
		}
	});

	test("a cut message shows three wrapped rows and a hint without a count", () => {
		for (const width of [80, 40, 12]) {
			const lines = collapsed(`Foo **bar ${words}baz**`, width);
			expect(lines).toHaveLength(5);
			for (const line of lines) expect(visibleLength(line)).toBeLessThanOrEqual(width);
			expect(stripAnsi(lines[4]!)).toContain(`${g.ellipsis} more`);
		}
		expect(stripAnsi(collapsed(`Foo **bar ${words}baz**`, 40)[4]!)).toEndWith(`${g.ellipsis} more lines${g.dot}ctrl+o to expand`);
	});

	test("the shown rows wrap as they would in the full message", () => {
		const text = `One plain paragraph ${words}`;
		const full = renderTeamMessage({ details: message(text) }, { expanded: true }, identityTheme, boldMarkdownTheme)!.render(40);
		expect(collapsed(text, 40).slice(0, 4)).toEqual(full.slice(0, 4));
	});

	test.each([
		[60, 150],
		[80, 168],
	])("a complete link with a long URL inside the shown rows renders as its label (width %i, URL %i characters)", (width, urlLength) => {
		const url = `https://github.com/${"a".repeat(urlLength - 19)}`;
		for (let sentences = 0; sentences < 40; sentences++) {
			const text = `${"Reviewed the change. ".repeat(sentences)}The [full diff](${url}) is small.\n\n${"More detail. ".repeat(100)}`;
			const shown = collapsed(text, width).slice(1, 4);
			const full = renderTeamMessage({ details: message(text) }, { expanded: true }, identityTheme, boldMarkdownTheme)!.render(width).slice(1, 4);
			expect(shown.join("\n"), `${sentences} sentences`).not.toContain("](");
			if (full.join("\n").includes("full diff is small.")) expect(shown, `${sentences} sentences`).toEqual(full);
		}
	});

	test("a head that renders three rows or fewer grows until the shown rows fill", () => {
		const text = `<!-- ${"c ".repeat(400)} -->\n\nVisible paragraph one.\n\nTwo.\n\nThree.\n\nFour.`;
		const full = renderTeamMessage({ details: message(text) }, { expanded: true }, identityTheme, boldMarkdownTheme)!.render(60);
		const lines = collapsed(text, 60);
		expect(lines.join("\n")).toContain("Visible paragraph one.");
		expect(lines.slice(0, 4)).toEqual(full.slice(0, 4));
	});

	test("a message the preview covers whole keeps the exact hidden count", () => {
		const lines = collapsed("**one**\ntwo\nthree\nfour\nfive");
		expect(lines[1]).toContain("<b>one</b>");
		expect(lines[4]).toContain("2 more lines");
	});

	test("redraw cost: a 2,000-line message parses about a preview's worth of lines when collapsed", () => {
		let codeSpans = 0;
		const counting = { ...identityMarkdownTheme, code: (text: string) => { codeSpans++; return text; } };
		const text = Array.from({ length: 2_000 }, (_, index) => `\`line ${index}\` text`).join("\n");
		collapsed(text, 80, counting);
		expect(codeSpans).toBeLessThanOrEqual(50);
		codeSpans = 0;
		renderTeamMessage({ details: message(text) }, { expanded: true }, identityTheme, counting)!.render(80);
		expect(codeSpans).toBe(2_000);
	});

	test("the expanded view, the saved message and the model's copy stay byte-identical", () => {
		const text = `Foo **bar ${words}baz** qux\n\n\`\`\`ts\nconst x = 1;\n\`\`\``;
		const custom = { customType: "team-message", content: `[reviewer] ${text}`, display: true, details: message(text) };
		const before = structuredClone(custom);
		renderTeamMessage(custom, { expanded: false }, identityTheme, boldMarkdownTheme)!.render(80);
		const expanded = renderTeamMessage(custom, { expanded: true }, identityTheme, boldMarkdownTheme)!.render(80);
		expect(custom).toEqual(before);
		const bar = `  ${g.codeBar} `;
		const fullBody = new Markdown(text, 0, 0, boldMarkdownTheme).render(80 - visibleLength(bar)).map((line) => `${bar}${line}`);
		expect(expanded.slice(1).map((line) => stripAnsi(line).trimEnd())).toEqual(fullBody.map((line) => stripAnsi(line).trimEnd()));
		expect(expanded.join("\n")).toContain("<b>bar ");
	});
});

describe("renderTeamToolResult", () => {
	test("renders the call header with the error in red on failure", () => {
		const component = renderTeamToolResult(
			"team_send_message",
			{ isError: true, content: [{ type: "text", text: "Unknown teammate(s) in demo-team: main" }] } as never,
			{ expanded: false },
			taggingTheme,
			{ args: { targets: ["main"], message: "hi" }, isError: true },
		);
		const line = component.render(400)[0]!;
		expect(line).toContain("Team Send");
		expect(line).toContain("«error:Unknown teammate(s) in demo-team: main»");
	});

	describe("a failure: red bullet, first line red, the rest under Ctrl+O", () => {
		const firstLine = 'team runtime rejected team_send_message: Unknown target "main".';
		const errorText = `${firstLine}\nAvailable choices: renderer-mocks (team), mocks.\nPass the intended ID in targets.`;
		const failedSend = (text: string, expanded: boolean) => renderTeamToolResult(
			"team_send_message",
			{ isError: true, content: [{ type: "text", text }] } as never,
			{ expanded },
			taggingTheme,
			{ args: { targets: ["main"], message: "hi" }, isError: true },
		);
		const headerRow = `«error:${g.bullet}»«text:Team Send »«muted:${g.arrow} »«accent:main»«dim:${g.dot}»«muted:1 word»«dim:${g.dot}»«error:${firstLine}»`;

		test("collapsed shows the bullet in error red and only the first line", () => {
			expect(failedSend(errorText, false).render(400)).toEqual([headerRow]);
		});

		test("expanded shows every line, the rest in error red under the label", () => {
			expect(failedSend(errorText, true).render(400)).toEqual([
				headerRow,
				"  «error:Available choices: renderer-mocks (team), mocks.»",
				"  «error:Pass the intended ID in targets.»",
			]);
		});

		test("a one-line error shows once when expanded", () => {
			expect(failedSend(firstLine, true).render(400)).toEqual([headerRow]);
		});

		test("an expanded line too long for the width wraps under the label", () => {
			const rows = renderTeamToolResult(
				"team_send_message",
				{ isError: true, content: [{ type: "text", text: `${firstLine}\n${"word ".repeat(20)}` }] } as never,
				{ expanded: true },
				identityTheme,
				{ args: { targets: ["main"], message: "hi" }, isError: true },
			).render(30);
			const restRows = rows.slice(rows.findIndex((row) => row.startsWith("  word")));
			expect(restRows.length).toBeGreaterThan(1);
			for (const row of restRows) expect(row).toMatch(/^ {2}word/);
		});

		test("Context Window Usage fails the same way", () => {
			const failed = (expanded: boolean) => renderContextUsageResult(
				{ isError: true, content: [{ type: "text", text: "Context use is unknown.\nThe model reported no usage yet." }] },
				{ expanded },
				taggingTheme,
				{ isError: true },
				"main",
				[],
			).render(400);
			const header = `«error:${g.bullet}»«text:Context Window Usage»«dim:${g.dot}»«error:Context use is unknown.»`;
			expect(failed(false)).toEqual([header]);
			expect(failed(true)).toEqual([header, "  «error:The model reported no usage yet.»"]);
		});

		test("a success row is unchanged", () => {
			const rows = renderTeamToolResult(
				"team_shutdown",
				{ details: { teamName: "demo-team", agentContext: [{ name: "implementer", contextPercent: 40 }, { name: "reviewer" }] } },
				{ expanded: true },
				taggingTheme,
				{ args: { team: "demo-team" } },
				undefined,
				["implementer", "reviewer"],
			).render(400);
			expect(rows).toEqual([
				`«toolBullet:${g.bullet}»«text:Team Shutdown »«accent:demo-team»«dim:${g.dot}»«muted:2 teammates stopped»`,
				"«muted:  └─ »«mdCode:implementer» «success:▄40%»«muted: context»«muted: · »«customMessageLabel:reviewer»",
			]);
		});
	});

	test("colors Team Send recipients when rendering a Markdown body", () => {
		const component = renderTeamToolResult(
			"team_send_message",
			{ details: { published: true } },
			{ expanded: false },
			taggingTheme,
			{ args: { targets: ["implementer", "reviewer"], message: "Please review.", interrupt: false } },
			identityMarkdownTheme,
			["implementer", "reviewer"],
		);
		const header = component.render(200)[0];
		expect(header).toContain("«mdCode:implementer»");
		expect(header).toContain("«customMessageLabel:reviewer»");
	});

	test("right-aligns Team Status timestamps and truncates phrases to the remaining width", () => {
		const width = 60;
		const component = renderTeamToolResult(
			"team_status",
			{
				details: {
					teamName: "demo-team",
					status: {
						afterword: {
							word: "completed",
							phrase: "Translated and verified the afterword; no non-English prose remains",
							updated: todayAt(10, 12),
						},
						readme: { word: "completed", phrase: "Verified README", updated: todayAt(9, 58) },
					},
				},
			},
			{ expanded: false },
			identityTheme,
			{},
		);
		const rows = component.render(width).slice(1).filter((_row, index) => index % 3 === 1);
		const plainRows = rows.map(stripAnsi);

		expect(rows).toHaveLength(2);
		for (const row of rows) expect(visibleLength(row)).toBe(stableRenderWidth(width));
		expect(plainRows[0]).toEndWith("10:12am");
		expect(plainRows[1]).toEndWith(" 9:58am");
		for (const row of plainRows) expect(row).not.toContain(" · ");
		expect(plainRows[0]).toContain(g.ellipsis);
		expect(plainRows[0]).not.toContain("no non-English prose remains");
	});

	test("translates Team Resume result details into restored and restarted rows", () => {
		const component = renderTeamToolResult(
			"team_resume",
			{ startIdle: true,
				details: {
					teamName: "demo-team",
					teammates: [
						{ name: "scout", teammateId: "scout-session", contextRestored: true, live: true, active: false },
						{ name: "reviewer", teammateId: "reviewer-session", contextRestored: false, live: true, active: false },
						{ name: "release", teammateId: "release-session", live: true, active: true },
					],
					status: { main: {}, scout: {}, reviewer: {}, release: {} },
				},
			},
			{ expanded: false },
			taggingTheme,
			{ args: { team: "session-id-demo-team" } },
			undefined,
			["scout", "reviewer"],
		);
		const lines = component.render(200);
		expect(lines[0]).toContain("2 of 3 resumed");
		expect(lines[1]).toContain("«mdCode:scout");
		expect(lines[1]).toContain("«success:resumed");
		expect(lines[2]).toContain("history restored");
		expect(lines[3]).toContain("«customMessageLabel:reviewer»");
		expect(lines[3]).toContain("«warning:restarted");
		expect(lines[4]).toContain("empty session");
		expect(lines[5]).toContain("release");
		expect(lines[5]).toContain("working");
	});

	test("keeps a teammate color consistent across Team Status and Team Log", () => {
		const roster = ["implementer", "reviewer"];
		const status = renderTeamToolResult(
			"team_status",
			{ details: { teamName: "demo-team", status: { reviewer: { word: "working", phrase: "Reviewing", updated: "July 16, 23:01:10" } } } },
			{ expanded: false },
			taggingTheme,
			{},
			undefined,
			roster,
		);
		const log = renderTeamToolResult(
			"team_log",
			{
				details: {
					teams: [{ teamName: "demo-team", teamId: "demo-id",
					roster: ["reviewer", "implementer"],
					entries: [logEntry({ teammate: "reviewer" })],
					totalMatched: 1,
					}],
				},
			},
			{ expanded: false },
			taggingTheme,
			{},
			undefined,
			roster,
		);
		expect(status.render(200).join("\n")).toContain("«customMessageLabel:reviewer»");
		expect(log.render(200).join("\n")).toContain("«customMessageLabel:reviewer»");
	});
});

describe("renderTeamToolCall", () => {
	test("shows a static warning indicator only while the tool is pending", () => {
		const component = renderTeamToolCall("team_list", {}, taggingTheme, { executionStarted: true, isPartial: true });
		const expected = `«warning:${g.bullet}»`;
		expect(component.render(200)[0]).toStartWith(expected);
		component.invalidate();
		expect(component.render(100)[0]).toStartWith(expected);
		expect(renderTeamToolCall("team_list", {}, taggingTheme, { executionStarted: false, isPartial: true }).render(200)).toEqual([]);
		expect(renderTeamToolCall("team_list", {}, taggingTheme, { executionStarted: true, isPartial: false }).render(200)).toEqual([]);
	});

	test("renders multiple Team Log kinds as one OR filter", () => {
		const component = renderTeamToolCall(
			"team_log",
			{ targets: ["demo-team"], kind: ["status", "error"] },
			taggingTheme,
			{ executionStarted: true, isPartial: true },
		);
		expect(component.render(200)[0]).toContain("«dim:kind=status,error»");
	});

	test("colors a Team Log target from the session roster", () => {
		const component = renderTeamToolCall(
			"team_log",
			{ targets: ["reviewer"] },
			taggingTheme,
			{ executionStarted: true, isPartial: true },
			["implementer", "reviewer"],
		);
		expect(component.render(200)[0]).toContain("«customMessageLabel:reviewer»");
	});
});

describe("TeamLines", () => {
	test("clips each logical line to the render width when collapsed", () => {
		const component = new TeamLines(["x".repeat(120)], "clip");
		const rendered = component.render(40);
		expect(rendered).toHaveLength(1);
		expect(stripAnsi(rendered[0]!).length).toBeLessThanOrEqual(40);
		expect(rendered[0]).toContain(g.ellipsis);
	});

	test("wraps logical lines when expanded", () => {
		const component = new TeamLines(["word ".repeat(30).trim()], "wrap");
		expect(component.render(40).length).toBeGreaterThan(1);
	});

	test("re-applies the quote-bar prefix to wrapped continuation lines", () => {
		const component = new TeamLines([{ prefix: `  ${g.codeBar} `, text: "word ".repeat(30).trim() }], "wrap");
		const rendered = component.render(40);
		expect(rendered.length).toBeGreaterThan(1);
		for (const line of rendered) expect(line).toStartWith(`  ${g.codeBar} `);
	});
});

describe("markdown views in a narrow terminal", () => {
	const NARROW = 54;
	const VERY_NARROW = 9;

	function assertLinesFit(lines: string[], width: number): void {
		for (const line of lines) expect(visibleLength(line)).toBeLessThanOrEqual(width);
	}

	test("a teammate message header is clipped instead of overflowing", () => {
		const component = renderTeamMessage(
			{ details: { team: "narrow-terminal-repro", from: "navigator", sentAt: "July 31, 01:39:01", message: "Working directory report." } },
			{ expanded: false },
			identityTheme,
			identityMarkdownTheme,
		)!;
		const rendered = component.render(NARROW);
		expect(visibleLength(rendered[0]!)).toBeGreaterThan(NARROW - 5);
		for (const line of rendered) expect(visibleLength(line)).toBeLessThanOrEqual(NARROW);
	});

	test("a team send header is clipped instead of overflowing", () => {
		const component = renderTeamToolResult(
			"team_send_message",
			{ details: { published: true } },
			{ expanded: false },
			identityTheme,
			{ args: { targets: ["surveyor", "navigator", "quartermaster"], message: "x".repeat(1200) } },
			identityMarkdownTheme,
		);
		for (const line of component.render(NARROW)) expect(visibleLength(line)).toBeLessThanOrEqual(NARROW);
	});

	test("team spawn call and result fit a nine-column render width", () => {
		const args = { teamName: "visible-team", teammates: [{ name: "reviewer", model: "fake-model", thinking: "low" }] };
		const call = renderTeamToolCall("team_spawn", args, identityTheme, { executionStarted: true, isPartial: true });
		const result = renderTeamToolResult("team_spawn", { details: { teamName: "visible-team", teammates: args.teammates } }, { expanded: false }, identityTheme, { args });
		assertLinesFit(call.render(VERY_NARROW), VERY_NARROW);
		assertLinesFit(result.render(VERY_NARROW), VERY_NARROW);
	});

	test("shared prefixed rows and message bodies fit a nine-column render width", () => {
		assertLinesFit(new TeamLines([{ prefix: `  ${g.codeBar} `, text: "hello" }], "wrap").render(VERY_NARROW), VERY_NARROW);
		const send = renderTeamToolResult("team_send_message", { details: { published: true } }, { expanded: false }, identityTheme, { args: { targets: ["reviewer"], message: "hello" } }, identityMarkdownTheme);
		const message = renderTeamMessage({ details: { team: "team", from: "reviewer", sentAt: "12:00:00", message: "hello" } }, { expanded: false }, identityTheme, identityMarkdownTheme);
		assertLinesFit(send.render(VERY_NARROW), VERY_NARROW);
		assertLinesFit(message!.render(VERY_NARROW), VERY_NARROW);
	});

	test("keeps the composed in-progress Team Spawn row within a nine-column render width", () => {
		const toolDefinition = (name: "team_send_message" | "team_spawn") => ({
			name,
			label: name,
			description: name,
			parameters: {},
			renderShell: "self" as const,
			renderCall: (args: Record<string, unknown>, theme: ThemeLike, context: { executionStarted?: boolean; isPartial?: boolean; cwd?: string }) => renderTeamToolCall(name, args, theme, context),
			renderResult: (result: { isError?: boolean; details?: unknown }, options: { expanded: boolean }, theme: ThemeLike, context: { args?: Record<string, unknown>; isError?: boolean; cwd?: string }) =>
				renderTeamToolResult(name, result, options, theme, context, name === "team_send_message" ? identityMarkdownTheme : undefined),
		});
		const ui = { requestRender() {} } as unknown as TUI;
		const send = new ToolExecutionComponent(
			"team_send_message",
			"send-call",
			{ targets: ["alpha"], message: "START_POC_20260808" },
			undefined,
			toolDefinition("team_send_message") as never,
			ui,
			process.cwd(),
		);
		send.markExecutionStarted();
		send.updateResult({ content: [{ type: "text", text: "published" }], details: { published: true }, isError: false });

		const spawn = new ToolExecutionComponent(
			"team_spawn",
			"spawn-call",
			{ teamName: "visible-team", teammates: [{ name: "alpha", model: "fake-model", thinking: "low" }] },
			undefined,
			toolDefinition("team_spawn") as never,
			ui,
			process.cwd(),
		);
		spawn.markExecutionStarted();

		const composed = new Container();
		composed.addChild(send);
		composed.addChild(spawn);
		assertLinesFit(composed.render(VERY_NARROW), VERY_NARROW);
	});
});

describe("teammate pane (issue 51)", () => {
	/** The tools a plain teammate (no canManageOwnTeams) registers, keyed by name. */
	function plainTeammateTools(): Map<string, ToolDefinition> {
		const tools = new Map<string, ToolDefinition>();
		const api = {
			on: () => undefined,
			registerMessageRenderer: () => undefined,
			registerToolRenderer: () => undefined,
			events: { on: () => () => undefined, emit: () => undefined },
			registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		} as unknown as ExtensionAPI;
		registerChildTools(api, {
			callbackUrl: "http://127.0.0.1:1/callback",
			callbackToken: "unused",
			teamName: "context-engineering",
			teammateName: "context-engineer",
			processId: "test-process",
			participants: ["context-engineer", "reviewer", "main"],
			canManageOwnTeams: false,
		});
		return tools;
	}

	type PaneResult = { text: string; details?: Record<string, unknown>; isError: boolean };

	/** What Pi's own tool row draws in the teammate's pane: the pending call, or the call with its result. */
	function teammatePane(toolName: string, args: Record<string, unknown>, result?: PaneResult, expanded = false): string {
		const component = new ToolExecutionComponent(
			toolName,
			`${toolName}-call`,
			args,
			undefined,
			plainTeammateTools().get(toolName),
			{ requestRender() {} } as unknown as TUI,
			process.cwd(),
		);
		component.markExecutionStarted();
		if (result) component.updateResult({ content: [{ type: "text", text: result.text }], details: result.details ?? {}, isError: result.isError });
		component.setExpanded(expanded);
		return component.render(120).map(stripAnsi).join("\n");
	}

	const jsonResult = (payload: Record<string, unknown>): PaneResult => ({ text: JSON.stringify(payload, null, 2), details: payload, isError: false });
	const statusArgs = { gerund: "mapping", phrase: "Working with Gilad" };

	test("a teammate's team_status result renders as Team Status, not as its raw JSON", () => {
		const payload = {
			teamName: "context-engineering",
			teamId: "01a1ed71-context-engineering",
			status: {
				"context-engineer": { word: "mapping", phrase: "Working with Gilad", updated: new Date().toISOString() },
				main: { word: "available", phrase: "Main agent", updated: new Date().toISOString() },
			},
		};

		const pane = teammatePane("team_status", statusArgs, jsonResult(payload));

		expect(pane).toContain("Team Status context-engineering");
		expect(pane).toContain("Working with Gilad");
		expect(pane).not.toContain('"teamName"');
	});

	test("a teammate's pending team_status names its parent team, the only team it can act on", () => {
		const pane = teammatePane("team_status", statusArgs);

		expect(pane).toContain("Team Status context-engineering");
		expect(pane).not.toContain("all teams");
	});

	test("a teammate's failed team_status names its parent team beside the error", () => {
		const pane = teammatePane("team_status", statusArgs, { text: "team runtime rejected team_status: 500 Timed out", isError: true });

		expect(pane).toContain("Team Status context-engineering");
		expect(pane).toContain("team runtime rejected team_status: 500 Timed out");
		expect(pane).not.toContain("all teams");
	});

	test("a teammate's team_send_message result renders as Team Send, not as its raw JSON", () => {
		const payload = { published: true, teams: [{ teamName: "context-engineering", teamId: "01a1ed71-context-engineering", status: {} }], instruction: "Do not wait for replies. Teammates will message you back." };

		const pane = teammatePane("team_send_message", { targets: ["reviewer"], message: "Please review the atlas." }, jsonResult(payload));

		expect(pane).toContain(`Team Send ${g.arrow} reviewer`);
		expect(pane).toContain("Please review the atlas.");
		expect(pane).not.toContain('"published"');
	});

	test("a teammate's get_context_window_usage renders its own meter row under its own name", () => {
		const pane = teammatePane("get_context_window_usage", {}, { text: "You have used 41k tokens out of 272k available (15%).", details: {}, isError: false });

		expect(pane.split("\n").slice(1)).toEqual([
			"● Context Window Usage · 1 agent",
			"  └─ context-engineer  ━━━─────────────────  15%  41k of 272k · 231k left",
		]);
	});
});
