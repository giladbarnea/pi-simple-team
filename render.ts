import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { padVisible, stableRenderWidth, visibleLength } from "./render-support/ansi.ts";
import { glyphs, glyphStyle } from "./render-support/glyphs.ts";
import { contextHeat } from "./render-support/heat.ts";
import { parseContextWindowReport } from "./context-window.ts";
import { stackPrefix, toolLabel, toolMarker, treeConnector, treeStem } from "./render-support/theme.ts";
import { commandExit, plural, renderPendingCall, textContent } from "./render-support/text.ts";
import { piModelName } from "./model-names.ts";
import type { ReminderRedrawClock } from "./reminder-clock.ts";
import { relativeReminderDue, reminderDueLabels, reminderTimeToken, type ReminderRowState } from "./reminder-presentation.ts";
import { futureTime, logRowTime, MONTH_MILLISECONDS, monthDay, nextElapsedChange, relativeTime, timeOfDay, type TeamLogEntry } from "./teamlog.ts";
import { actorHueToken, DIM_SGR_CLOSE, DIM_SGR_OPEN, FactTable, inlineFact, statusWordToken, type FactRow, type TeammateView } from "./teammate-facts.ts";

export { actorHueToken, statusWordToken, type TeammateView };

export interface ThemeLike {
	bold(text: string): string;
	fg(token: string, text: string): string;
}

interface ToolRenderContextLike {
	args?: object;
	cwd?: string;
	executionStarted?: boolean;
	invalidate?: () => void;
	isError?: boolean;
	isPartial?: boolean;
	toolCallId?: string;
}

export type TeamToolName = "team_spawn" | "team_list" | "team_resume" | "team_add_teammates" | "team_update_teammates" | "team_remove_teammates" | "team_send_message" | "team_status" | "team_log" | "team_shutdown";

export interface TeamStatusView {
	word: string;
	phrase: string;
	updated: string;
}

/** An agent a tool involves, with the context use it last reported when the result carries it. */
export interface AgentContextView {
	name: string;
	contextPercent?: number;
}

export interface TeamMessageDetails {
	team: string;
	from: string;
	to?: string;
	sentAt: string;
	message: string;
}

interface TeamLogRenderView {
	team: string;
	roster?: string[];
	entries: TeamLogEntry[];
	totalMatched: number;
	returned: number;
	nextCursor?: string;
	filters?: Record<string, unknown>;
	nowMilliseconds?: number;
}

/** @example relativeTimeText(new Date().toISOString()) // "just now" */
export function relativeTimeText(timestamp: string): string {
	return relativeTime(Date.parse(timestamp), Date.now());
}

/** A rendered line with optional wrapping or right-aligned layout metadata. */
type MarkdownTeamLine = { prefix: string; markdown: string; markdownTheme: MarkdownTheme };

/** A teammate's fact row. Its table shrinks it to fit the width, in collapsed and expanded views alike. */
type FactTeamLine = { prefix: string; row: FactRow; table: FactTable };

/** A row with a right-aligned part. With `rightFrom`, the right part shows only at that width or wider, so it never clips the left part. */
type RightAlignedTeamLine = { left: string; right: string; rightFrom?: number; leftPrefix?: string };
type StatusPreview = (text: string, width: number) => string;

export type TeamLine = string | { prefix: string; text: string } | RightAlignedTeamLine | MarkdownTeamLine | FactTeamLine;

function isRightAlignedTeamLine(line: TeamLine): line is RightAlignedTeamLine {
	return typeof line !== "string" && "right" in line;
}

function isMarkdownTeamLine(line: TeamLine): line is MarkdownTeamLine {
	return typeof line !== "string" && "markdown" in line;
}

function isFactTeamLine(line: TeamLine): line is FactTeamLine {
	return typeof line !== "string" && "table" in line;
}

export function teamLineText(line: TeamLine): string {
	if (typeof line === "string") return line;
	if (isRightAlignedTeamLine(line)) return `${line.leftPrefix ?? ""}${line.left}${line.right}`.trimEnd();
	if (isMarkdownTeamLine(line)) return `${line.prefix}${line.markdown}`.trimEnd();
	if (isFactTeamLine(line)) return `${line.prefix}${line.table.full(line.row)}`.trimEnd();
	return `${line.prefix}${line.text}`.trimEnd();
}

/** rightAlignedLine({ left: "left", right: "right" }, 12) === "left   right" */
function rightAlignedLine(line: RightAlignedTeamLine, width: number, preview?: StatusPreview): string {
	const rightText = truncateToWidth(line.right, width, glyphs().ellipsis);
	const leftWidth = Math.max(0, width - visibleLength(rightText));
	const prefix = line.leftPrefix ?? "";
	const left = preview && line.leftPrefix !== undefined ? preview(line.left, leftWidth - visibleLength(prefix)) : line.left;
	return `${truncateToWidth(`${prefix}${left}`, leftWidth, glyphs().ellipsis, true)}${rightText}`;
}

function wrapTeamLine(line: TeamLine, width: number): string[] {
	if (isRightAlignedTeamLine(line) || isFactTeamLine(line)) return [clipTeamLine(line, width)];
	if (typeof line === "string") {
		const wrapped = wrapTextWithAnsi(line, width);
		return wrapped.length > 0 ? wrapped : [""];
	}
	const contentWidth = Math.max(1, width - visibleLength(line.prefix));
	const wrapped = isMarkdownTeamLine(line) ? new Markdown(line.markdown, 0, 0, line.markdownTheme).render(contentWidth) : wrapTextWithAnsi(line.text, contentWidth);
	const parts = wrapped.length > 0 ? wrapped : [""];
	return parts.map((part) => clipToWidth(`${line.prefix}${part}`.trimEnd(), width));
}

function clipToWidth(line: string, width: number): string {
	return truncateToWidth(line, Math.max(1, width), glyphs().ellipsis);
}

/** Clips each logical line to exactly `width` columns, with no right-margin guard. */
export function clipTeamLines(lines: TeamLine[], width: number, preview?: StatusPreview): string[] {
	return lines.map((line) => clipToWidth(clipTeamLine(line, width, preview), width));
}

function clipTeamLine(line: TeamLine, width: number, preview?: StatusPreview): string {
	if (isFactTeamLine(line)) return `${line.prefix}${line.table.fit(line.row, width - visibleLength(line.prefix))}`;
	if (isRightAlignedTeamLine(line) && width < (line.rightFrom ?? 0)) return clipToWidth(`${line.leftPrefix ?? ""}${line.left}`, width);
	return isRightAlignedTeamLine(line) ? rightAlignedLine(line, width, preview) : clipToWidth(teamLineText(line), width);
}

/** Clips each logical line to the render width (collapsed) or wraps it (expanded). */
export class TeamLines {
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private readonly lines: TeamLine[],
		private readonly mode: "clip" | "wrap",
	) {}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const targetWidth = Math.max(1, stableRenderWidth(width));
		this.cachedLines = this.mode === "clip"
			? clipTeamLines(this.lines, targetWidth)
			: this.lines.flatMap((line) => wrapTeamLine(line, targetWidth)).map((line) => clipToWidth(line, targetWidth));
		this.cachedWidth = width;
		return this.cachedLines;
	}
}

function dimDot(theme: ThemeLike): string {
	return theme.fg("dim", glyphs().dot);
}

function statLine(theme: ThemeLike, parts: string[]): string {
	return parts.filter((part) => part.length > 0).join(dimDot(theme));
}

function callBody(theme: ThemeLike, label: string, target: string, stats: string[] = []): string {
	const head = target ? `${toolLabel(theme, `${label} `)}${target}` : toolLabel(theme, label);
	const tail = statLine(theme, stats);
	return tail ? `${head}${dimDot(theme)}${tail}` : head;
}

function headerLine(theme: ThemeLike, label: string, target: string, stats: string[] = []): string {
	return `${stackPrefix(theme)}${callBody(theme, label, target, stats)}`;
}

function errorLines(theme: ThemeLike, body: string, errorText: string): string[] {
	const firstLine = errorText.split(/\r?\n/)[0] || "failed";
	return [`${stackPrefix(theme)}${body}${dimDot(theme)}${theme.fg("error", firstLine)}`];
}

/**
 * formatCharCount(4) === "4 chars"; formatCharCount(4463) === "4.5k chars"; formatCharCount(45210) === "45k chars"
 */
export function formatCharCount(count: number): string {
	if (count >= 10_000) return `${Math.round(count / 1000)}k chars`;
	if (count >= 1_000) return `${(count / 1000).toFixed(1)}k chars`;
	return `${count} chars`;
}

/** One tree entry per teammate: its fact row, then the rows `below` returns under the entry's stem. */
function teammateTree<Row extends FactRow>(
	theme: ThemeLike,
	rows: Row[],
	roster: string[],
	below: (row: Row, stem: string, isLast: boolean) => TeamLine[] = () => [],
	indent = "",
): TeamLine[] {
	const table = new FactTable(theme, rows, roster);
	return rows.flatMap((row, index) => {
		const isLast = index === rows.length - 1;
		const branch = isLast ? "└" : "├";
		const stem = `${indent}${treeStem(theme, branch)}`;
		return [{ prefix: `${indent}${treeConnector(theme, branch)}`, row, table }, ...below(row, stem, isLast)];
	});
}

/** A status row's phrase sits on its own line under the facts, with its time right-aligned. */
function statusPhraseLine(theme: ThemeLike, indent: string, status: TeamStatusView): TeamLine {
	return { leftPrefix: indent, left: status.phrase, right: theme.fg("dim", ` ${relativeTimeText(status.updated)}`) };
}

type StatusRow = FactRow & { entry: TeamStatusView };

/** Status rows pair each participant's status with its teammate facts. Main has no teammate facts. */
function statusRows(statuses: Record<string, TeamStatusView>, teammates: Record<string, TeammateView> = {}): StatusRow[] {
	return Object.entries(statuses).map(([name, entry]) => ({ ...teammates[name], name, status: entry.word, entry }));
}

/** Each participant's fact row with its status phrase under it, and an empty row before the next participant. Team Status and the /team overlay share it. */
export function memberRows(theme: ThemeLike, statuses: Record<string, TeamStatusView>, teammates: Record<string, TeammateView> | undefined, roster: string[], indent = ""): TeamLine[] {
	const below = (row: StatusRow, stem: string, isLast: boolean): TeamLine[] => [statusPhraseLine(theme, stem, row.entry), ...(isLast ? [] : [{ prefix: stem, text: "" }])];
	return teammateTree(theme, statusRows(statuses, teammates), roster, below, indent);
}

export function teamStatusLines(theme: ThemeLike, team: string, statuses: Record<string, TeamStatusView>, roster: string[] = [], teammates?: Record<string, TeammateView>): TeamLine[] {
	const members = Object.values(statuses);
	const workingCount = members.filter((member) => statusWordToken(member.word) === "success").length;
	const stats = [theme.fg("muted", plural(members.length, "member"))];
	if (workingCount > 0) stats.push(theme.fg("success", `${workingCount} working`));
	return [headerLine(theme, "Team Status", theme.fg("accent", team), stats), ...memberRows(theme, statuses, teammates, roster)];
}

export function allTeamsStatusLines(theme: ThemeLike, teams: Array<{ teamName: string; status: Record<string, TeamStatusView>; teammates?: Record<string, TeammateView> }>, roster: string[] = []): TeamLine[] {
	const lines: TeamLine[] = [headerLine(theme, "Team Status", theme.fg("muted", plural(teams.length, "team")))];
	teams.forEach((team, index) => {
		const branch = index === teams.length - 1 ? "└" : "├";
		lines.push(`${treeConnector(theme, branch)}${theme.fg("accent", team.teamName)}`);
		lines.push(...memberRows(theme, team.status, team.teammates, roster, treeStem(theme, branch)));
	});
	return lines;
}

interface TeammateSpecView extends TeammateView {
	systemPrompt: string;
}

/** @example specRow({ name: "a", model: "m", systemPrompt: "p", live: true }) // { name: "a", model: "m", ... } without `live` */
function specRow(spec: TeammateSpecView): FactRow & { systemPrompt: string } {
	const { live: _live, ...row } = spec;
	return row;
}

/** A full quote-barred Markdown text nested under a tree row. */
function treeQuote(prefix: string, theme: ThemeLike, markdown: string, markdownTheme: MarkdownTheme): MarkdownTeamLine {
	return { prefix: `${prefix}${theme.fg("muted", glyphs().codeBar)} `, markdown, markdownTheme };
}

/** One row per teammate. Expanded entries (given a Markdown theme) add the full system prompt and a spacer before the next entry. */
function teammateSpecRows(theme: ThemeLike, teammates: TeammateSpecView[], roster: string[], expandedMarkdownTheme?: MarkdownTheme): TeamLine[] {
	const below = (row: FactRow & { systemPrompt: string }, stem: string, isLast: boolean): TeamLine[] => expandedMarkdownTheme
		? [treeQuote(stem, theme, row.systemPrompt, expandedMarkdownTheme), ...(isLast ? [] : [{ prefix: stem, text: "" }])]
		: [];
	return teammateTree(theme, teammates.map(specRow), roster, below);
}

export function teamSpawnLines(theme: ThemeLike, team: string, teammates: TeammateSpecView[], roster: string[] = [], expansion?: { commonPrompt: string; markdownTheme: MarkdownTheme }): TeamLine[] {
	const header = headerLine(theme, "Team Spawn", theme.fg("accent", team), [theme.fg("muted", plural(teammates.length, "teammate"))]);
	const stem = treeStem(theme, "├");
	const commonPromptRows: TeamLine[] = expansion
		? [`${treeConnector(theme, "├")}${theme.fg("accent", "common prompt")}`, treeQuote(stem, theme, expansion.commonPrompt, expansion.markdownTheme), { prefix: stem, text: "" }]
		: [];
	return [header, ...commonPromptRows, ...teammateSpecRows(theme, teammates, roster, expansion?.markdownTheme)];
}

export function teamAddLines(theme: ThemeLike, team: string, teammates: TeammateSpecView[], memberCount: number, roster: string[] = [], expandedMarkdownTheme?: MarkdownTheme): TeamLine[] {
	const header = headerLine(theme, "Team Add", theme.fg("accent", team), [
		theme.fg("muted", `${teammates.length} added`),
		theme.fg("muted", plural(memberCount, "member")),
	]);
	return [header, ...teammateSpecRows(theme, teammates, roster, expandedMarkdownTheme)];
}

export interface ResumedMemberView extends TeammateView {
	restored?: boolean;
	live: boolean;
	active: boolean;
}

export function teamResumeLines(theme: ThemeLike, team: string, resumed: ResumedMemberView[], teammateCount: number, roster: string[] = []): TeamLine[] {
	const resumedCount = resumed.filter((member) => member.restored !== undefined).length;
	const countText = resumedCount === teammateCount ? `${resumedCount} resumed` : `${resumedCount} of ${teammateCount} resumed`;
	const header = headerLine(theme, "Team Resume", theme.fg("accent", team), [theme.fg("muted", countText)]);
	if (resumed.length === 0) return [header, `${treeConnector(theme, "└")}${theme.fg("muted", "no stopped teammates")}`];
	const rows = resumed.map(({ restored, active, ...member }) => ({
		...member,
		status: restored === undefined ? active ? "working" : member.live ? "idle" : "stopped" : restored ? "resumed" : "restarted",
		note: restored === undefined ? "" : `${restored ? "history restored" : "empty session"}, ${active ? "working" : "idle"}`,
	}));
	return [header, ...teammateTree(theme, rows, roster, (row, stem) => (row.note ? [`${stem}${theme.fg("muted", row.note)}`] : []))];
}

export interface UpdatedMemberView extends TeammateView {
	held: boolean;
}

export function teamUpdateLines(theme: ThemeLike, team: string, targets: UpdatedMemberView[], roster: string[] = []): TeamLine[] {
	const heldCount = targets.filter((member) => member.held).length;
	const counts = [`${targets.length - heldCount} updated`, heldCount > 0 && `${heldCount} held`].filter(Boolean).join(", ");
	const header = headerLine(theme, "Team Update", theme.fg("accent", team), [theme.fg("muted", counts)]);
	const rows = targets.map(({ held, ...member }) => ({ ...member, status: held ? "held" : "updated", note: held ? "updates when its run settles" : "restarted, history kept" }));
	return [header, ...teammateTree(theme, rows, roster, (row, stem) => [`${stem}${theme.fg("muted", row.note)}`])];
}

export interface TeamListMemberView extends TeammateView {
	live: boolean;
}

export interface TeamListTeamView {
	name: string;
	state: string;
	leaseState: string;
	members: TeamListMemberView[];
	updatedAt: string;
	expiresAt?: string;
}

function teamListMemberName(theme: ThemeLike, teamView: TeamListTeamView, member: TeamListMemberView, roster: string[]): string {
	const hued = theme.fg(actorHueToken(member.name, roster), member.name);
	const name = teamView.state === "active" && !member.live ? `${DIM_SGR_OPEN}${hued}${DIM_SGR_CLOSE}` : hued;
	return [name, inlineFact(theme, "context", member), inlineFact(theme, "manager", member)].filter((part) => part.length > 0).join(" ");
}

function teamListTimestamp(teamView: TeamListTeamView): string {
	if (teamView.state === "dormant" && teamView.expiresAt) return `expires ${futureTime(Date.parse(teamView.expiresAt), Date.now())}`;
	return `updated ${relativeTime(Date.parse(teamView.updatedAt), Date.now())}`;
}

/** Collapsed, each team lists its teammate names inline. Expanded, each teammate gets its own fact row. */
export function teamListLines(theme: ThemeLike, teamViews: TeamListTeamView[], roster: string[] = [], expanded = false, unreadableCount = 0): TeamLine[] {
	const activeCount = teamViews.filter((teamView) => teamView.state === "active").length;
	const stats = [theme.fg("muted", plural(teamViews.length, "team"))];
	if (activeCount > 0) stats.push(theme.fg("success", `${activeCount} active`));
	if (unreadableCount > 0) stats.push(theme.fg("warning", `${unreadableCount} unreadable`));
	const header = headerLine(theme, "Team List", "", stats);
	if (teamViews.length === 0) return [header, `${treeConnector(theme, "└")}${theme.fg("muted", "no teams")}`];
	const nameWidth = Math.max(...teamViews.map((teamView) => teamView.name.length));
	const stateWidth = Math.max(...teamViews.map((teamView) => teamView.state.length));
	const rows: TeamLine[] = teamViews.flatMap((teamView, index) => {
		const branch = index === teamViews.length - 1 ? "└" : "├";
		const rosterText = expanded ? "" : teamView.members.map((member) => teamListMemberName(theme, teamView, member, roster)).join(theme.fg("muted", glyphs().dot));
		const staleLease = teamView.leaseState === "stale" ? `${dimDot(theme)}${theme.fg("error", "stale lease")}` : "";
		const left = `${treeConnector(theme, branch)}${theme.fg("accent", padVisible(teamView.name, nameWidth))}  ${theme.fg(statusWordToken(teamView.state), padVisible(teamView.state, stateWidth))}  ${rosterText}${staleLease}`;
		const memberRows = expanded ? teammateTree(theme, teamView.members, roster, undefined, treeStem(theme, branch)) : [];
		return [{ left, right: theme.fg("dim", teamListTimestamp(teamView)) }, ...memberRows];
	});
	return [header, ...rows];
}

/** The dim "N more lines · ctrl+o to expand" footer under a collapsed body. */
function expandHint(theme: ThemeLike, hidden: number): string {
	const g = glyphs();
	return theme.fg("dim", `${g.ellipsis} ${hidden} more line${hidden === 1 ? "" : "s"}${g.dot}ctrl+o to expand`);
}

function quotedBody(theme: ThemeLike, message: string, options: { lineLimit: number; barToken: string; indent?: string; barGlyph?: string }): TeamLine[] {
	const glyph = options.barGlyph ?? glyphs().codeBar;
	const marker = options.barToken === "toolBullet" ? toolMarker(theme, glyph) : theme.fg(options.barToken, glyph);
	const bar = `${options.indent ?? "  "}${marker} `;
	const lines = message.replace(/\r\n/g, "\n").split("\n");
	const shown = lines.slice(0, options.lineLimit);
	const body: TeamLine[] = shown.map((line) => ({ prefix: bar, text: line }));
	const hidden = lines.length - shown.length;
	if (hidden > 0) body.push({ prefix: bar, text: expandHint(theme, hidden) });
	return body;
}

const SEND_PREVIEW_LINES = 3;

function actorList(theme: ThemeLike, names: string[], roster: string[], separator: string): string {
	return names.map((name) => theme.fg(actorHueToken(name, roster), name)).join(theme.fg("muted", separator));
}

/** An agent's name in its roster hue, followed by its context reading in the teammate rows' full form when known. */
function agentWithContext(theme: ThemeLike, agent: AgentContextView, roster: string[]): string {
	return [theme.fg(actorHueToken(agent.name, roster), agent.name), inlineFact(theme, "context", agent, "full")].filter((part) => part.length > 0).join(" ");
}

function agentsWithContext(theme: ThemeLike, agents: AgentContextView[], roster: string[], separator: string): string {
	return agents.map((agent) => agentWithContext(theme, agent, roster)).join(theme.fg("muted", separator));
}

/** The pending call names the targets as given. A result names each recipient with its context use, which comes before the character count. */
function sendTarget(theme: ThemeLike, to: string[], roster: string[] = [], agentContext?: AgentContextView[]): string {
	const recipients = agentContext ? agentsWithContext(theme, agentContext, roster, ", ") : actorList(theme, to, roster, ", ");
	return `${theme.fg("muted", `${glyphs().arrow} `)}${recipients}`;
}

function sendStats(theme: ThemeLike, message: string, interrupt: boolean): string[] {
	return [interrupt ? theme.fg("warning", "interrupt") : "", theme.fg("muted", formatCharCount(message.length))];
}

/** @example hasInterruption([]) // false */
function hasInterruption(interrupt: unknown): boolean {
	return interrupt === true || (Array.isArray(interrupt) && interrupt.length > 0);
}

function teamSendHeader(theme: ThemeLike, targets: string[], message: string, interrupt: boolean, roster: string[], agentContext?: AgentContextView[]): string {
	return headerLine(theme, "Team Send", sendTarget(theme, targets, roster, agentContext), sendStats(theme, message, interrupt));
}

export function teamSendLines(theme: ThemeLike, options: { targets: string[]; agentContext?: AgentContextView[]; message: string; interrupt: boolean; expanded: boolean }, roster: string[] = []): TeamLine[] {
	const header = teamSendHeader(theme, options.targets, options.message, options.interrupt, roster, options.agentContext);
	const lineLimit = options.expanded ? Number.POSITIVE_INFINITY : SEND_PREVIEW_LINES;
	return [header, ...quotedBody(theme, options.message, { lineLimit, barToken: "muted" })];
}

export function teamShutdownLines(theme: ThemeLike, team: string, teammates: AgentContextView[], roster: string[] = []): string[] {
	return departedTeammateLines(theme, "Team Shutdown", "stopped", team, teammates, roster);
}

function departedTeammateLines(theme: ThemeLike, label: string, outcome: string, team: string, teammates: AgentContextView[], roster: string[]): string[] {
	const header = headerLine(theme, label, theme.fg("accent", team), [theme.fg("muted", `${plural(teammates.length, "teammate")} ${outcome}`)]);
	if (teammates.length === 0) return [header];
	return [header, `${treeConnector(theme, "└")}${agentsWithContext(theme, teammates, roster, glyphs().dot)}`];
}

/** @example reminderTokenCount("Check the build.") // "~4 tokens" */
function reminderTokenCount(message: string): string {
	const count = estimateTokens({ role: "user", content: message, timestamp: 0 });
	return `~${plural(count, "token")}`;
}

function reminderBody(theme: ThemeLike, target: string, message: string, count = reminderTokenCount(message)): string {
	return callBody(theme, "Schedule Reminder", target, message ? [theme.fg("muted", count)] : []);
}

function reminderCallBody(theme: ThemeLike, args: Record<string, unknown>): string {
	const delayMinutes = args.delayMinutes;
	const message = typeof args.message === "string" ? args.message : "";
	return reminderBody(theme, typeof delayMinutes === "number" ? theme.fg("accent", `in ${plural(delayMinutes, "minute")}`) : "", message);
}

/**
 * A completed reminder row. While live in fullscreen: its due time (dated only when due on another day) and how long until or since it.
 * Otherwise its dated due time, which never changes, so a regular-mode row never redraws.
 */
class ReminderResultView {
	private live?: boolean;
	private dated?: boolean;
	private nextChange = Infinity;
	private state?: ReminderRowState;
	private resolution = 0;
	private lines?: TeamLines;
	private readonly count: string;
	private readonly labels: ReturnType<typeof reminderDueLabels>;

	constructor(
		private readonly theme: ThemeLike,
		private readonly dueMilliseconds: number,
		private readonly message: string,
		private readonly expanded: boolean,
		private readonly clock: ReminderRedrawClock,
		private readonly reminderState: () => ReminderRowState,
		private readonly withinLiveWindow: () => boolean,
	) {
		this.labels = reminderDueLabels(new Date(dueMilliseconds));
		this.count = reminderTokenCount(message);
	}

	invalidate(): void {
		this.lines = undefined;
	}

	render(width: number): string[] {
		const now = Date.now();
		const elapsed = now - this.dueMilliseconds;
		const state = this.reminderState();
		const live = this.clock.fullscreen && (state === "pending" || state === "delivered") && elapsed < MONTH_MILLISECONDS && this.withinLiveWindow();
		const { dayStart, dayEnd } = this.labels;
		const sameDay = now >= dayStart && now < dayEnd;
		const dated = !live || !sameDay;
		if (live !== this.live || dated !== this.dated || state !== this.state || now >= this.nextChange || !this.lines) {
			const timeToken = reminderTimeToken(state);
			const dueTime = this.theme.fg(timeToken, `for ${dated ? this.labels.dated : this.labels.time}`);
			const suffix = REMINDER_TERMINAL_LABELS[state] ?? (live ? relativeReminderDue(this.dueMilliseconds, now) : "");
			const target = suffix ? `${dueTime}${dimDot(this.theme)}${this.theme.fg(timeToken, suffix)}` : dueTime;
			const timing = live ? nextElapsedChange(Math.abs(elapsed), elapsed < 0) : undefined;
			this.nextChange = timing ? now + timing.delay : Infinity;
			this.resolution = timing?.resolution ?? 0;
			this.live = live;
			this.dated = dated;
			this.state = state;
			this.lines = new TeamLines(scheduleReminderLines(this.theme, { target, message: this.message, expanded: this.expanded, count: this.count, state }), this.expanded ? "wrap" : "clip");
		}
		if (live) {
			const nextDayChange = now < dayStart ? dayStart : sameDay ? dayEnd : Infinity;
			this.clock.requestAt(this.nextChange, now, this.resolution);
			this.clock.requestAt(Math.min(nextDayChange, this.dueMilliseconds + MONTH_MILLISECONDS), now);
		}
		return this.lines.render(width);
	}
}

const REMINDER_TERMINAL_LABELS: Partial<Record<ReminderRowState, string>> = { cancelled: "cancelled", gone: "unavailable" };

const REMINDER_MARKERS = {
	delivered: { token: "customMessageLabel", glyph: "ok", bar: { unicode: "│", ascii: ":" } },
	cancelled: { token: "muted", glyph: "line", bar: { unicode: "┆", ascii: "-" } },
	gone: { token: "warning", glyph: "emptyBullet", bar: { unicode: "·", ascii: "." } },
} as const;

function scheduleReminderLines(theme: ThemeLike, options: { target: string; message: string; expanded: boolean; count: string; state: ReminderRowState }): TeamLine[] {
	const marker = options.state === "pending" ? undefined : REMINDER_MARKERS[options.state];
	const prefix = marker ? `${theme.fg(marker.token, glyphs()[marker.glyph].trimEnd())} ` : stackPrefix(theme);
	const header = `${prefix}${reminderBody(theme, options.target, options.message, options.count)}`;
	const lineLimit = options.expanded ? Number.POSITIVE_INFINITY : SEND_PREVIEW_LINES;
	return [header, ...quotedBody(theme, options.message, { lineLimit, barToken: marker?.token ?? "toolBullet", barGlyph: marker?.bar[glyphStyle()] })];
}

type LogIcon = "chevron" | "arrow" | "bullet" | "diamond" | "warn" | "fail";

interface CodeModeResult {
	isError: boolean;
	result: unknown;
}

export interface CodeModeLogRow extends CodeModeResult {
	sequence: number;
	who: string;
	bodyIndex: number;
}

type LogDetail =
	| { style: "text"; text: string; markdown?: true }
	| { style: "actors"; names: string[] }
	| { style: "loud"; token: string; text: string };

interface LogAction {
	sequence: number;
	epochMilliseconds: number;
	who: string;
	icon: LogIcon;
	iconToken: string;
	action: string;
	details: LogDetail[];
	startEpoch?: number;
	salient?: string;
	recipients?: string[];
	messageText?: string;
	codeModeResult?: CodeModeResult;
}

function inlineText(value: unknown): string {
	const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
	return text.replace(/\s+/g, " ").trim();
}

function rawResultText(result: unknown): string {
	const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
	const textPart = content?.find((part) => part?.type === "text" && typeof part.text === "string");
	if (typeof textPart?.text === "string") return textPart.text;
	return typeof result === "string" ? result : (JSON.stringify(result) ?? String(result));
}

function salientArg(args: unknown): string {
	if (args && typeof args === "object" && !Array.isArray(args)) {
		for (const value of Object.values(args)) {
			if (typeof value === "string" && value.trim()) return inlineText(value);
		}
	}
	return inlineText(args);
}

function failureReason(result: unknown): string {
	const raw = rawResultText(result);
	const exitCode = commandExit(raw);
	if (exitCode !== null) return String(exitCode);
	const firstLine = raw.split(/\r?\n/).find((line) => line.trim());
	return firstLine?.trim() || "failed";
}

function textDetail(text: string): LogDetail {
	return { style: "text", text };
}

function proseDetail(text: string): LogDetail {
	return { style: "text", text, markdown: true };
}

function messageDetails(recipients: string[], text: string, interrupt: boolean): LogDetail[] {
	const details: LogDetail[] = [{ style: "actors", names: recipients }];
	if (interrupt) details.push({ style: "loud", token: "warning", text: "interrupt" });
	details.push(proseDetail(text));
	return details;
}

function durationText(startEpoch: number | undefined, endEpoch: number): string {
	if (startEpoch === undefined) return "";
	return `${Math.max(0, Math.round((endEpoch - startEpoch) / 1000))}s`;
}

/** Folds wire entries into one row per action: tool pairs close in place, sends group by sender+message, deliver/ack are absorbed. */
export function foldLogEntries(entries: TeamLogEntry[]): LogAction[] {
	const ellipsis = glyphs().ellipsis;
	const actions: LogAction[] = [];
	const openToolsByMember = new Map<string, Map<unknown, LogAction>>();
	const openTurns = new Map<string, LogAction>();

	for (const entry of entries) {
		const details = entry.details ?? {};
		const who = entry.teammate ?? "main";
		const base = { sequence: entry.sequence, epochMilliseconds: entry.epochMilliseconds, who };

		if (entry.kind === "tool_start") {
			const salient = salientArg(details.args);
			const action: LogAction = {
				...base,
				icon: "chevron",
				iconToken: "borderMuted",
				action: String(details.toolName ?? "tool"),
				details: [textDetail(ellipsis), textDetail(salient)],
				startEpoch: entry.epochMilliseconds,
				salient,
			};
			actions.push(action);
			if (details.toolCallId === undefined) continue;
			const openTools = openToolsByMember.get(who) ?? new Map<unknown, LogAction>();
			openTools.set(details.toolCallId, action);
			openToolsByMember.set(who, openTools);
			continue;
		}
		if (entry.kind === "tool_end") {
			const isError = Boolean(details.isError);
			const openTools = openToolsByMember.get(who);
			const open = openTools?.get(details.toolCallId);
			if (open) {
				openTools!.delete(details.toolCallId);
				open.iconToken = isError ? "error" : "success";
				const closing = [textDetail(durationText(open.startEpoch, entry.epochMilliseconds)), textDetail(open.salient ?? "")];
				open.details = isError ? [{ style: "loud", token: "error", text: failureReason(details.result) }, ...closing] : closing;
				if (open.action === "codemode") open.codeModeResult = { isError, result: details.result };
				continue;
			}
			const toolName = String(details.toolName ?? "tool");
			actions.push({
				...base,
				icon: "chevron",
				iconToken: isError ? "error" : "success",
				action: toolName,
				details: isError ? [{ style: "loud", token: "error", text: failureReason(details.result) }] : [textDetail(inlineText(rawResultText(details.result)))],
				...(toolName === "codemode" ? { codeModeResult: { isError, result: details.result } } : {}),
			});
			continue;
		}
		if (entry.kind === "send") {
			const from = typeof details.from === "string" ? details.from : who;
			const to = String(details.to ?? "");
			const interrupt = Boolean(details.interrupt);
			const last = actions.at(-1);
			if (last?.action === "message" && last.who === from && last.messageText === entry.summary && last.recipients && !last.recipients.includes(to)) {
				last.recipients.push(to);
				last.details = messageDetails(last.recipients, entry.summary, interrupt);
				continue;
			}
			actions.push({
				...base,
				who: from,
				icon: "arrow",
				iconToken: "borderMuted",
				action: "message",
				recipients: [to],
				messageText: entry.summary,
				details: messageDetails([to], entry.summary, interrupt),
			});
			continue;
		}
		if (entry.kind === "deliver" || entry.kind === "ack") continue;
		if (entry.kind === "main_message") {
			actions.push({ ...base, icon: "arrow", iconToken: "borderMuted", action: "message", details: messageDetails(["main"], entry.summary, false) });
			continue;
		}
		if (entry.kind === "status") {
			const word = typeof details.word === "string" ? details.word : "";
			const phrase = typeof details.phrase === "string" ? details.phrase : "";
			actions.push({ ...base, icon: "bullet", iconToken: "borderMuted", action: "status", details: [textDetail(word), proseDetail(phrase)] });
			continue;
		}
		if (entry.kind === "agent_start") {
			const action: LogAction = { ...base, icon: "diamond", iconToken: "borderMuted", action: "attempt", details: [textDetail(ellipsis)], startEpoch: entry.epochMilliseconds };
			actions.push(action);
			openTurns.set(who, action);
			continue;
		}
		if (entry.kind === "agent_end") {
			const messageCount = typeof details.messageCount === "number" ? details.messageCount : undefined;
			const countDetails = messageCount === undefined ? [] : [textDetail(plural(messageCount, "message"))];
			const open = openTurns.get(who);
			if (open) {
				openTurns.delete(who);
				open.details = [textDetail(durationText(open.startEpoch, entry.epochMilliseconds)), ...countDetails];
				continue;
			}
			actions.push({ ...base, icon: "diamond", iconToken: "borderMuted", action: "attempt", details: countDetails });
			continue;
		}
		if (entry.kind === "agent_settled") {
			actions.push({ ...base, icon: "diamond", iconToken: details.aborted ? "warning" : "borderMuted", action: "run", details: [textDetail(details.aborted ? "cancelled" : "ended")] });
			continue;
		}
		if (entry.kind === "spawn") {
			actions.push({
				...base,
				icon: "diamond",
				iconToken: "borderMuted",
				action: "spawn",
				details: [textDetail(typeof details.model === "string" ? piModelName(details.model) ?? details.model : ""), textDetail(typeof details.thinking === "string" ? details.thinking : "")],
			});
			continue;
		}
		if (entry.kind === "stderr" || entry.kind === "exit") {
			actions.push({ ...base, icon: "warn", iconToken: "warning", action: entry.kind, details: [textDetail(entry.summary)] });
			continue;
		}
		actions.push({ ...base, icon: "fail", iconToken: "error", action: "error", details: [{ style: "loud", token: "error", text: entry.summary }] });
	}
	return actions;
}

function logIconGlyph(icon: LogIcon): string {
	const g = glyphs();
	const map: Record<LogIcon, string> = {
		chevron: g.chevron,
		arrow: g.arrow,
		bullet: g.bullet.trim(),
		diamond: g.diamond,
		warn: g.warn,
		fail: g.fail,
	};
	return map[icon];
}

interface LogBodyRow {
	prefix: string;
	details: LogDetail[];
}

/** Turns only a visible row's details into preview parts. The Log tool renders the same parts as plain text. */
export function logBodyParts(theme: ThemeLike, row: string | LogBodyRow, roster: string[]): [string, ...Array<string | { text: string; color: string; markdown?: true }>] {
	if (typeof row === "string") return [row];
	const dot = theme.fg("muted", glyphs().dot);
	const parts: ReturnType<typeof logBodyParts> = [row.prefix];
	for (const detail of row.details) {
		if (detail.style === "text" && !detail.text) continue;
		parts.push(dot, detail.style === "actors"
			? detail.names.map((name) => theme.fg(actorHueToken(name, roster), name)).join(theme.fg("muted", ", "))
			: detail.style === "text" ? { text: detail.text, color: "muted", markdown: detail.markdown }
				: { text: detail.text, color: detail.token });
	}
	return parts;
}

const LOG_ROW_INDENT = "  ";

function logChrome(theme: ThemeLike, sequence: number, seqWidth: number, time: string, timeWidth: number): string {
	return theme.fg("borderMuted", `${LOG_ROW_INDENT}${padVisible(`#${sequence}`, seqWidth)} ${padVisible(time, timeWidth)}`);
}

function sameLocalDay(a: number, b: number): boolean {
	return new Date(a).toDateString() === new Date(b).toDateString();
}

function dayDividerLine(theme: ThemeLike, epochMilliseconds: number): string {
	const rule = glyphs().line;
	return `${LOG_ROW_INDENT}${theme.fg("borderMuted", `${rule.repeat(2)} ${monthDay(epochMilliseconds)} ${rule.repeat(30)}`)}`;
}

/** Log rows show short relative time under an hour and absolute HH:MM:SS after; day dividers carry the date whenever a row is not from "today". */
export function logBodyRows(theme: ThemeLike, actions: LogAction[], roster: string[], nowMilliseconds: number, codeModeRows?: CodeModeLogRow[]): Array<string | LogBodyRow> {
	const g = glyphs();
	const seqWidth = Math.max(...actions.map((action) => `#${action.sequence}`.length));
	const times = actions.map((action) => logRowTime(action.epochMilliseconds, nowMilliseconds));
	const timeWidth = Math.max(...times.map((time) => time.length));
	const whoWidth = Math.max(...actions.map((action) => action.who.length));
	const actionWidth = Math.max(...actions.map((action) => action.action.length));
	const iconWidth = Math.max(...actions.map((action) => visibleLength(logIconGlyph(action.icon))));
	const rows: Array<string | LogBodyRow> = [];
	let previousWho: string | undefined;
	let previousEpoch = nowMilliseconds;
	for (const [index, action] of actions.entries()) {
		if (!sameLocalDay(action.epochMilliseconds, previousEpoch)) {
			rows.push(dayDividerLine(theme, action.epochMilliseconds));
			previousWho = undefined;
		}
		previousEpoch = action.epochMilliseconds;
		let whoStyled = theme.fg(actorHueToken(action.who, roster), padVisible(action.who, whoWidth));
		if (action.who === previousWho) whoStyled = `${DIM_SGR_OPEN}${whoStyled}${DIM_SGR_CLOSE}`;
		previousWho = action.who;
		const icon = theme.fg(action.iconToken, padVisible(logIconGlyph(action.icon), iconWidth));
		const actionName = theme.fg("text", padVisible(action.action, actionWidth));
		if (action.codeModeResult) codeModeRows?.push({ ...action.codeModeResult, sequence: action.sequence, who: action.who, bodyIndex: rows.length });
		const prefix = `${logChrome(theme, action.sequence, seqWidth, times[index]!, timeWidth)} ${whoStyled}  ${icon} ${actionName}`;
		rows.push({ prefix, details: action.details });
	}
	return rows;
}

function filterStats(theme: ThemeLike, filters: Record<string, unknown>, roster: string[]): string[] {
	const stats: string[] = [];
	for (const [key, value] of Object.entries(filters)) {
		const displayValue = Array.isArray(value) ? value.join(",") : value;
		if (typeof displayValue !== "string" || !displayValue) continue;
		if (key === "since") {
			const parsed = Date.parse(displayValue);
			stats.push(theme.fg("borderMuted", `since ${Number.isFinite(parsed) ? timeOfDay(parsed) : displayValue}`));
			continue;
		}
		if (key === "teammate") {
			stats.push(`${theme.fg("borderMuted", "teammate=")}${theme.fg(actorHueToken(displayValue, roster), displayValue)}`);
			continue;
		}
		stats.push(theme.fg("borderMuted", `${key}=${displayValue}`));
	}
	return stats;
}

export function teamLogLines(theme: ThemeLike, view: TeamLogRenderView, codeModeRows?: CodeModeLogRow[]): string[] {
	const g = glyphs();
	const actions = foldLogEntries(view.entries);
	const stats = [
		theme.fg("muted", plural(actions.length, "action")),
		theme.fg("muted", view.returned === view.totalMatched ? plural(view.returned, "event") : `${view.returned} of ${view.totalMatched} events`),
		...filterStats(theme, view.filters ?? {}, view.roster ?? []),
	];
	const header = headerLine(theme, "Team Log", theme.fg("accent", view.team), stats);
	if (view.entries.length === 0) return [header, `${LOG_ROW_INDENT}${theme.fg("muted", "no matching events")}`];

	const footer = view.nextCursor
		? `${LOG_ROW_INDENT}${theme.fg("muted", `${g.ellipsis} older events${g.dot}cursor "${view.nextCursor}"`)}`
		: undefined;
	const roster = view.roster ?? [];
	const rows = logBodyRows(theme, actions, roster, view.nowMilliseconds ?? Date.now(), codeModeRows).map((row) =>
		logBodyParts(theme, row, roster).map((part) => typeof part === "string" ? part : theme.fg(part.color, part.text)).join(""),
	);
	return [header, ...rows, ...(footer ? [footer] : [])];
}

export function teamMessageLines(theme: ThemeLike, details: TeamMessageDetails, roster: string[] = [], lineLimit = Number.POSITIVE_INFINITY): TeamLine[] {
	return [teamMessageHeader(theme, details, roster), ...quotedBody(theme, details.message, { lineLimit, barToken: "accent" })];
}

export function teamMessageHeader(theme: ThemeLike, details: TeamMessageDetails, roster: string[]): string {
	const g = glyphs();
	return [
		theme.fg("accent", `${g.diamond} `),
		theme.fg(actorHueToken(details.from, roster), theme.bold(details.from)),
		theme.fg("muted", ` ${g.arrow} ${details.to ?? "main"}`),
		theme.fg("dim", `${g.dot}${details.team}${g.dot}${relativeTimeText(details.sentAt)}`),
	].join("");
}

/** A header over a quote-barred Markdown body, previewing SEND_PREVIEW_LINES body lines unless expanded. */
class QuotedMarkdownView {
	private md: Markdown;
	private barWidth: number;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private readonly headerStr: string,
		messageText: string,
		private readonly barStr: string,
		mdTheme: MarkdownTheme,
		private readonly expanded: boolean,
		private readonly theme: ThemeLike,
	) {
		this.barWidth = visibleLength(barStr);
		this.md = new Markdown(messageText, 0, 0, mdTheme);
	}

	invalidate(): void {
		this.md.invalidate();
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const header = clipToWidth(this.headerStr, width);
		const bodyWidth = Math.max(1, width - this.barWidth);
		const barred = this.md.render(bodyWidth).map((line) => clipToWidth(`${this.barStr}${line}`, width));
		const shown = this.expanded ? barred : barred.slice(0, SEND_PREVIEW_LINES);
		const hidden = barred.length - shown.length;
		if (hidden > 0) shown.push(clipToWidth(`${this.barStr}${expandHint(this.theme, hidden)}`, width));
		this.cachedLines = [header, ...shown];
		this.cachedWidth = width;
		return this.cachedLines;
	}
}

function accentTeam(theme: ThemeLike, team: unknown): string {
	return typeof team === "string" && team ? theme.fg("accent", team) : "";
}

function callBodyFor(tool: TeamToolName, theme: ThemeLike, args: Record<string, unknown>, roster: string[]): string {
	if (tool === "team_spawn") {
		const teammates = (args.teammates ?? []) as unknown[];
		return callBody(theme, "Team Spawn", accentTeam(theme, args.teamName), [theme.fg("muted", plural(teammates.length, "teammate"))]);
	}
	if (tool === "team_list") {
		return callBody(theme, "Team List", "");
	}
	if (tool === "team_resume") {
		const requested = args.teammates as string[] | undefined;
		const scope = requested?.length ? plural(requested.length, "teammate") : "all stopped";
		return callBody(theme, "Team Resume", accentTeam(theme, args.team), [theme.fg("muted", scope)]);
	}
	if (tool === "team_add_teammates") {
		const teammates = (args.teammates ?? []) as unknown[];
		return callBody(theme, "Team Add", accentTeam(theme, args.team), [theme.fg("muted", plural(teammates.length, "teammate"))]);
	}
	if (tool === "team_update_teammates" || tool === "team_remove_teammates") {
		const teammates = (args.teammates ?? []) as unknown[];
		return callBody(theme, tool === "team_update_teammates" ? "Team Update" : "Team Remove", accentTeam(theme, args.team), [theme.fg("muted", plural(teammates.length, "teammate"))]);
	}
	if (tool === "team_send_message") {
		const message = String(args.message ?? "");
		return callBody(theme, "Team Send", sendTarget(theme, (args.targets ?? []) as string[], roster), sendStats(theme, message, hasInterruption(args.interrupt)));
	}
	if (tool === "team_status") {
		const target = accentTeam(theme, args.team) || theme.fg("muted", "all teams");
		const setting = inlineText(`${String(args.gerund ?? "")} ${String(args.phrase ?? "")}`);
		return callBody(theme, "Team Status", target, setting ? [theme.fg("dim", `set ${setting}`)] : []);
	}
	if (tool === "team_log") {
		const filterStats = ["kind", "search", "since", "cursor"]
			.filter((key) => (typeof args[key] === "string" && args[key]) || (Array.isArray(args[key]) && args[key].length > 0))
			.map((key) => {
				const value = String(args[key]);
				return theme.fg("dim", `${key}=${value}`);
			});
		return callBody(theme, "Team Log", Array.isArray(args.targets) ? actorList(theme, args.targets as string[], roster, ", ") : theme.fg("muted", "all teams"), filterStats);
	}
	return callBody(theme, "Team Shutdown", accentTeam(theme, args.team));
}

function resultLinesFor(tool: TeamToolName, theme: ThemeLike, args: Record<string, unknown>, details: Record<string, unknown>, expanded: boolean, roster: string[], markdownTheme?: MarkdownTheme): TeamLine[] {
	if (tool === "team_spawn") {
		const expansion = expanded ? { commonPrompt: args.commonPrompt as string, markdownTheme: markdownTheme! } : undefined;
		return teamSpawnLines(theme, String(details.teamName), details.teammates as TeammateSpecView[], roster, expansion);
	}
	if (tool === "team_list") {
		const teamViews = ((details.teams ?? []) as Array<Record<string, unknown>>).map((entry) => ({
			name: String(entry.teamName),
			state: String(entry.state),
			leaseState: String(entry.leaseState ?? ""),
			members: (entry.teammates ?? []) as TeamListMemberView[],
			updatedAt: String(entry.updatedAt),
			expiresAt: entry.expiresAt as string | undefined,
		}));
		return teamListLines(theme, teamViews, roster, expanded, ((details.unreadableManifests ?? []) as unknown[]).length);
	}
	if (tool === "team_resume") {
		const teammates = (details.teammates as Array<ResumedMemberView & { contextRestored?: boolean }>).map(({ contextRestored, ...member }) => ({ ...member, restored: contextRestored }));
		return teamResumeLines(theme, String(details.teamName), teammates, teammates.length, roster);
	}
	if (tool === "team_update_teammates") {
		return teamUpdateLines(theme, String(details.teamName), details.teammates as UpdatedMemberView[], roster);
	}
	if (tool === "team_remove_teammates") {
		return departedTeammateLines(theme, "Team Remove", "removed", String(details.teamName), details.removed as AgentContextView[], roster);
	}
	if (tool === "team_add_teammates") {
		const memberCount = Object.keys((details.status ?? {}) as Record<string, unknown>).length;
		return teamAddLines(theme, String(details.teamName), details.addedTeammates as TeammateSpecView[], memberCount, roster, expanded ? markdownTheme! : undefined);
	}
	if (tool === "team_send_message") {
		return teamSendLines(theme, {
			targets: (args.targets ?? []) as string[],
			agentContext: details.agentContext as AgentContextView[] | undefined,
			message: String(args.message ?? ""),
			interrupt: hasInterruption(args.interrupt),
			expanded,
		}, roster);
	}
	if (tool === "team_status") {
		if (details.teams) return allTeamsStatusLines(theme, details.teams as Array<{ teamName: string; status: Record<string, TeamStatusView>; teammates?: Record<string, TeammateView> }>, roster);
		return teamStatusLines(theme, String(details.teamName), details.status as Record<string, TeamStatusView>, roster, details.teammates as Record<string, TeammateView> | undefined);
	}
	if (tool === "team_log") {
		const filters = (details.filters ?? {}) as Record<string, unknown>;
		const selectedTeams = details.teams as Array<{ teamName: string; teamId: string; roster: string[]; entries: TeamLogEntry[]; totalMatched: number }>;
		const lines = selectedTeams.flatMap((team) => teamLogLines(theme, {
			team: `${team.teamName} (${team.teamId})`, roster: roster.length > 0 ? roster : team.roster,
			entries: team.entries, totalMatched: team.totalMatched, returned: team.entries.length,
			filters: { targets: filters.targets, kind: filters.kind, search: filters.search, since: filters.since },
		}));
		if (selectedTeams.length === 0) lines.push(headerLine(theme, "Team Log", theme.fg("muted", "no teams")));
		if (details.nextCursor) lines.push(theme.fg("muted", `  Older events: cursor "${details.nextCursor}"`));
		return lines;
	}
	return teamShutdownLines(theme, String(details.teamName), (details.agentContext ?? details.teammates) as AgentContextView[], roster);
}

export function renderTeamToolCall(tool: TeamToolName, args: Record<string, unknown>, theme: ThemeLike, context: ToolRenderContextLike, roster: string[] = []) {
	return renderPendingCall(callBodyFor(tool, theme, args ?? {}, roster), theme, context, context?.cwd);
}

export function renderTeamToolResult(
	tool: TeamToolName,
	result: { isError?: boolean; details?: unknown },
	options: { expanded: boolean },
	theme: ThemeLike,
	context: ToolRenderContextLike,
	markdownTheme?: MarkdownTheme,
	roster: string[] = [],
): QuotedMarkdownView | TeamLines {
	const args = (context?.args ?? {}) as Record<string, unknown>;
	if (context?.isError || result?.isError) {
		return new TeamLines(errorLines(theme, callBodyFor(tool, theme, args, roster), textContent(result)), options.expanded ? "wrap" : "clip");
	}
	const details = (result?.details ?? {}) as Record<string, unknown>;
	if (markdownTheme && tool === "team_send_message") {
		const message = String(args.message ?? "");
		const header = teamSendHeader(theme, (args.targets ?? []) as string[], message, hasInterruption(args.interrupt), roster, details.agentContext as AgentContextView[] | undefined);
		const bar = `  ${theme.fg("muted", glyphs().codeBar)} `;
		return new QuotedMarkdownView(header, message, bar, markdownTheme, options.expanded, theme);
	}
	return new TeamLines(resultLinesFor(tool, theme, args, details, options.expanded, roster, markdownTheme), options.expanded ? "wrap" : "clip");
}

export function renderReminderToolCall(args: Record<string, unknown>, theme: ThemeLike, context: ToolRenderContextLike) {
	return renderPendingCall(reminderCallBody(theme, args ?? {}), theme, context, context?.cwd);
}

export function renderReminderToolResult(
	result: { isError?: boolean; details?: unknown },
	options: { expanded: boolean },
	theme: ThemeLike,
	context: ToolRenderContextLike,
	clock: ReminderRedrawClock,
	reminderState: () => ReminderRowState,
	withinLiveWindow: () => boolean,
): TeamLines | ReminderResultView {
	const args = (context?.args ?? {}) as Record<string, unknown>;
	if (context?.isError || result?.isError) {
		return new TeamLines(errorLines(theme, reminderCallBody(theme, args), textContent(result)), options.expanded ? "wrap" : "clip");
	}
	const details = result.details as { scheduledAt: string; message: string };
	return new ReminderResultView(theme, Date.parse(details.scheduledAt), details.message, options.expanded, clock, reminderState, withinLiveWindow);
}

interface ReminderClock {
	day: string;
	time: string;
	relative: string;
}

/**
 * Splits a reminder tool's time text into its day, its time with zone, and its relative part.
 * @example reminderClock("Nov 27, 2026, 6:45pm GMT+2 (in 15m)") // { day: "Nov 27", time: "6:45pm GMT+2", relative: "in 15m" }
 */
function reminderClock(text: string): ReminderClock {
	const match = /^(\w+ \d+), \d+, (\S+ \S+)(?: \((.+)\))?$/.exec(text)!;
	return { day: match[1]!, time: match[2]!, relative: match[3] ?? "" };
}

/** @example clockText({ day: "Nov 28", time: "9:00am GMT+2", relative: "" }, "Nov 27") // "Nov 28, 9:00am" */
function clockText(clock: ReminderClock, today: string): string {
	const time = clock.time.replace(/ \S+$/, "");
	return clock.day === today ? time : `${clock.day}, ${time}`;
}

interface ReminderListDetails {
	now: string;
	reminders: Array<{ id: string; slug: string; armedAt: string; wakeAt: string }>;
}

function reminderListLines(theme: ThemeLike, details: ReminderListDetails): TeamLine[] {
	const now = reminderClock(details.now);
	const header = headerLine(theme, "List Reminders", "", [theme.fg("muted", `${details.reminders.length} pending`), theme.fg("dim", `now ${now.time}`)]);
	if (details.reminders.length === 0) return [header, `${treeConnector(theme, "└")}${theme.fg("muted", "no pending reminders")}`];
	const rows = details.reminders.map((reminder) => ({ ...reminder, wake: reminderClock(reminder.wakeAt), armed: reminderClock(reminder.armedAt) }));
	const slugWidth = Math.max(...rows.map((row) => row.slug.length));
	const idWidth = Math.max(...rows.map((row) => row.id.length));
	const wakeWidth = Math.max(...rows.map((row) => clockText(row.wake, now.day).length));
	const cells = rows.map((row, index) => {
		const branch = index === rows.length - 1 ? "└" : "├";
		const wake = `${theme.fg("text", "wakes ")}${theme.bold(padVisible(clockText(row.wake, now.day), wakeWidth))}`;
		const left = `${treeConnector(theme, branch)}${theme.fg("accent", padVisible(row.slug, slugWidth))}  ${theme.fg("muted", padVisible(row.id, idWidth))}  ${wake}  ${theme.fg("success", row.wake.relative)}`;
		return { left, right: theme.fg("dim", `armed ${clockText(row.armed, now.day)}, ${row.armed.relative}`) };
	});
	// The armed column yields as a whole, before any row's wake facts would clip.
	const rightFrom = Math.max(...cells.map((cell) => visibleLength(cell.left) + 2 + visibleLength(cell.right)));
	return [header, ...cells.map((cell): TeamLine => ({ ...cell, rightFrom }))];
}

export function renderReminderListCall(theme: ThemeLike, context: ToolRenderContextLike) {
	return renderPendingCall(callBody(theme, "List Reminders", ""), theme, context, context?.cwd);
}

export function renderReminderListResult(result: { isError?: boolean; content?: unknown; details?: unknown }, options: { expanded: boolean }, theme: ThemeLike, context: ToolRenderContextLike): TeamLines {
	const mode = options.expanded ? "wrap" : "clip";
	if (context?.isError || result?.isError) return new TeamLines(errorLines(theme, callBody(theme, "List Reminders", ""), textContent(result)), mode);
	return new TeamLines(reminderListLines(theme, result.details as ReminderListDetails), mode);
}

type CancelOutcome = "cancelled" | "delivered" | "unknown";

interface CancelResultView {
	reminder?: string;
	id?: string;
	slug?: string;
	result: CancelOutcome;
	message?: string;
	wakeAt?: string;
}

const CANCEL_OUTCOME_TOKENS: Record<CancelOutcome, string> = { cancelled: "success", delivered: "muted", unknown: "warning" };
const CANCEL_OUTCOME_NOTES: Record<Exclude<CancelOutcome, "cancelled">, string> = { delivered: "already delivered, nothing to cancel", unknown: "no reminder with this ID or slug" };

function cancelCallBody(theme: ThemeLike, args: Record<string, unknown>, counts: string[] = []): string {
	const requested = args.reminders as string[] | undefined;
	return callBody(theme, "Cancel Reminders", "", [theme.fg("muted", requested ? `${requested.length} requested` : "all pending"), ...counts]);
}

function cancelReminderLines(theme: ThemeLike, args: Record<string, unknown>, results: CancelResultView[], expanded: boolean): TeamLine[] {
	const counts = (Object.keys(CANCEL_OUTCOME_TOKENS) as CancelOutcome[]).flatMap((outcome) => {
		const count = results.filter((entry) => entry.result === outcome).length;
		return count > 0 ? [theme.fg(CANCEL_OUTCOME_TOKENS[outcome], `${count} ${outcome}`)] : [];
	});
	const header = `${stackPrefix(theme)}${cancelCallBody(theme, args, counts)}`;
	if (results.length === 0) return [header, `${treeConnector(theme, "└")}${theme.fg("muted", "nothing to cancel")}`];
	const outcomeWidth = Math.max(...results.map((entry) => entry.result.length));
	const nameWidth = Math.max(...results.map((entry) => (entry.slug ?? entry.reminder!).length));
	const idWidth = Math.max(...results.map((entry) => (entry.id ?? "").length));
	const lineLimit = expanded ? Number.POSITIVE_INFINITY : SEND_PREVIEW_LINES;
	return [header, ...results.flatMap((entry, index): TeamLine[] => {
		const branch = index === results.length - 1 ? "└" : "├";
		const name = entry.slug ? theme.fg("accent", padVisible(entry.slug, nameWidth)) : theme.fg("warning", padVisible(entry.reminder!, nameWidth));
		const note = entry.result === "cancelled" ? `${theme.fg("text", "was due ")}${theme.bold(clockText(reminderClock(entry.wakeAt!), ""))}` : theme.fg("dim", CANCEL_OUTCOME_NOTES[entry.result]);
		const row = `${treeConnector(theme, branch)}${theme.fg(CANCEL_OUTCOME_TOKENS[entry.result], padVisible(entry.result, outcomeWidth))}  ${name}  ${theme.fg("muted", padVisible(entry.id ?? "", idWidth))}  ${note}`;
		if (entry.message === undefined) return [row];
		return [row, ...quotedBody(theme, entry.message, { lineLimit, barToken: "muted", indent: `${treeStem(theme, branch)}  ` })];
	})];
}

export function renderReminderCancelCall(args: Record<string, unknown>, theme: ThemeLike, context: ToolRenderContextLike) {
	return renderPendingCall(cancelCallBody(theme, args ?? {}), theme, context, context?.cwd);
}

export function renderReminderCancelResult(result: { isError?: boolean; content?: unknown; details?: unknown }, options: { expanded: boolean }, theme: ThemeLike, context: ToolRenderContextLike): TeamLines {
	const mode = options.expanded ? "wrap" : "clip";
	const args = (context?.args ?? {}) as Record<string, unknown>;
	if (context?.isError || result?.isError) return new TeamLines(errorLines(theme, cancelCallBody(theme, args), textContent(result)), mode);
	return new TeamLines(cancelReminderLines(theme, args, (result.details as { results: CancelResultView[] }).results, options.expanded), mode);
}

const USAGE_METER_CELLS = 20;

/** @example tokenCount(1000) // "1M"; tokenCount(272) // "272k" */
function tokenCount(thousands: number): string {
	return thousands >= 1000 ? `${Number((thousands / 1000).toFixed(1))}M` : `${thousands}k`;
}

/** One meter row per agent in a context-window report. The caller's own line is named `selfName`. */
function contextUsageLines(theme: ThemeLike, report: string, selfName: string, roster: string[]): TeamLine[] {
	const agents = report.split("\n").map(parseContextWindowReport).map((line) => ({ ...line, name: line.teammate ?? selfName }));
	const teams = [...new Set(agents.flatMap((agent) => (agent.team ? [agent.team] : [])))];
	const header = headerLine(theme, "Context Window Usage", teams.map((team) => theme.fg("accent", team)).join(theme.fg("dim", ", ")), [theme.fg("muted", plural(agents.length, "agent"))]);
	const nameWidth = Math.max(...agents.map((agent) => agent.name.length));
	const usedWidth = Math.max(...agents.map((agent) => tokenCount(agent.thousandsUsed).length));
	const windowWidth = Math.max(...agents.map((agent) => tokenCount(agent.thousandsAvailable).length));
	return [header, ...agents.map((agent, index) => {
		const branch = index === agents.length - 1 ? "└" : "├";
		const filled = Math.min(USAGE_METER_CELLS, Math.max(0, Math.round((agent.percent / 100) * USAGE_METER_CELLS)));
		const meter = `${contextHeat(theme, agent.percent, "━".repeat(filled))}${theme.fg("borderMuted", "─".repeat(USAGE_METER_CELLS - filled))}`;
		const percent = theme.fg("text", theme.bold(`${agent.percent}%`.padStart(4)));
		const figures = `${theme.fg("text", tokenCount(agent.thousandsUsed).padStart(usedWidth))}${theme.fg("muted", ` of ${tokenCount(agent.thousandsAvailable).padEnd(windowWidth)}`)}${dimDot(theme)}${theme.fg("text", tokenCount(agent.thousandsAvailable - agent.thousandsUsed))}${theme.fg("muted", " left")}`;
		return `${treeConnector(theme, branch)}${theme.fg(actorHueToken(agent.name, roster), padVisible(agent.name, nameWidth))}  ${meter} ${percent}  ${figures}`;
	})];
}

export function renderContextUsageCall(theme: ThemeLike, context: ToolRenderContextLike) {
	return renderPendingCall(callBody(theme, "Context Window Usage", ""), theme, context, context?.cwd);
}

export function renderContextUsageResult(result: { isError?: boolean; content?: unknown }, options: { expanded: boolean }, theme: ThemeLike, context: ToolRenderContextLike, selfName: string, roster: string[]): TeamLines {
	const mode = options.expanded ? "wrap" : "clip";
	if (context?.isError || result?.isError) return new TeamLines(errorLines(theme, callBody(theme, "Context Window Usage", ""), textContent(result)), mode);
	return new TeamLines(contextUsageLines(theme, textContent(result), selfName, roster), mode);
}

export function renderTeamMessage(message: { details?: unknown }, options: { expanded: boolean }, theme: ThemeLike, markdownTheme?: MarkdownTheme, roster: string[] = []): QuotedMarkdownView | TeamLines | undefined {
	const details = message.details as TeamMessageDetails | undefined;
	if (!details?.from || !details?.team || typeof details.message !== "string") return undefined;
	if (markdownTheme) {
		const bar = `  ${theme.fg("accent", glyphs().codeBar)} `;
		return new QuotedMarkdownView(teamMessageHeader(theme, details, roster), details.message, bar, markdownTheme, options.expanded, theme);
	}
	const lineLimit = options.expanded ? Number.POSITIVE_INFINITY : SEND_PREVIEW_LINES;
	return new TeamLines(teamMessageLines(theme, details, roster, lineLimit), options.expanded ? "wrap" : "clip");
}
