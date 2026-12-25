import { type Component, Container, Markdown, type MarkdownTheme, MouseRegion, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { padVisible, stableRenderWidth, visibleLength } from "./render-support/ansi.ts";
import { glyphs } from "./render-support/glyphs.ts";
import { contextHeat } from "./render-support/heat.ts";
import { parseContextWindowReport } from "./context-window.ts";
import { stackPrefix, toolLabel, treeConnector, treeStem } from "./render-support/theme.ts";
import { commandExit, plural, renderPendingCall, textContent } from "./render-support/text.ts";
import { piModelName } from "./model-names.ts";
import { reminderDueLabels } from "@giladbarnea/pi-wake/presentation";
import { futureTime, logRowTime, monthDay, relativeTime, timeOfDay, type TeamLogEntry } from "./teamlog.ts";
import { actorHueToken, DIM_SGR_CLOSE, DIM_SGR_OPEN, FactTable, hasFailed, inlineFact, notRunning, statusWordToken, type FactRow, type TeammateView } from "./teammate-facts.ts";

export { actorHueToken, hasFailed, notRunning, statusWordToken, type TeammateView };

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

export const teamToolNames = ["team_spawn", "team_list", "team_resume", "team_add_teammates", "team_update_teammates", "team_reload_teammates", "team_remove_teammates", "team_send_message", "team_status", "team_log", "team_shutdown"] as const;
export type TeamToolName = (typeof teamToolNames)[number];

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
	/** The notice of a failed run or of a crashed teammate, drawn red. */
	failed?: true;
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

/**
 * A row with a right-aligned part. With `rightFrom`, the right part shows only at that width or wider, so it never clips the left part.
 * `leftColor` is the color of a left part that a preview draws again. With `roomyLeft`, a longer left part takes the place of `left` at widths where it fits whole, with a gap before the right part.
 */
type RightAlignedTeamLine = { left: string; right: string; rightFrom?: number; leftPrefix?: string; leftColor?: string; roomyLeft?: string };
type StatusPreview = (text: string, width: number, color?: string) => string;

/** A note that wraps under its prefix even in the collapsed view, because clipping would cut off its meaning. */
type NoteTeamLine = { prefix: string; text: string; wrapsCollapsed: true };

export type TeamLine = string | { prefix: string; text: string } | RightAlignedTeamLine | MarkdownTeamLine | FactTeamLine | NoteTeamLine;

function isRightAlignedTeamLine(line: TeamLine): line is RightAlignedTeamLine {
	return typeof line !== "string" && "right" in line;
}

function isMarkdownTeamLine(line: TeamLine): line is MarkdownTeamLine {
	return typeof line !== "string" && "markdown" in line;
}

function isFactTeamLine(line: TeamLine): line is FactTeamLine {
	return typeof line !== "string" && "table" in line;
}

function isNoteTeamLine(line: TeamLine): line is NoteTeamLine {
	return typeof line !== "string" && "wrapsCollapsed" in line;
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
	const source = line.roomyLeft !== undefined && visibleLength(line.roomyLeft) + 2 <= leftWidth ? line.roomyLeft : line.left;
	const left = preview && line.leftPrefix !== undefined ? preview(source, leftWidth - visibleLength(prefix), line.leftColor) : source;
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
			? this.lines.flatMap((line) => (isNoteTeamLine(line) ? wrapTeamLine(line, targetWidth) : clipTeamLines([line], targetWidth)))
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

/** A failed call: its header behind a red bullet with the error's first line, and the rest under the label when expanded. */
function errorLines(theme: ThemeLike, body: string, errorText: string, expanded: boolean): TeamLine[] {
	const bullet = glyphs().bullet;
	const [firstLine, ...rest] = errorText.split(/\r?\n/);
	const header = `${theme.fg("error", bullet)}${body}${dimDot(theme)}${theme.fg("error", firstLine || "failed")}`;
	const indent = " ".repeat(visibleLength(bullet));
	return [header, ...(expanded ? rest : []).map((line) => ({ prefix: indent, text: theme.fg("error", line) }))];
}

/**
 * A word is a non-empty run of non-whitespace.
 * @example formatWordCount("done") // "1 word"; formatWordCount("a b\nc d") // "4 words"; formatWordCount("w ".repeat(4463)) // "4.5k words"; formatWordCount("w ".repeat(45210)) // "45k words"
 */
export function formatWordCount(text: string): string {
	const count = text.match(/\S+/g)?.length ?? 0;
	if (count >= 10_000) return `${Math.round(count / 1000)}k words`;
	if (count >= 1_000) return `${(count / 1000).toFixed(1)}k words`;
	return plural(count, "word");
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

/**
 * The clock time a status was set, in Pi Wake's style, with its date when it was not set today. Computed once, so the row never redraws.
 * @example statusClockTime(new Date().toISOString()) // e.g. "4:49pm"; statusClockTime("2026-11-07T09:15:00Z") // with TZ=Asia/Jerusalem, on another day: "Nov 7, 11:15am"
 */
export function statusClockTime(timestamp: string, nowMilliseconds = Date.now()): string {
	const { time, dated, dayStart, dayEnd } = reminderDueLabels(new Date(timestamp));
	return nowMilliseconds >= dayStart && nowMilliseconds < dayEnd ? time : dated;
}

/** A status row's phrase sits on its own line under the facts, with the clock time it was set right-aligned. */
function statusPhraseLine(theme: ThemeLike, indent: string, { entry, ...row }: StatusRow): TeamLine {
	const text = hasFailed(row) ? { left: theme.fg("error", entry.phrase), leftColor: "error" } : { left: entry.phrase };
	return { leftPrefix: indent, ...text, right: theme.fg("dim", ` ${statusClockTime(entry.updated)}`) };
}

type StatusRow = FactRow & { entry: TeamStatusView };

/** Status rows pair each participant's status with its teammate facts. Main has no teammate facts. */
function statusRows(statuses: Record<string, TeamStatusView>, teammates: Record<string, TeammateView> = {}): StatusRow[] {
	return Object.entries(statuses).map(([name, entry]) => ({ ...teammates[name], name, status: entry.word, entry }));
}

/** Each participant's fact row with its status phrase under it, and an empty row before the next participant. Team Status and the /team overlay share it. */
export function memberRows(theme: ThemeLike, statuses: Record<string, TeamStatusView>, teammates: Record<string, TeammateView> | undefined, roster: string[], indent = ""): TeamLine[] {
	const below = (row: StatusRow, stem: string, isLast: boolean): TeamLine[] => [statusPhraseLine(theme, stem, row), ...(isLast ? [] : [{ prefix: stem, text: "" }])];
	return teammateTree(theme, statusRows(statuses, teammates), roster, below, indent);
}

export function teamStatusLines(theme: ThemeLike, team: string, statuses: Record<string, TeamStatusView>, roster: string[] = [], teammates?: Record<string, TeammateView>, workingCount = 0): TeamLine[] {
	const stats = [theme.fg("muted", plural(Object.keys(statuses).length, "member"))];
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

export interface ReloadedMemberView extends TeammateView {
	active: boolean;
	interrupted: boolean;
	contextRestored: boolean;
}

export function teamReloadLines(theme: ThemeLike, team: string, targets: ReloadedMemberView[], roster: string[] = []): TeamLine[] {
	const interruptedCount = targets.filter((member) => member.interrupted).length;
	const counts = [`${targets.length} reloaded`, interruptedCount > 0 && `${interruptedCount} interrupted`].filter(Boolean).join(", ");
	const header = headerLine(theme, "Team Reload", theme.fg("accent", team), [theme.fg("muted", counts)]);
	const rows = targets.map(({ active, interrupted, contextRestored, ...member }) => ({
		...member,
		status: "reloaded",
		note: [interrupted && "run interrupted", contextRestored ? "history kept" : "empty session", active ? "working" : "idle"].filter(Boolean).join(", "),
	}));
	return [header, ...teammateTree(theme, rows, roster, (row, stem) => [`${stem}${theme.fg("muted", row.note)}`])];
}

export interface TeamListMemberView extends TeammateView {
	live: boolean;
}

export interface TeamListTeamView {
	name: string;
	state: string;
	leaseState: string;
	/** Another Pi session runs this team. */
	otherSession?: boolean;
	members: TeamListMemberView[];
	updatedAt: string;
	expiresAt?: string;
}

function teamListMemberName(theme: ThemeLike, member: TeamListMemberView, roster: string[], withModel: boolean): string {
	const hued = theme.fg(actorHueToken(member.name, roster), member.name);
	return [member.live ? hued : notRunning(hued), withModel ? inlineFact(theme, "model", member, "short") : "", inlineFact(theme, "context", member), inlineFact(theme, "manager", member)].filter((part) => part.length > 0).join(" ");
}

/** The row's right end, which is never cut: when the team expires or last changed, and whether another session runs it. */
function teamListEnd(theme: ThemeLike, teamView: TeamListTeamView): string {
	if (teamView.state === "dormant" && teamView.expiresAt) return theme.fg("dim", `expires ${futureTime(Date.parse(teamView.expiresAt), Date.now())}`);
	const updated = relativeTime(Date.parse(teamView.updatedAt), Date.now());
	return teamView.otherSession ? `${theme.fg("muted", "other session")}${theme.fg("dim", `${glyphs().dot}${updated}`)}` : theme.fg("dim", `updated ${updated}`);
}

function teamListName(theme: ThemeLike, teamView: TeamListTeamView, width: number): string {
	const name = theme.fg("accent", padVisible(teamView.name, width));
	return teamView.state === "active" ? name : notRunning(name);
}

/** Collapsed, each team lists its teammates inline, with their models when that team's row has room for all of them. Expanded, each teammate gets its own fact row. */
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
		const staleLease = teamView.leaseState === "stale" ? `${dimDot(theme)}${theme.fg("error", "stale lease")}` : "";
		const left = (withModels: boolean): string => {
			const rosterText = expanded ? "" : teamView.members.map((member) => teamListMemberName(theme, member, roster, withModels)).join(theme.fg("muted", glyphs().dot));
			return `${treeConnector(theme, branch)}${teamListName(theme, teamView, nameWidth)}  ${theme.fg(statusWordToken(teamView.state), padVisible(teamView.state, stateWidth))}  ${rosterText}${staleLease}`;
		};
		const memberRows = expanded ? teammateTree(theme, teamView.members, roster, undefined, treeStem(theme, branch)) : [];
		return [{ left: left(false), right: teamListEnd(theme, teamView), ...(expanded ? {} : { roomyLeft: left(true) }) }, ...memberRows];
	});
	return [header, ...rows];
}

/** The dim "N more lines · ctrl+o to expand" footer under a collapsed body. Without a count, "more lines" alone. */
function expandHint(theme: ThemeLike, hidden?: number): string {
	const g = glyphs();
	const amount = hidden === undefined ? "more lines" : `${hidden} more line${hidden === 1 ? "" : "s"}`;
	return theme.fg("dim", `${g.ellipsis} ${amount}${g.dot}ctrl+o to expand`);
}

function quotedBody(theme: ThemeLike, message: string, options: { lineLimit: number; barToken: string; indent?: string }): TeamLine[] {
	const bar = `${options.indent ?? "  "}${theme.fg(options.barToken, glyphs().codeBar)} `;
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

/** The pending call names the targets as given. A result names each recipient with its context use, which comes before the word count. */
function sendTarget(theme: ThemeLike, to: string[], roster: string[] = [], agentContext?: AgentContextView[]): string {
	const recipients = agentContext ? agentsWithContext(theme, agentContext, roster, ", ") : actorList(theme, to, roster, ", ");
	return `${theme.fg("muted", `${glyphs().arrow} `)}${recipients}`;
}

function sendStats(theme: ThemeLike, message: string, interrupt: boolean): string[] {
	return [interrupt ? theme.fg("warning", "interrupt") : "", theme.fg("muted", formatWordCount(message))];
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

type LogIcon = "chevron" | "arrow" | "bullet" | "diamond" | "warn" | "fail";

interface LogToolCall {
	start?: TeamLogEntry;
	end?: TeamLogEntry;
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
	toolCall?: LogToolCall;
	fullDetail?: string;
}

function inlineText(value: unknown): string {
	const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
	return text.replace(/\s+/g, " ").trim();
}

function rawResultText(result: unknown, includeNonText = true): string {
	const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
	const textPart = content?.find((part) => part?.type === "text" && typeof part.text === "string");
	if (typeof textPart?.text === "string") return textPart.text;
	if (content && !includeNonText) return "";
	return typeof result === "string" ? result : (JSON.stringify(result) ?? String(result));
}

export function salientArg(args: unknown): string {
	if (args && typeof args === "object" && !Array.isArray(args)) {
		for (const value of Object.values(args)) {
			if (typeof value === "string" && value.trim()) return inlineText(value);
		}
	}
	return inlineText(args);
}

function failureReason(result: unknown, includeNonText: boolean): string {
	const raw = rawResultText(result, includeNonText);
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
export function foldLogEntries(entries: TeamLogEntry[], { includeNonText = true } = {}): LogAction[] {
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
				toolCall: { start: entry },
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
				open.details = isError ? [{ style: "loud", token: "error", text: failureReason(details.result, includeNonText) }, ...closing] : closing;
				open.toolCall = { start: open.toolCall!.start, end: entry };
				continue;
			}
			const toolName = String(details.toolName ?? "tool");
			actions.push({
				...base,
				icon: "chevron",
				iconToken: isError ? "error" : "success",
				action: toolName,
				details: isError ? [{ style: "loud", token: "error", text: failureReason(details.result, includeNonText) }] : [textDetail(inlineText(rawResultText(details.result, includeNonText)))],
				toolCall: { end: entry },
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
				fullDetail: entry.summary,
			});
			continue;
		}
		if (entry.kind === "stderr" || entry.kind === "exit") {
			actions.push({ ...base, icon: "warn", action: entry.kind, ...(details.crashed
				? { iconToken: "error", details: [{ style: "loud", token: "error", text: entry.summary }] }
				: { iconToken: "warning", details: [textDetail(entry.summary)] }) });
			continue;
		}
		actions.push({ ...base, icon: "fail", iconToken: "error", action: "error",
			details: [{ style: "loud", token: "error", text: entry.summary }],
			fullDetail: typeof details.error === "string" ? details.error : undefined });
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
export function logBodyParts(theme: ThemeLike, row: string | LogBodyRow, roster: string[], selected = false): [string, ...Array<string | { text: string; color: string; markdown?: true }>] {
	if (typeof row === "string") return [row];
	const dot = theme.fg(selected ? "text" : "muted", glyphs().dot);
	const parts: ReturnType<typeof logBodyParts> = [row.prefix];
	for (const detail of row.details) {
		if (detail.style === "text" && !detail.text) continue;
		parts.push(dot, detail.style === "actors"
			? detail.names.map((name) => theme.fg(actorHueToken(name, roster), name)).join(theme.fg("muted", ", "))
			: detail.style === "text" ? { text: detail.text, color: selected ? "text" : "muted", markdown: detail.markdown }
				: { text: detail.text, color: detail.token });
	}
	return parts;
}

const LOG_ROW_INDENT = "  ";

function logChrome(theme: ThemeLike, sequence: number, seqWidth: number, time: string, timeWidth: number, selected: boolean): string {
	return theme.fg(selected ? "muted" : "borderMuted", `${LOG_ROW_INDENT}${padVisible(`#${sequence}`, seqWidth)} ${padVisible(time, timeWidth)}`);
}

function sameLocalDay(a: number, b: number): boolean {
	return new Date(a).toDateString() === new Date(b).toDateString();
}

function dayDividerLine(theme: ThemeLike, epochMilliseconds: number): string {
	const rule = glyphs().line;
	return `${LOG_ROW_INDENT}${theme.fg("borderMuted", `${rule.repeat(2)} ${monthDay(epochMilliseconds)} ${rule.repeat(30)}`)}`;
}

interface LogLayoutRow {
	action?: LogAction;
	/** The actor field's start column, counted from the row's first column. */
	actorColumn?: number;
	render(theme: ThemeLike, roster: string[], selected?: boolean): string | LogBodyRow;
}

/** Prepares Log columns without styling offscreen rows. */
export function layoutLogRows(actions: LogAction[], nowMilliseconds: number): LogLayoutRow[] {
	const seqWidth = Math.max(...actions.map((action) => `#${action.sequence}`.length));
	const times = actions.map((action) => logRowTime(action.epochMilliseconds, nowMilliseconds));
	const timeWidth = Math.max(...times.map((time) => time.length));
	const whoWidth = Math.max(...actions.map((action) => action.who.length));
	const actionWidth = Math.max(...actions.map((action) => action.action.length));
	const iconWidth = Math.max(...actions.map((action) => visibleLength(logIconGlyph(action.icon))));
	const rows: LogLayoutRow[] = [];
	let previousWho: string | undefined;
	let previousEpoch = nowMilliseconds;
	for (const [index, action] of actions.entries()) {
		if (!sameLocalDay(action.epochMilliseconds, previousEpoch)) {
			rows.push({ render: (theme) => dayDividerLine(theme, action.epochMilliseconds) });
			previousWho = undefined;
		}
		previousEpoch = action.epochMilliseconds;
		const repeatedActor = action.who === previousWho;
		previousWho = action.who;
		const time = times[index]!;
		rows.push({
			action,
			actorColumn: LOG_ROW_INDENT.length + seqWidth + 1 + timeWidth + 1,
			render(theme, roster, selected = false) {
				const actor = theme.fg(actorHueToken(action.who, roster), padVisible(action.who, whoWidth));
				const who = repeatedActor && !selected ? `${DIM_SGR_OPEN}${actor}${DIM_SGR_CLOSE}` : actor;
				const icon = theme.fg(action.iconToken, padVisible(logIconGlyph(action.icon), iconWidth));
				const name = theme.fg("text", padVisible(action.action, actionWidth));
				const chrome = logChrome(theme, action.sequence, seqWidth, time, timeWidth, selected);
				return { prefix: `${chrome} ${who}  ${icon} ${name}`, details: action.details };
			},
		});
	}
	return rows;
}

export function logBodyRows(theme: ThemeLike, actions: LogAction[], roster: string[], nowMilliseconds: number): Array<string | LogBodyRow> {
	return layoutLogRows(actions, nowMilliseconds).map((row) => row.render(theme, roster));
}

function filterStats(theme: ThemeLike, filters: Record<string, unknown>): string[] {
	const stats: string[] = [];
	for (const [key, value] of Object.entries(filters)) {
		const displayValue = Array.isArray(value) ? value.join(",") : value;
		if (typeof displayValue !== "string" || !displayValue) continue;
		if (key === "since") {
			const parsed = Date.parse(displayValue);
			stats.push(theme.fg("borderMuted", `since ${Number.isFinite(parsed) ? timeOfDay(parsed) : displayValue}`));
			continue;
		}
		stats.push(theme.fg("borderMuted", `${key}=${displayValue}`));
	}
	return stats;
}

export function teamLogLines(theme: ThemeLike, view: TeamLogRenderView): string[] {
	const g = glyphs();
	const actions = foldLogEntries(view.entries);
	const stats = [
		theme.fg("muted", plural(actions.length, "action")),
		theme.fg("muted", view.returned === view.totalMatched ? plural(view.returned, "event") : `${view.returned} of ${view.totalMatched} events`),
		...filterStats(theme, view.filters ?? {}),
	];
	const header = headerLine(theme, "Team Log", theme.fg("accent", view.team), stats);
	if (view.entries.length === 0) return [header, `${LOG_ROW_INDENT}${theme.fg("muted", "no matching events")}`];

	const footer = view.nextCursor
		? `${LOG_ROW_INDENT}${theme.fg("muted", `${g.ellipsis} older events${g.dot}cursor "${view.nextCursor}"`)}`
		: undefined;
	const roster = view.roster ?? [];
	const rows = logBodyRows(theme, actions, roster, view.nowMilliseconds ?? Date.now()).map((row) =>
		logBodyParts(theme, row, roster).map((part) => typeof part === "string" ? part : theme.fg(part.color, part.text)).join(""),
	);
	return [header, ...rows, ...(footer ? [footer] : [])];
}

export function teamMessageLines(theme: ThemeLike, details: TeamMessageDetails, roster: string[] = [], lineLimit = Number.POSITIVE_INFINITY): TeamLine[] {
	return [teamMessageHeader(theme, details, roster, formatWordCount(details.message)), ...quotedBody(theme, details.message, { lineLimit, barToken: messageToken(details) })];
}

function messageToken(details: TeamMessageDetails): string {
	return details.failed ? "error" : "accent";
}

/** A message's sender, recipient and team, then `trailing`: the chat passes the word count, and the `/team` Messages panel keeps the default sent time. */
export function teamMessageHeader(theme: ThemeLike, details: TeamMessageDetails, roster: string[], trailing = relativeTimeText(details.sentAt), selected = false): string {
	const g = glyphs();
	return [
		theme.fg(messageToken(details), `${g.diamond} `),
		theme.fg(actorHueToken(details.from, roster), theme.bold(details.from)),
		theme.fg(selected ? "text" : "muted", ` ${g.arrow} ${details.to ?? "main"}`),
		theme.fg(selected ? "muted" : "dim", `${g.dot}${details.team}${g.dot}${trailing}`),
	].join("");
}

/**
 * The message's first `length` characters, ending at whitespace when there is any, so the cut never splits a word or a link's URL.
 * @example sourceHead("one two three", 9) // "one two"
 */
function sourceHead(message: string, length: number): string {
	if (message.length <= length) return message;
	const head = message.slice(0, length);
	const boundary = head.search(/\s\S*$/);
	return boundary > 0 ? head.slice(0, boundary) : head;
}

/**
 * Renders only as much source as fills the collapsed preview (pi-simple-team#76): Markdown cut off below never styles the shown lines.
 * `hidden` counts the rendered lines left out when the whole message was rendered; it is undefined when the source was cut first.
 */
function previewMarkdownLines(message: string, width: number, markdownTheme: MarkdownTheme): { lines: string[]; hidden?: number } {
	for (let length = (SEND_PREVIEW_LINES + 1) * width; ; length *= 2) {
		const head = sourceHead(message, length);
		const lines = new Markdown(head, 0, 0, markdownTheme).render(width);
		const shown = lines.slice(0, SEND_PREVIEW_LINES);
		if (head === message) return { lines: shown, hidden: lines.length - shown.length };
		if (lines.length > SEND_PREVIEW_LINES) return { lines: shown };
	}
}

/** A header over a quote-barred Markdown body, previewing SEND_PREVIEW_LINES body lines unless expanded. */
class QuotedMarkdownView {
	private barWidth: number;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private readonly headerStr: string,
		private readonly messageText: string,
		private readonly barStr: string,
		private readonly mdTheme: MarkdownTheme,
		private readonly expanded: boolean,
		private readonly theme: ThemeLike,
	) {
		this.barWidth = visibleLength(barStr);
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const header = clipToWidth(this.headerStr, width);
		const bodyWidth = Math.max(1, width - this.barWidth);
		const body = this.expanded
			? { lines: new Markdown(this.messageText, 0, 0, this.mdTheme).render(bodyWidth), hidden: 0 }
			: previewMarkdownLines(this.messageText, bodyWidth, this.mdTheme);
		const shown = body.lines.map((line) => clipToWidth(`${this.barStr}${line}`, width));
		if (body.hidden !== 0) shown.push(clipToWidth(`${this.barStr}${expandHint(this.theme, body.hidden)}`, width));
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
	if (tool === "team_reload_teammates") {
		const teammates = (args.teammates ?? []) as unknown[];
		return callBody(theme, "Team Reload", accentTeam(theme, args.team), [args.interrupt === true ? theme.fg("warning", "interrupt") : "", theme.fg("muted", plural(teammates.length, "teammate"))]);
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
			otherSession: entry.otherSession === true,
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
	if (tool === "team_reload_teammates") {
		const facts = (details.facts ?? {}) as Record<string, TeammateView>;
		const targets = (details.teammates as ReloadedMemberView[]).map((member) => ({ ...facts[member.name], ...member }));
		return teamReloadLines(theme, String(details.teamName), targets, roster);
	}
	if (tool === "team_remove_teammates") {
		const notes = ((details.pendingWakes ?? []) as string[]).map((note): NoteTeamLine => ({ prefix: treeStem(theme, "└"), text: theme.fg("muted", note), wrapsCollapsed: true }));
		return [...departedTeammateLines(theme, "Team Remove", "removed", String(details.teamName), details.removed as AgentContextView[], roster), ...notes];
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
		return teamStatusLines(theme, String(details.teamName), details.status as Record<string, TeamStatusView>, roster, details.teammates as Record<string, TeammateView> | undefined, details.working as number | undefined);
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
	return teamShutdownLines(theme, String(details.teamName), details.agentContext as AgentContextView[], roster);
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
		return new TeamLines(errorLines(theme, callBodyFor(tool, theme, args, roster), textContent(result), options.expanded), options.expanded ? "wrap" : "clip");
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
	if (context?.isError || result?.isError) return new TeamLines(errorLines(theme, callBody(theme, "Context Window Usage", ""), textContent(result), options.expanded), mode);
	return new TeamLines(contextUsageLines(theme, textContent(result), selfName, roster), mode);
}

export function renderTeamMessage(message: { details?: unknown }, options: { expanded: boolean }, theme: ThemeLike, markdownTheme?: MarkdownTheme, roster: string[] = []): QuotedMarkdownView | TeamLines | undefined {
	const details = message.details as TeamMessageDetails | undefined;
	if (!details?.from || !details?.team || typeof details.message !== "string") return undefined;
	if (markdownTheme) {
		const bar = `  ${theme.fg(messageToken(details), glyphs().codeBar)} `;
		return new QuotedMarkdownView(teamMessageHeader(theme, details, roster, formatWordCount(details.message)), details.message, bar, markdownTheme, options.expanded, theme);
	}
	const lineLimit = options.expanded ? Number.POSITIVE_INFINITY : SEND_PREVIEW_LINES;
	return new TeamLines(teamMessageLines(theme, details, roster, lineLimit), options.expanded ? "wrap" : "clip");
}

/** One team message across chat rebuilds: its sender's own team, name, send time and text. */
export function teamMessageKey(message: { details?: unknown }): string {
	const details = message.details as TeamMessageDetails;
	return [details.team, details.from, details.sentAt, details.message].join("\0");
}

/** One notice that has no details, across chat rebuilds: its send time and text. */
export function contentMessageKey(message: { content?: unknown; timestamp?: number }): string {
	return `${message.timestamp}\0${String(message.content)}`;
}

/** What a reattach notice says, read back from the text `composeReattachmentMessage` wrote. */
export interface ReattachedNotice {
	teams: Array<{ name: string; teammates: string[] }>;
	working: number;
	inPanes: number;
	/** The first line of each `Could not reattach team …` paragraph. */
	failures: string[];
}

const REATTACHED_TEAM_LINE = /^Team "(.+)" \(team ID: [^)]+\): (.+)\.$/;
const WORKING_PREFIX = "These were working when your session stopped: ";
const IN_PANES_PREFIX = "Not reattached, because a Herdr pane teammate may still be running in its pane: ";
const FAILURE_PREFIX = "Could not reattach team ";

/**
 * Reads a reattach notice's text. Any other text is not a notice.
 * @example parseReattachedNotice('Team "r" (team ID: m-r): a, b.\n\nThese were working when your session stopped: a (team "r"). Message each one to continue.') // { teams: [{ name: "r", teammates: ["a", "b"] }], working: 1, inPanes: 0, failures: [] }
 * @example parseReattachedNotice("hello") // undefined
 */
export function parseReattachedNotice(text: string): ReattachedNotice | undefined {
	const lines = text.split("\n");
	const teams = lines.flatMap((line) => {
		const match = REATTACHED_TEAM_LINE.exec(line);
		return match ? [{ name: match[1]!, teammates: match[2]!.split(", ") }] : [];
	});
	const listedCount = (prefix: string): number => (lines.find((line) => line.startsWith(prefix))?.match(/ \(team "/g) ?? []).length;
	const notice = { teams, working: listedCount(WORKING_PREFIX), inPanes: listedCount(IN_PANES_PREFIX), failures: lines.filter((line) => line.startsWith(FAILURE_PREFIX)) };
	return notice.teams.length + notice.working + notice.inPanes + notice.failures.length > 0 ? notice : undefined;
}

/**
 * Main's reattach notice as one Team header: each team with its teammates in their hues, how many were working or left in their panes,
 * and the full text quoted under Ctrl+O. A failed reattachment draws in the error look: a red bullet, the failure's first line in red when collapsed,
 * and its paragraphs in red in the quoted text.
 * Text that is not a notice returns undefined, so Pi draws its default box.
 */
export function renderReattachedMessage(message: { content?: unknown }, options: { expanded: boolean }, theme: ThemeLike, roster: string[] = []): TeamLines | undefined {
	const text = typeof message.content === "string" ? message.content : "";
	const notice = parseReattachedNotice(text);
	if (!notice) return undefined;
	const failure = notice.failures[0];
	const stats = [
		...notice.teams.map((team) => `${theme.fg("accent", team.name)} ${actorList(theme, team.teammates, roster, ", ")}`),
		notice.working > 0 ? theme.fg("warning", `${notice.working} ${notice.working === 1 ? "was" : "were"} working`) : "",
		notice.inPanes > 0 ? theme.fg("warning", `${notice.inPanes} left in ${notice.inPanes === 1 ? "its pane" : "their panes"}`) : "",
		options.expanded ? "" : failure ? theme.fg("error", failure) : theme.fg("dim", "ctrl+o to read"),
	];
	const bullet = failure ? theme.fg("error", glyphs().bullet) : stackPrefix(theme);
	const header = `${bullet}${callBody(theme, "Team Reattached", "", stats)}`;
	if (!options.expanded) return new TeamLines([header], "clip");
	const lines = text.split("\n");
	const firstFailure = failure ? lines.indexOf(failure) : lines.length;
	const body = lines.map((line, index) => (line && index >= firstFailure ? theme.fg("error", line) : line)).join("\n");
	return new TeamLines([header, ...quotedBody(theme, body, { lineLimit: Number.POSITIVE_INFINITY, barToken: "muted" })], "wrap");
}

/**
 * Wraps a team message renderer so a left click toggles that one message, as Pi's tool rows do.
 * Shown = Ctrl+O's global `expanded` OR the message's clicked flag. Pi tells a renderer of a Ctrl+O change only by
 * rendering again with the new `expanded`, so the first render that sees a change clears every clicked flag.
 */
// This stays: Pi leaves a custom message's clicks to the component its renderer returns (earendil-works/pi#10524).
export function clickToggledTeamMessages<Message, Options extends { expanded: boolean }, Theme>(
	render: (message: Message, options: Options, theme: Theme) => Component | undefined,
	messageKey: (message: Message) => string,
): (message: Message, options: Options, theme: Theme) => Component | undefined {
	const clicked = new Set<string>();
	let globalExpanded = false;
	return (message, options, theme) => {
		if (options.expanded !== globalExpanded) clicked.clear();
		globalExpanded = options.expanded;
		const view = (): Component | undefined => render(message, { ...options, expanded: options.expanded || clicked.has(messageKey(message)) }, theme);
		const initial = view();
		if (!initial) return undefined;
		const holder = new Container();
		holder.addChild(initial);
		return new MouseRegion(holder, (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			const key = messageKey(message);
			if (!clicked.delete(key)) clicked.add(key);
			holder.clear();
			holder.addChild(view()!);
			return { handled: true };
		});
	};
}
