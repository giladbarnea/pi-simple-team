import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, sliceByColumn, truncateToWidth, visibleWidth, type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import {
	actorHueToken,
	memberRows,
	notRunning,
	relativeTimeText,
	clipTeamLines,
	foldLogEntries,
	hasFailed,
	logBodyParts,
	logBodyRows,
	teamMessageHeader,
	type TeammateView,
	type TeamMessageDetails,
	type TeamStatusView,
	type ThemeLike,
} from "./render.ts";
import { glyphs } from "./render-support/glyphs.ts";
import { limitMessageRows, messageBodyLines, PreviewMarkdown, type MessageLine } from "./team-preview.ts";
import { StatusZoom, type TeammateDossier } from "./team-zoom-status.ts";
import { TeamZoom, MESSAGE_LOG_KINDS, teamMessage } from "./team-zoom.ts";
import type { TeamLogEntry, TeamLogKind } from "./teamlog.ts";

export interface TeamSnapshot {
	name: string;
	created: string;
	roster: string[];
	statuses: Record<string, TeamStatusView>;
	teammates: Record<string, TeammateView>;
	dossiers: Record<string, TeammateDossier>;
	log: TeamLogEntry[];
	/** The working teammates' names, in roster order, and the shared editor pulse frame. Absent while nobody works. */
	working?: { names: string[]; pulse: string };
}

export type TeamSnapshotSource = () => readonly TeamSnapshot[];

const RECENT_STATUS_LIMIT = 5;
/** A fact row, the status phrase row, and an empty row before the next member. */
const STATUS_ROWS_PER_MEMBER = 3;
/** Messages keeps its sender row, one body row, and the omission marker inside its borders. */
const MESSAGES_MINIMUM_HEIGHT = 5;
/** Team Log keeps one row inside its borders. */
const LOG_MINIMUM_HEIGHT = 3;
/** The picker's gap after the widest entry of a column, as SelectList's PRIMARY_COLUMN_GAP. */
const PICKER_COLUMN_GAP = 2;
/** The selection bar and its space, before every team and teammate row. */
const PICKER_BAR_WIDTH = 2;
/** A teammate row's indent under its team name, then the pulse column reserved on every teammate row. */
const TEAMMATE_INDENT = 2;
const PULSE_COLUMN_WIDTH = 4;
/** A teammate's status phrase starts this many cells after its own name; phrases share no column. */
const NAME_PHRASE_GAP = 2;
/** The picker's title, the empty row under it, and the empty row and key hint above the bottom border. */
const PICKER_CHROME_HEIGHT = 4;

/** Picker positions that depend only on team names and team sizes, so a pulse tick formats only the visible rows. */
interface PickerLayout {
	key: string;
	teamColumn: number;
	blockStarts: number[];
	totalRows: number;
}

/** Top to bottom on the dashboard. */
const ZOOMABLE_WIDGETS = ["status", "messages", "log"] as const;
type ZoomableWidget = (typeof ZOOMABLE_WIDGETS)[number];

interface WidgetView {
	title: string;
	lines: string[];
}

const LIVE_REFRESH_INTERVAL_MILLISECONDS = 500;

const overlayOptions = {
	overlay: true,
	overlayOptions: { anchor: "center", width: "90%", maxHeight: "90%" },
} as const;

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
	/** The teams the picker last drew; set only while the picker is showing. */
	private pickerTeams?: readonly TeamSnapshot[];
	private pickerIndex = 0;
	private pickerTop = 0;
	private pickerLayout?: PickerLayout;
	private selectedTeamName?: string;
	private focusedWidget: ZoomableWidget = "messages";
	private zoomed?: TeamZoom | StatusZoom;
	private lastFrame?: { team: TeamSnapshot; width: number; height: number };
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

	handleInput(data: string): void {
		const keybindings = getKeybindings();
		const cancel = keybindings.matches(data, "tui.select.cancel");
		const confirm = keybindings.matches(data, "tui.select.confirm");
		if (!this.selectedTeamName && this.pickerTeams) return this.handlePickerInput(this.pickerTeams, data, confirm, cancel);
		if (cancel) {
			if (this.zoomed) this.zoomed = undefined;
			else return this.close();
		} else if (!this.selectedTeamName) return;
		else if (this.zoomed) {
			if (confirm && !this.zoomed.hasSelection) this.zoomed = undefined;
			else if (!this.zoomed.handleInput(data, confirm)) return;
		} else if (confirm) {
			this.zoomed = this.focusedWidget === "status" ? new StatusZoom(this.theme, this.previews) : new TeamZoom(this.focusedWidget, this.theme, this.previews);
			const frame = this.lastFrame;
			if (frame?.team.name === this.selectedTeamName) this.zoom(frame.team, this.zoomed, frame.width, frame.height);
		} else if (keybindings.matches(data, "tui.select.up")) this.moveFocus(-1);
		else if (keybindings.matches(data, "tui.select.down")) this.moveFocus(1);
		else return;
		this.tui.requestRender();
	}

	private moveFocus(delta: number): void {
		const index = ZOOMABLE_WIDGETS.indexOf(this.focusedWidget) + delta;
		this.focusedWidget = ZOOMABLE_WIDGETS[Math.max(0, Math.min(ZOOMABLE_WIDGETS.length - 1, index))]!;
	}

	/** Up and Down wrap around the teams, as SelectList did. */
	private handlePickerInput(teams: readonly TeamSnapshot[], data: string, confirm: boolean, cancel: boolean): void {
		const keybindings = getKeybindings();
		if (cancel) return this.close();
		if (confirm) this.selectedTeamName = teams[this.pickerIndex]!.name;
		else if (keybindings.matches(data, "tui.select.up")) this.pickerIndex = (this.pickerIndex + teams.length - 1) % teams.length;
		else if (keybindings.matches(data, "tui.select.down")) this.pickerIndex = (this.pickerIndex + 1) % teams.length;
		else return;
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!this.zoomed || event.type !== "wheel" || !event.wheelDelta) return undefined;
		this.zoomed.scroll(event.wheelDelta);
		return { handled: true, render: true };
	}

	render(width: number): string[] {
		this.previews.nextFrame();
		const height = Math.max(4, Math.floor(this.tui.terminal.rows * 0.9));
		const teams = this.teamSource();
		if (this.selectedTeamName && !teams.some((candidate) => candidate.name === this.selectedTeamName)) {
			this.selectedTeamName = undefined;
			this.zoomed = undefined;
		}
		if (!this.selectedTeamName && teams.length === 1) this.selectedTeamName = teams[0]!.name;
		if (this.selectedTeamName) {
			const team = teams.find((candidate) => candidate.name === this.selectedTeamName)!;
			this.lastFrame = { team, width, height };
			return this.zoomed ? this.zoom(team, this.zoomed, width, height) : this.dashboard(team, width, height);
		}
		this.lastFrame = undefined;
		this.pickerTeams = teams.length > 1 ? teams : undefined;
		const innerHeight = height - 2;
		return this.frame(this.content(Math.max(1, width - 4), innerHeight, teams).slice(0, innerHeight), width, height);
	}

	invalidate(): void {
		this.previews.invalidate();
		this.zoomed?.invalidate();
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

	/** The picker or its empty state, each row 1 cell in from the frame, as `region()` keeps panel text. */
	private content(width: number, height: number, teams: readonly TeamSnapshot[]): string[] {
		const title = (text: string): string => this.theme.fg("text", this.theme.bold(text));
		const rows = teams.length === 0
			? [title("Teams"), "", "No teams running in this session.", "", this.theme.fg("dim", "Esc close")]
			: [
				title(`Teams · ${teams.length}`),
				"",
				...this.pickerRows(teams, Math.max(1, width - 1), Math.max(1, height - PICKER_CHROME_HEIGHT)),
				"",
				this.theme.fg("dim", "↑↓ select · Enter open · Esc close"),
			];
		return rows.map((row) => ` ${row}`);
	}

	private layoutFor(teams: readonly TeamSnapshot[]): PickerLayout {
		const key = teams.map((team) => `${team.name}\n${team.roster.length}`).join("\n\n");
		if (this.pickerLayout?.key === key) return this.pickerLayout;
		let nextStart = 0;
		const blockStarts = teams.map((team) => {
			const start = nextStart;
			nextStart += team.roster.length + 2;
			return start;
		});
		this.pickerLayout = {
			key,
			teamColumn: Math.max(...teams.map((team) => visibleWidth(team.name))) + PICKER_COLUMN_GAP,
			blockStarts,
			totalRows: nextStart - 1,
		};
		return this.pickerLayout;
	}

	/** One block per team, its header then a row per teammate, scrolled so the selected block shows whole when it fits. Formats only the visible rows. */
	private pickerRows(teams: readonly TeamSnapshot[], width: number, height: number): string[] {
		const layout = this.layoutFor(teams);
		this.pickerIndex = Math.min(this.pickerIndex, teams.length - 1);
		const selectedStart = layout.blockStarts[this.pickerIndex]!;
		const selectedEnd = selectedStart + teams[this.pickerIndex]!.roster.length + 1;
		this.pickerTop = Math.min(selectedStart, Math.max(this.pickerTop, selectedEnd - height), Math.max(0, layout.totalRows - height));
		const top = this.pickerTop;
		const bottom = Math.min(layout.totalRows, top + height);
		const rows = Array.from({ length: bottom - top }, () => "");
		teams.forEach((team, index) => {
			const start = layout.blockStarts[index]!;
			const selected = index === this.pickerIndex;
			for (let row = Math.max(start, top); row < Math.min(start + team.roster.length + 1, bottom); row++) {
				rows[row - top] = row === start ? this.pickerTeamRow(team, selected, layout, width) : this.pickerTeammateRow(team, team.roster[row - start - 1]!, selected, width);
			}
		});
		return rows;
	}

	private pickerBar(selected: boolean): string {
		return `${selected ? this.theme.fg("accent", glyphs().codeBar) : " "} `;
	}

	private pickerTeamRow(team: TeamSnapshot, selected: boolean, layout: PickerLayout, width: number): string {
		const name = selected ? this.theme.bold(this.theme.fg("text", team.name)) : team.name;
		const gap = " ".repeat(layout.teamColumn - visibleWidth(team.name));
		return truncateToWidth(`${this.pickerBar(selected)}${name}${gap}${this.theme.fg("muted", `Created ${relativeTimeText(team.created)}`)}`, width, "…");
	}

	/** Pulse column, name in its roster hue, dim when the teammate is stopped, then the phrase two cells after the name and its time, which stays visible while it fits. The phrase of a failed or crashed teammate takes the `error` token, as in the Status panel. */
	private pickerTeammateRow(team: TeamSnapshot, name: string, selected: boolean, width: number): string {
		const pulse = team.working?.names.includes(name) ? team.working.pulse : "";
		const pulseCell = `${pulse && this.theme.fg("accent", pulse)}${" ".repeat(PULSE_COLUMN_WIDTH - visibleWidth(pulse))}`;
		const hued = this.theme.fg(actorHueToken(name, team.roster), name);
		const lead = `${" ".repeat(TEAMMATE_INDENT)}${pulseCell}${team.teammates[name]!.live === false ? notRunning(hued) : hued}`;
		const status = team.statuses[name]!;
		const time = ` · ${relativeTimeText(status.updated)}`;
		const phraseRoom = width - PICKER_BAR_WIDTH - TEAMMATE_INDENT - PULSE_COLUMN_WIDTH - visibleWidth(name) - NAME_PHRASE_GAP - visibleWidth(time);
		const phrase = truncateToWidth(status.phrase.replace(/\s+/g, " "), Math.max(1, phraseRoom), "…");
		return truncateToWidth(`${this.pickerBar(selected)}${lead}${" ".repeat(NAME_PHRASE_GAP)}${this.theme.fg(hasFailed({ ...team.teammates[name]!, status: status.word }) ? "error" : "muted", phrase)}${this.theme.fg("dim", time)}`, width, "…");
	}

	private headerRegion(team: TeamSnapshot, hint: string, contentWidth: number, headerHeight: number, breadcrumb?: string): string[] {
		const muted = (text: string): string => this.theme.fg("muted", text);
		const metadata = [
			muted(`Created ${relativeTimeText(team.created)}`),
			muted(`${team.roster.length} teammate${team.roster.length === 1 ? "" : "s"}`),
		];
		if (team.working) metadata.push(`${this.theme.fg("accent", team.working.pulse)} ${this.theme.fg("success", `${team.working.names.length} working`)}`);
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

	private logWidget(team: TeamSnapshot, bodyWidth: number, contentHeight: number): WidgetView {
		const allLogEntries = team.log.filter((entry) => !MESSAGE_LOG_KINDS.has(entry.kind));
		const rows = allLogEntries.length === 0 ? [`  ${this.theme.fg("muted", "no matching events")}`]
			: logBodyRows(this.theme, foldLogEntries(allLogEntries), team.roster, Date.now());
		const bodyHeight = Math.max(0, contentHeight);
		const start = Math.max(0, rows.length - bodyHeight);
		const lines = rows.slice(start, start + bodyHeight).map((row) => {
			const parts = logBodyParts(this.theme, row, team.roster);
			parts[0] = sliceByColumn(parts[0], 2, visibleWidth(parts[0]));
			return this.previews.render(parts, bodyWidth, "middle");
		});
		return { title: `Log · latest ${lines.length} rows · ${allLogEntries.length} events`, lines };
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
			(text, width, color) => this.previews.render([{ text, color, markdown: true }], width, "end"));

		const messages = this.messageWidget(team, bodyWidth, messageHeight - 2);
		const log = this.logWidget(team, bodyWidth, logHeight - 2);

		const content = [
			...this.headerRegion(team, "↑↓ widget · Enter zoom · Esc close", contentWidth, headerHeight),
			...this.region(`Status · latest ${statuses.length} of ${Object.keys(team.statuses).length}`, statusLines, contentWidth, statusHeight, this.focusedWidget === "status"),
			...this.region(messages.title, messages.lines, contentWidth, messageHeight, this.focusedWidget === "messages"),
			...this.region(log.title, log.lines, contentWidth, logHeight, this.focusedWidget === "log"),
		];
		return this.frame(content, width, height);
	}

	private zoom(team: TeamSnapshot, zoom: TeamZoom | StatusZoom, width: number, height: number): string[] {
		const contentWidth = Math.max(1, width - 2);
		const contentHeight = Math.max(1, height - 2);
		const headerHeight = Math.min(3, Math.max(1, contentHeight - 3));
		const widgetHeight = Math.max(1, contentHeight - headerHeight);
		const bodyWidth = Math.max(0, contentWidth - 3);
		const view = zoom.render(team, bodyWidth, Math.max(0, widgetHeight - 2));
		return this.frame([
			...this.headerRegion(team, view.hint, contentWidth, headerHeight, view.label),
			...this.region(view.title, view.lines, contentWidth, widgetHeight, true),
		], width, height);
	}

	private region(title: string, content: string[], width: number, height: number, focused = false): string[] {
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
		const row = (text: string): string => `${border("│")}${middleTruncateToWidth(` ${text}`, innerWidth, true)}${border("│")}`;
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
