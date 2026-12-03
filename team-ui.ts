import { stripVTControlCharacters } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, SelectList, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type SelectItem, type TUI } from "@earendil-works/pi-tui";

import {
	memberRows,
	relativeTimeText,
	clipTeamLines,
	foldLogEntries,
	logBodyParts,
	logBodyRows,
	teamMessageHeader,
	type CodeModeLogRow,
	type TeammateView,
	type TeamMessageDetails,
	type TeamStatusView,
	type ThemeLike,
} from "./render.ts";
import { glyphs } from "./render-support/glyphs.ts";
import { PreviewMarkdown } from "./team-preview.ts";
import type { TeamLogEntry, TeamLogKind } from "./teamlog.ts";

export interface TeamSnapshot {
	name: string;
	created: string;
	roster: string[];
	statuses: Record<string, TeamStatusView>;
	teammates: Record<string, TeammateView>;
	log: TeamLogEntry[];
	working?: { count: number; pulse: string };
}

export type TeamSnapshotSource = () => readonly TeamSnapshot[];

const RECENT_STATUS_LIMIT = 5;
/** A fact row, the status phrase row, and an empty row before the next member. */
const STATUS_ROWS_PER_MEMBER = 3;
/** Messages keeps its sender row, one body row, and the omission marker inside its borders. */
const MESSAGES_MINIMUM_HEIGHT = 5;
/** Team Log keeps one row inside its borders. */
const LOG_MINIMUM_HEIGHT = 3;

type ZoomableWidget = "messages" | "log";

interface WidgetView {
	title: string;
	lines: string[];
	markedLine?: number;
	hint?: string;
}

interface OpenLogOutput {
	row: CodeModeLogRow;
	text: string;
	offset: number;
	wrapped?: { width: number; lines: string[] };
}
const LIVE_REFRESH_INTERVAL_MILLISECONDS = 500;
const MESSAGE_LOG_KINDS = new Set<TeamLogKind>(["send", "deliver", "ack", "main_message"]);

const overlayOptions = {
	overlay: true,
	overlayOptions: { anchor: "center", width: "90%", maxHeight: "90%" },
} as const;

/** @example savedOutputText({ content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] }) // "one\ntwo" */
function savedOutputText(result: unknown): string {
	const content = (result as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	const text = content.flatMap((part: { type?: unknown; text?: unknown } | null) =>
		part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
	).join("\n");
	return stripVTControlCharacters(text).replace(/\r\n/g, "\n").replace(/\t/g, "    ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
}

function teamMessage(entry: TeamLogEntry): TeamMessageDetails | undefined {
	if (entry.kind !== "send" && entry.kind !== "main_message") return undefined;
	const details = entry.details as { from: string; to: string; message: string };
	return {
		team: entry.team,
		from: entry.kind === "main_message" ? entry.teammate! : details.from,
		to: entry.kind === "main_message" ? "main" : details.to,
		sentAt: entry.timestamp,
		message: details.message,
	};
}

/** middleTruncateToWidth("abcdefghij", 7) === "abc…hij" */
function middleTruncateToWidth(text: string, width: number, pad = false): string {
	const targetWidth = Math.max(0, width);
	const textWidth = visibleWidth(text);
	if (textWidth <= targetWidth) return pad ? `${text}${" ".repeat(targetWidth - textWidth)}` : text;
	if (targetWidth === 0) return "";

	const ellipsis = "…";
	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth >= targetWidth) return truncateToWidth(ellipsis, targetWidth, "", pad);

	const retainedWidth = targetWidth - ellipsisWidth;
	const leftWidth = Math.ceil(retainedWidth / 2);
	const rightWidth = Math.floor(retainedWidth / 2);
	const left = sliceByColumn(text, 0, leftWidth, true);
	const right = sliceByColumn(text, textWidth - rightWidth, rightWidth, true);
	const reset = text.includes("\x1b") ? "\x1b[0m" : "";
	const result = `${left}${reset}${ellipsis}${reset}${right}`;
	return pad ? `${result}${" ".repeat(Math.max(0, targetWidth - visibleWidth(result)))}` : result;
}

/** Keeps the most recently updated status first. */
function recentStatuses(statuses: Record<string, TeamStatusView>, limit: number): Array<[string, TeamStatusView]> {
	return Object.entries(statuses)
		.sort(([, left], [, right]) => Date.parse(right.updated) - Date.parse(left.updated))
		.slice(0, limit);
}

type MessageBodyLine = { prefix: string; text: string; markdown?: true };
type MessageLine = string | MessageBodyLine;

/** messageBodyLines("```\ncode\n```\ntext", "").map((line) => !!line.markdown) -> [false, false, false, true] */
function messageBodyLines(message: string, prefix: string): MessageBodyLine[] {
	let fence: string | undefined;
	return message.split(/\r?\n/).map((text) => {
		const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
		const marker = match?.[1];
		const info = match?.[2] ?? "";
		if (fence) {
			if (marker?.startsWith(fence) && !info.trim()) fence = undefined;
			return { prefix, text };
		}
		if (marker && (marker.startsWith("~") || !info.includes("`"))) {
			fence = marker;
			return { prefix, text };
		}
		return { prefix, text, markdown: true };
	});
}

function limitMessageRows(lines: MessageLine[], height: number): MessageLine[] {
	if (lines.length <= height) return lines;
	if (height <= 0) return [];
	if (height === 1) return [lines[0]!];
	if (height === 2) return [lines[0]!, `… ${lines.length - 1} message lines omitted …`];

	const body = lines.slice(1);
	const retainedBodyRows = height - 2;
	const leadingRows = Math.ceil(retainedBodyRows / 2);
	const trailingRows = Math.floor(retainedBodyRows / 2);
	return [
		lines[0]!,
		...body.slice(0, leadingRows),
		`… ${body.length - retainedBodyRows} message lines omitted …`,
		...(trailingRows > 0 ? body.slice(-trailingRows) : []),
	];
}

interface MessageLineSelection {
	lines: MessageLine[];
	messageCount: number;
}

/** Selects groups from newest to oldest, formatting only the groups that reach the height boundary. */
function selectNewestMessageLines(messages: TeamMessageDetails[], height: number, linesFor: (message: TeamMessageDetails) => MessageLine[]): MessageLineSelection {
	const selectedGroups: MessageLine[][] = [];
	let remainingHeight = height;

	for (let index = messages.length - 1; index >= 0 && remainingHeight > 0; index--) {
		const group = linesFor(messages[index]!);
		const separatorHeight = selectedGroups.length > 0 ? 1 : 0;
		if (group.length + separatorHeight <= remainingHeight) {
			selectedGroups.unshift(group);
			remainingHeight -= group.length + separatorHeight;
			continue;
		}
		if (selectedGroups.length === 0) selectedGroups.push(limitMessageRows(group, height));
		break;
	}

	return {
		lines: selectedGroups.flatMap((group, index) => [...(index > 0 ? [""] : []), ...group]),
		messageCount: selectedGroups.length,
	};
}

class TeamOverviewOverlay implements Component {
	private selector?: SelectList;
	private selectorTeamNames?: string;
	private selectedTeamName?: string;
	private focusedWidget: ZoomableWidget = "messages";
	private zoomedWidget?: ZoomableWidget;
	private codeModeRows: CodeModeLogRow[] = [];
	private tailLogIndex = -1;
	// An explicit row selection pauses the live tail; a visible tail row can be highlighted without pausing.
	private selectedLogSequence?: number;
	private openLogOutput?: OpenLogOutput;
	private refreshTimer?: ReturnType<typeof setInterval>;
	private closed = false;
	private readonly previews: PreviewMarkdown;

	constructor(
		private readonly tui: TUI,
		private readonly theme: ThemeLike,
		private readonly teamSource: TeamSnapshotSource,
		private readonly done: () => void,
	) {
		this.previews = new PreviewMarkdown(theme);
		this.refreshTimer = setInterval(() => this.tui.requestRender(), LIVE_REFRESH_INTERVAL_MILLISECONDS);
		this.refreshTimer.unref?.();
	}

	/** Teams can appear or vanish while the overlay is open, so the selector follows the current snapshot. */
	private refreshSelector(teams: readonly TeamSnapshot[]): void {
		const teamNames = teams.map((team) => team.name).join("\n");
		if (this.selector && this.selectorTeamNames === teamNames) return;
		this.selectorTeamNames = teamNames;
		const items: SelectItem[] = teams.map((team) => ({
			value: team.name,
			label: team.name,
			description: `${team.roster.length} teammate${team.roster.length === 1 ? "" : "s"}`,
		}));
		this.selector = new SelectList(items, this.selectorHeight(teams.length), {
			selectedPrefix: (text) => this.theme.fg("accent", text),
			selectedText: (text) => this.theme.fg("accent", text),
			description: (text) => this.theme.fg("muted", text),
			scrollInfo: (text) => this.theme.fg("dim", text),
			noMatch: (text) => this.theme.fg("warning", text),
		});
		this.selector.onSelect = (item) => {
			this.selectedTeamName = item.value;
			this.tui.requestRender();
		};
		this.selector.onCancel = this.close;
	}

	handleInput(data: string): void {
		if (!this.selectedTeamName && this.selector) {
			this.selector.handleInput(data);
			this.tui.requestRender();
			return;
		}
		const keybindings = getKeybindings();
		const cancel = keybindings.matches(data, "tui.select.cancel");
		const confirm = keybindings.matches(data, "tui.select.confirm");
		if (this.openLogOutput) return this.handleOutputInput(this.openLogOutput, data, cancel || confirm);
		if (cancel) {
			if (!this.zoomedWidget) {
				this.close();
				return;
			}
			this.zoomedWidget = undefined;
			this.clearLogSelection();
			this.tui.requestRender();
			return;
		}
		if (!this.selectedTeamName) return;
		if (this.zoomedWidget === "log" && this.handleLogInput(data, confirm)) return;
		if (confirm) {
			this.zoomedWidget = this.zoomedWidget ? undefined : this.focusedWidget;
			this.clearLogSelection();
			this.tui.requestRender();
			return;
		}
		if (this.zoomedWidget) return;
		if (keybindings.matches(data, "tui.select.up")) this.focusedWidget = "messages";
		else if (keybindings.matches(data, "tui.select.down")) this.focusedWidget = "log";
		else return;
		this.tui.requestRender();
	}

	private handleOutputInput(output: OpenLogOutput, data: string, back: boolean): void {
		const keybindings = getKeybindings();
		if (back) this.openLogOutput = undefined;
		else if (keybindings.matches(data, "tui.select.up")) output.offset = Math.max(0, output.offset - 1);
		else if (keybindings.matches(data, "tui.select.down")) output.offset++;
		else return;
		this.tui.requestRender();
	}

	private clearLogSelection(): void {
		this.codeModeRows = [];
		this.tailLogIndex = -1;
		this.selectedLogSequence = undefined;
		this.openLogOutput = undefined;
	}

	private handleLogInput(data: string, confirm: boolean): boolean {
		if (this.codeModeRows.length === 0) return false;
		const keybindings = getKeybindings();
		const index = this.selectedLogSequence === undefined ? this.tailLogIndex
			: this.codeModeRows.findIndex((row) => row.sequence === this.selectedLogSequence);
		if (confirm && index >= 0) {
			const row = this.codeModeRows[index]!;
			this.selectedLogSequence = row.sequence;
			this.openLogOutput = { row, text: savedOutputText(row.result), offset: 0 };
		} else if (keybindings.matches(data, "tui.select.up")) {
			const previous = index < 0 ? this.codeModeRows.at(-1) : this.codeModeRows[Math.max(0, index - 1)];
			this.selectedLogSequence = previous?.sequence;
		} else if (index >= 0 && keybindings.matches(data, "tui.select.down")) this.selectedLogSequence = this.codeModeRows[index + 1]?.sequence;
		else return false;
		this.tui.requestRender();
		return true;
	}

	render(width: number): string[] {
		this.previews.nextFrame();
		const height = Math.max(4, Math.floor(this.tui.terminal.rows * 0.9));
		const teams = this.teamSource();
		if (this.selectedTeamName && !teams.some((candidate) => candidate.name === this.selectedTeamName)) {
			this.selectedTeamName = undefined;
			this.zoomedWidget = undefined;
			this.clearLogSelection();
		}
		if (!this.selectedTeamName && teams.length === 1) this.selectedTeamName = teams[0]!.name;
		if (this.selectedTeamName) {
			const team = teams.find((candidate) => candidate.name === this.selectedTeamName)!;
			return this.zoomedWidget ? this.zoom(team, this.zoomedWidget, width, height) : this.dashboard(team, width, height);
		}
		if (teams.length > 1) this.refreshSelector(teams);
		else this.selector = undefined;
		const innerHeight = height - 2;
		return this.frame(this.content(Math.max(1, width - 4), teams).slice(0, innerHeight), width, height);
	}

	invalidate(): void {
		this.previews.invalidate();
		this.selector?.invalidate();
	}

	dispose(): void {
		if (!this.refreshTimer) return;
		clearInterval(this.refreshTimer);
		this.refreshTimer = undefined;
	}

	private readonly close = (): void => {
		if (this.closed) return;
		this.closed = true;
		this.dispose();
		this.done();
	};

	private selectorHeight(teamCount: number): number {
		return Math.max(1, Math.min(teamCount, Math.floor(this.tui.terminal.rows * 0.9) - 8));
	}

	private content(width: number, teams: readonly TeamSnapshot[]): string[] {
		if (teams.length === 0) {
			return [
				this.theme.fg("accent", this.theme.bold("Teams")),
				"",
				"No teams exist.",
				"",
				this.theme.fg("dim", "Esc close"),
			];
		}
		return [
			this.theme.fg("accent", this.theme.bold("Select a team")),
			"",
			...this.selector!.render(width),
			"",
			this.theme.fg("dim", "↑↓ select · Enter open · Esc close"),
		];
	}

	private headerRegion(team: TeamSnapshot, hint: string, contentWidth: number, headerHeight: number, breadcrumb?: string): string[] {
		const muted = (text: string): string => this.theme.fg("muted", text);
		const metadata = [
			muted(`Created ${relativeTimeText(team.created)}`),
			muted(`${team.roster.length} teammate${team.roster.length === 1 ? "" : "s"}`),
		];
		if (team.working) metadata.push(`${this.theme.fg("accent", team.working.pulse)} ${muted(`${team.working.count} working`)}`);
		metadata.push(muted(hint));
		const title = breadcrumb ? `Team: ${team.name} ${glyphs().chevron} ${breadcrumb}` : `Team: ${team.name}`;
		return this.region(this.theme.fg("accent", this.theme.bold(title)), [metadata.join(muted(" · "))], contentWidth, headerHeight);
	}

	private messageWidget(team: TeamSnapshot, bodyWidth: number, contentHeight: number): WidgetView {
		const allMessages = team.log.flatMap((entry) => {
			const message = teamMessage(entry);
			return message ? [message] : [];
		});
		const prefix = `${this.theme.fg("dim", glyphs().codeBar)} `;
		const selectedMessages = selectNewestMessageLines(allMessages, Math.max(0, contentHeight), (message) => [
			teamMessageHeader(this.theme, message, team.roster),
			...messageBodyLines(message.message, prefix),
		]);
		const lines = selectedMessages.lines.map((line) => typeof line === "string" ? line
			: `${line.prefix}${this.previews.render([{ text: line.text, markdown: line.markdown }], bodyWidth - visibleWidth(line.prefix), "middle")}`);
		if (lines.length === 0) lines.push(this.theme.fg("muted", "No recent messages."));
		return { title: `Messages · latest ${selectedMessages.messageCount} of ${allMessages.length}`, lines };
	}

	private logWidget(team: TeamSnapshot, bodyWidth: number, contentHeight: number, selectable = false): WidgetView {
		const allLogEntries = team.log.filter((entry) => !MESSAGE_LOG_KINDS.has(entry.kind));
		const codeModeRows: CodeModeLogRow[] | undefined = selectable ? [] : undefined;
		const rows = allLogEntries.length === 0 ? [`  ${this.theme.fg("muted", "no matching events")}`]
			: logBodyRows(this.theme, foldLogEntries(allLogEntries), team.roster, Date.now(), codeModeRows);
		const bodyHeight = Math.max(0, contentHeight);
		const latestStart = Math.max(0, rows.length - bodyHeight);
		const selectedIndex = codeModeRows?.findIndex((row) => row.sequence === this.selectedLogSequence) ?? -1;
		const selected = codeModeRows?.[selectedIndex];
		const start = selected ? Math.min(selected.bodyIndex, latestStart) : latestStart;
		const lines = rows.slice(start, start + bodyHeight).map((row) => {
			const parts = logBodyParts(this.theme, row, team.roster);
			parts[0] = sliceByColumn(parts[0], 2, visibleWidth(parts[0]));
			return this.previews.render(parts, bodyWidth, "middle");
		});
		const title = `Log · ${start === latestStart ? "latest" : "older"} ${lines.length} rows · ${allLogEntries.length} events`;
		if (!codeModeRows) return { title, lines };

		const newest = codeModeRows.at(-1);
		this.codeModeRows = codeModeRows;
		this.selectedLogSequence = selected?.sequence;
		this.tailLogIndex = bodyHeight > 0 && newest && newest.bodyIndex >= latestStart ? codeModeRows.length - 1 : -1;
		const focused = selected ?? codeModeRows[this.tailLogIndex];
		if (focused && bodyHeight > 0) return { title, lines, markedLine: focused.bodyIndex - start, hint: "↑↓ Code Mode row/tail · Enter output · Esc back" };
		return { title, lines, hint: newest ? "↑ older Code Mode · Enter/Esc back" : undefined };
	}

	private outputWidget(output: OpenLogOutput, bodyWidth: number, bodyHeight: number): WidgetView {
		if (output.wrapped?.width !== bodyWidth) {
			output.wrapped = { width: bodyWidth, lines: output.text.trim() ? wrapTextWithAnsi(output.text, bodyWidth) : [] };
		}
		const lines = output.wrapped.lines;
		output.offset = Math.min(output.offset, Math.max(0, lines.length - bodyHeight));
		const { sequence, who, isError } = output.row;
		const body = lines.slice(output.offset, output.offset + bodyHeight).map((line) => isError ? this.theme.fg("error", line) : line);
		return {
			title: `Code Mode #${sequence} · ${who} · ${isError ? "failed" : "completed"}`,
			lines: lines.length > 0 ? body : [this.theme.fg("muted", "No saved output.")],
			hint: lines.length > bodyHeight ? "↑↓ scroll · Enter/Esc back to log" : "Enter/Esc back to log",
		};
	}

	private dashboard(team: TeamSnapshot, width: number, height: number): string[] {
		const contentWidth = Math.max(1, width - 2);
		const contentHeight = Math.max(1, height - 2);
		const headerHeight = Math.min(3, Math.max(1, contentHeight - 3));
		const statusBudget = contentHeight - headerHeight - MESSAGES_MINIMUM_HEIGHT - LOG_MINIMUM_HEIGHT;
		const statusCount = Math.max(0, Math.min(Object.keys(team.statuses).length, RECENT_STATUS_LIMIT, Math.floor((statusBudget - 1) / STATUS_ROWS_PER_MEMBER)));
		const statusHeight = Math.max(1, statusCount * STATUS_ROWS_PER_MEMBER + 1);
		const feedHeight = contentHeight - headerHeight - statusHeight;
		const messageHeight = Math.max(1, Math.min(feedHeight - LOG_MINIMUM_HEIGHT, Math.max(MESSAGES_MINIMUM_HEIGHT, Math.round(feedHeight * 0.55))));
		const logHeight = feedHeight - messageHeight;

		const bodyWidth = Math.max(0, contentWidth - 3);
		const statuses = recentStatuses(team.statuses, statusCount);
		const statusLines = clipTeamLines(memberRows(this.theme, Object.fromEntries(statuses), team.teammates, team.roster), Math.max(1, bodyWidth),
			(text, width) => this.previews.render([{ text, markdown: true }], width, "end"));

		const messages = this.messageWidget(team, bodyWidth, messageHeight - 2);
		const log = this.logWidget(team, bodyWidth, logHeight - 2);

		const content = [
			...this.headerRegion(team, "↑↓ widget · Enter zoom · Esc close", contentWidth, headerHeight),
			...this.region(`Status · latest ${statuses.length} of ${Object.keys(team.statuses).length}`, statusLines, contentWidth, statusHeight),
			...this.region(messages.title, messages.lines, contentWidth, messageHeight, this.focusedWidget === "messages"),
			...this.region(log.title, log.lines, contentWidth, logHeight, this.focusedWidget === "log"),
		];
		return this.frame(content, width, height);
	}

	private zoom(team: TeamSnapshot, widget: ZoomableWidget, width: number, height: number): string[] {
		const contentWidth = Math.max(1, width - 2);
		const contentHeight = Math.max(1, height - 2);
		const headerHeight = Math.min(3, Math.max(1, contentHeight - 3));
		const widgetHeight = Math.max(1, contentHeight - headerHeight);
		const output = this.openLogOutput;
		const bodyWidth = Math.max(0, contentWidth - 3);
		const view = output
			? this.outputWidget(output, Math.max(1, bodyWidth), Math.max(0, widgetHeight - 2))
			: widget === "messages" ? this.messageWidget(team, bodyWidth, widgetHeight - 2) : this.logWidget(team, bodyWidth, widgetHeight - 2, true);
		const breadcrumb = output ? `Log ${glyphs().chevron} Code Mode #${output.row.sequence}` : widget === "messages" ? "Messages" : "Log";
		const hint = view.hint ?? "Enter/Esc back to team view";
		const content = [
			...this.headerRegion(team, hint, contentWidth, headerHeight, breadcrumb),
			...this.region(view.title, view.lines, contentWidth, widgetHeight, true, view.markedLine),
		];
		return this.frame(content, width, height);
	}

	private region(title: string, content: string[], width: number, height: number, focused = false, markedLine?: number): string[] {
		const frameWidth = Math.max(1, width);
		const border = (text: string): string => this.theme.fg(focused ? "borderAccent" : "border", text);
		if (frameWidth < 3) {
			const top = border(frameWidth === 1 ? "╭" : "╭╮");
			if (height === 1) return [top];
			const row = border("│".repeat(frameWidth));
			return [top, ...Array.from({ length: Math.max(0, height - 2) }, () => row), border(frameWidth === 1 ? "╰" : "╰╯")];
		}

		const innerWidth = frameWidth - 2;
		const labelWidth = Math.max(0, innerWidth - 3);
		const label = middleTruncateToWidth(title, labelWidth);
		const topFill = "─".repeat(Math.max(0, innerWidth - 3 - visibleWidth(label)));
		const top = innerWidth < 3 ? border(`╭${"─".repeat(innerWidth)}╮`) : `${border("╭─ ")}${label}${border(` ${topFill}╮`)}`;
		if (height === 1) return [top];

		const visibleContent = content.slice(0, Math.max(0, height - 2));
		while (visibleContent.length < height - 2) visibleContent.push("");
		const row = (text: string, index: number): string => {
			const marker = index === markedLine ? this.theme.fg("accent", glyphs().chevron) : " ";
			return `${border("│")}${middleTruncateToWidth(`${marker}${text}`, innerWidth, true)}${border("│")}`;
		};
		return [top, ...visibleContent.map(row), border(`╰${"─".repeat(innerWidth)}╯`)];
	}

	private frame(content: string[], width: number, height: number): string[] {
		const frameWidth = Math.max(1, width);
		const innerHeight = height - 2;
		const border = (text: string): string => this.theme.fg("border", text);
		if (frameWidth < 3) {
			const row = border("│".repeat(frameWidth));
			return [border(frameWidth === 1 ? "╭" : "╭╮"), ...Array.from({ length: innerHeight }, () => row), border(frameWidth === 1 ? "╰" : "╰╯")];
		}

		const innerWidth = frameWidth - 2;
		const visibleContent = content.slice(0, innerHeight);
		while (visibleContent.length < innerHeight) visibleContent.push("");
		const row = (text: string): string => `${border("│")}${middleTruncateToWidth(text, innerWidth, true)}${border("│")}`;
		return [border(`╭${"─".repeat(innerWidth)}╮`), ...visibleContent.map(row), border(`╰${"─".repeat(innerWidth)}╯`)];
	}
}

export async function openTeamOverview(context: ExtensionCommandContext, teamSource: TeamSnapshotSource): Promise<void> {
	if (context.mode !== "tui") {
		context.ui.notify("/team is available only in interactive mode.", "warning");
		return;
	}
	await context.ui.custom<void>(
		(tui, theme, _keybindings, done) => new TeamOverviewOverlay(tui, theme, teamSource, done),
		overlayOptions,
	);
}
