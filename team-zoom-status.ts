import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { salientArg, statusClockTime, type ThemeLike } from "./render.ts";
import { padVisible } from "./render-support/ansi.ts";
import { glyphs } from "./render-support/glyphs.ts";
import type { PreviewMarkdown } from "./team-preview.ts";
import type { TeamSnapshot } from "./team-ui.ts";
import { ZoomViewport, type ZoomBlock, type ZoomTarget } from "./team-viewport.ts";
import { sanitizeLogText } from "./team-zoom-text.ts";
import { teamMessage, type ZoomView } from "./team-zoom.ts";
import { FactTable, hasFailed, type FactRow, type TeammateView } from "./teammate-facts.ts";
import { formatElapsed, logRowTime, type TeamLogEntry } from "./teamlog.ts";

/** What main knows about a teammate beyond its row. Main's process holds it, and no agent receives it. */
export interface TeammateDossier {
	brief: string;
	sessionId?: string;
	workChangedAt?: number;
	firstLogSequence: number;
}

type ExpandablePart = Exclude<ZoomTarget["part"], "row" | "input" | "output">;
type Message = NonNullable<ReturnType<typeof teamMessage>>;

/** One labeled detail of an open teammate. `rows` draws its text for a width, whole or as a preview of `previewRows`. */
interface Detail {
	label: string;
	part?: ExpandablePart;
	time?: string;
	/** Short enough to sit on the label's own line when the panel is narrow. */
	short?: true;
	rows(width: number, previewRows: number, selected: boolean): { lines: readonly string[]; expandable?: boolean };
}

interface SentMessage {
	entry: TeamLogEntry;
	message: Message;
}

interface Activity {
	calls: number;
	failed: number;
	lastCall?: TeamLogEntry;
	openCalls: Map<unknown, TeamLogEntry>;
	sent?: SentMessage;
	/** Messages to this teammate that wait for their delivery, and the one being delivered. */
	waiting: SentMessage[];
	arriving?: SentMessage;
	received?: SentMessage;
}

const LABELS = ["now", "last", "calls", "sent", "received", "brief", "session"];
const LABEL_WIDTH = Math.max(...LABELS.map((label) => label.length));
/**
 * Below this panel width, a teammate's facts no longer fit beside its name, so its details leave the margin and start at the selection bar's column.
 * The overlay takes 90% of the terminal, so this means terminals of 72 columns or fewer.
 */
const WIDE_FROM = 60;
const BRIEF_PREVIEW = { threshold: 6, lines: 4 };

/** One pass over the log, so a redraw between two events costs nothing. */
function activityByTeammate(log: readonly TeamLogEntry[], dossiers: Record<string, TeammateDossier>): Map<string, Activity> {
	const activities = new Map<string, Activity>();
	/** The teammate's activity, unless the entry is about main or about a removed teammate of the same name. */
	const of = (name: string | undefined, { sequence }: TeamLogEntry): Activity | undefined => {
		if (name === undefined || !dossiers[name] || sequence < dossiers[name].firstLogSequence) return undefined;
		let activity = activities.get(name);
		if (!activity) activities.set(name, activity = { calls: 0, failed: 0, openCalls: new Map(), waiting: [] });
		return activity;
	};
	for (const entry of log) {
		const message = teamMessage(entry);
		if (message) {
			const sender = of(message.from, entry);
			if (sender) sender.sent = { entry, message };
			// The startup briefing is not a message: its individual part is the brief, which has a row of its own.
			if (!message.message.startsWith("<team-system-message>")) of(message.to, entry)?.waiting.push({ entry, message });
			continue;
		}
		const activity = of(entry.teammate, entry);
		if (!activity) continue;
		if (entry.kind === "deliver") {
			const next = activity.waiting.findIndex(({ entry: sent, message }) => message.from === entry.details!.from && sent.summary === entry.summary);
			activity.arriving = next < 0 ? undefined : activity.waiting.splice(next, 1)[0];
		} else if (entry.kind === "ack") {
			activity.received = activity.arriving ?? activity.received;
		} else if (entry.kind === "tool_start") {
			activity.calls++;
			activity.lastCall = entry;
			activity.openCalls.set(entry.details!.toolCallId, entry);
		} else if (entry.kind === "tool_end") {
			if (activity.openCalls.delete(entry.details!.toolCallId) && entry.details!.isError) activity.failed++;
		} else if (entry.kind === "agent_settled" || entry.kind === "spawn") {
			// A call that a killed process left open ends when the next process starts.
			activity.openCalls.clear();
		}
	}
	return activities;
}

/** The zoomed Status panel: a row per teammate, which Enter opens into what main knows about it. */
export class StatusZoom {
	private readonly viewport = new ZoomViewport("list");
	/** Selection survives roster changes through a number that stays with each name. */
	private readonly numbers = new Map<string, number>();
	private readonly whole = new Set<string>();
	private readonly markdowns = new Map<string, { source: string; markdown: Markdown }>();
	private open?: Set<string>;
	private activity?: { first?: TeamLogEntry; last?: TeamLogEntry; length: number; starts: string; byTeammate: Map<string, Activity> };
	private rowsOf = new Map<string, number>();
	private redraw?: () => void;

	constructor(private readonly theme: ThemeLike, private readonly previews: PreviewMarkdown) {}

	get hasSelection(): boolean { return this.viewport.selected !== undefined; }

	scroll(delta: number): void { this.viewport.scroll(delta); }

	invalidate(): void { this.markdowns.clear(); }

	handleInput(data: string, confirm: boolean): boolean {
		if (!confirm || !this.viewport.selected) return this.viewport.handleInput(data);
		const { sequence, part } = this.viewport.selected;
		const name = [...this.numbers].find(([, number]) => number === sequence)![0];
		const [set, key] = part === "row" ? [this.open!, name] : [this.whole, `${name}\0${part}`];
		if (!set.delete(key)) set.add(key);
		this.redraw!();
		if (part === "row") this.viewport.revealRows(this.rowsOf.get(name)!);
		else this.viewport.reveal(true);
		return true;
	}

	render(team: TeamSnapshot, width: number, height: number): ZoomView {
		this.open ??= new Set(team.roster.length === 1 ? team.roster : []);
		this.redraw = () => this.viewport.setBlocks(this.blocks(team, width), height);
		this.redraw();
		const lines = this.viewport.draw();
		const empty = team.roster.length === 0;
		if (empty) lines.push(this.theme.fg("muted", "No teammates."));
		return { label: "Status", title: `Status · ${team.roster.length}`, lines, hint: empty ? "Enter/Esc back to team view" : "↑↓ select · Enter toggle · Esc back" };
	}

	private activities({ log, roster, dossiers }: TeamSnapshot): Map<string, Activity> {
		const starts = roster.map((name) => `${name}\0${dossiers[name]!.firstLogSequence}`).join("\0");
		const known = this.activity;
		if (known && known.length === log.length && known.first === log[0] && known.last === log.at(-1) && known.starts === starts) return known.byTeammate;
		this.activity = { first: log[0], last: log.at(-1), length: log.length, starts, byTeammate: activityByTeammate(log, dossiers) };
		return this.activity.byTeammate;
	}

	private blocks(team: TeamSnapshot, width: number): ZoomBlock[] {
		if (team.roster.length === 0) return [];
		const now = Date.now();
		const activities = this.activities(team);
		const narrow = width < WIDE_FROM;
		const rows = team.roster.map((name): FactRow => ({ ...(narrow ? { name, live: team.teammates[name]!.live, crashed: team.teammates[name]!.crashed } : team.teammates[name]!), status: team.statuses[name]!.word }));
		const table = new FactTable(this.theme, rows, team.roster, LABEL_WIDTH);
		const column = narrow ? 2 : 2 + Math.max(LABEL_WIDTH, ...team.roster.map((name) => visibleWidth(name))) + 2;
		return team.roster.flatMap((name, index) => {
			if (!this.numbers.has(name)) this.numbers.set(name, this.numbers.size + 1);
			const activity = activities.get(name);
			const state = this.workState(team, name, now);
			const own = [
				...this.rowBlocks(name, rows[index]!, table, team.statuses[name]!, state, column, width),
				...(this.open!.has(name) ? this.detailBlocks(team.teammates[name]!, this.details(team, name, activity, now), narrow, column, width) : []),
			];
			this.rowsOf.set(name, own.reduce((sum, block) => sum + block.height, 0));
			return index === 0 ? own : [{ height: 1, draw: () => [""] }, ...own];
		});
	}

	/** What Pi knows, next to what the teammate says: the pulse while it works, else "idle", with the time from the first minute on. Empty for a stopped one, whose status and dim name say so. */
	private workState(team: TeamSnapshot, name: string, now: number): string {
		const since = team.dossiers[name]!.workChangedAt;
		const elapsed = since === undefined || now - since < 60_000 ? "" : ` ${formatElapsed(now - since)}`;
		if (team.working?.names.includes(name)) return `${this.theme.fg("accent", team.working.pulse)}${this.theme.fg("muted", elapsed)}`;
		if (team.teammates[name]!.live === false) return "";
		return this.theme.fg("muted", `idle${elapsed}`);
	}

	/** An open teammate's details, in groups that a rule separates. */
	private details(team: TeamSnapshot, name: string, activity: Activity | undefined, now: number): Detail[][] {
		const { brief, sessionId } = team.dossiers[name]!;
		const muted = (text: string): string => this.theme.fg("muted", text);
		const plain = (label: string, text: string, short?: true): Detail => ({ label, short, rows: (width) => ({ lines: wrapTextWithAnsi(text, width) }) });
		const running = team.working?.names.includes(name) ? [...activity?.openCalls.values() ?? []].at(-1) : undefined;
		const call = running ?? activity?.lastCall;
		const progress: Detail[] = [];
		if (call) {
			const text = `${String(call.details!.toolName)} · ${salientArg(call.details!.args)}`;
			progress.push({ label: running ? "now" : "last", time: logRowTime(call.epochMilliseconds, now),
				rows: (width, previewRows) => ({ lines: this.preview(text, running ? "text" : "muted", width, previewRows) }) });
			const failed = activity!.failed ? `${muted(glyphs().dot)}${this.theme.fg("error", `${activity!.failed} failed`)}` : "";
			progress.push(plain("calls", `${muted(String(activity!.calls))}${failed}`, true));
		}
		if (activity?.sent) progress.push(this.message(name, "sent", activity.sent.message.to!, activity.sent, now));
		if (activity?.received) progress.push(this.message(name, "received", activity.received.message.from, activity.received, now));
		return [progress, brief.trim() ? [this.brief(name, brief)] : [], sessionId ? [plain("session", muted(sessionId))] : []].filter((group) => group.length > 0);
	}

	private markdown(key: string, source: string): Markdown {
		const known = this.markdowns.get(key);
		if (known?.source === source) return known.markdown;
		const markdown = new Markdown(sanitizeLogText(source), 0, 0, { ...getMarkdownTheme(), bold: (text) => this.theme.bold(text), highlightCode: undefined },
			key.endsWith("\0brief") ? { color: (text) => this.theme.fg("muted", text) } : undefined);
		this.markdowns.set(key, { source, markdown });
		return markdown;
	}

	/** The start of `text` in at most `rows` rows. `reserved` columns stay free at the end of the first row. */
	private preview(text: string, color: string, width: number, rows: number, reserved = 0, markdown?: true): string[] {
		const flat = text.trim().replace(/\s+/g, " ");
		// A solid run holds the reserved columns while the text wraps after it.
		const hold = "█".repeat(reserved < width ? reserved : 0);
		for (let columns = rows * width - reserved; ; columns--) {
			const lines = wrapTextWithAnsi(`${hold}${this.previews.render([{ text: flat, color, markdown }], columns, "end")}`, width);
			if (lines.length <= rows) return [lines[0]!.replace(hold, ""), ...lines.slice(1)];
		}
	}

	/** A message's first rows, or all of it as Markdown. Main is the usual other side, so only another teammate is named. */
	private message(name: string, part: "sent" | "received", other: string, { entry, message }: SentMessage, now: number): Detail {
		const key = `${name}\0${part}`;
		const text = other === "main" ? message.message : `${part === "sent" ? "to " : ""}${other}: ${message.message}`;
		return { label: part, part, time: logRowTime(entry.epochMilliseconds, now), rows: (width, previewRows, selected) => {
			if (this.whole.has(key)) return { lines: this.markdown(key, text).render(width), expandable: true };
			const color = selected || part === "sent" ? "text" : "muted";
			const lines = this.preview(text, color, width, previewRows, 0, true);
			return { lines, expandable: text.trim().includes("\n") || lines.at(-1)!.endsWith("…") };
		} };
	}

	private brief(name: string, source: string): Detail {
		const key = `${name}\0brief`;
		return { label: "brief", part: "brief", rows: (width) => {
			const lines = this.markdown(key, source.trim()).render(width);
			if (lines.length <= BRIEF_PREVIEW.threshold) return { lines };
			if (this.whole.has(key)) return { lines, expandable: true };
			const hidden = `⋯ ${lines.length - BRIEF_PREVIEW.lines} of ${lines.length} lines hidden`;
			const hint = `${hidden} · Enter shows all`;
			return { lines: [...lines.slice(0, BRIEF_PREVIEW.lines), this.theme.fg("muted", visibleWidth(hint) <= width ? hint : hidden)], expandable: true };
		} };
	}

	// Layout: only the methods below place text in columns.

	/** A teammate's fact row and status phrase, whole when the teammate is open. */
	private rowBlocks(name: string, row: FactRow, table: FactTable, status: TeamSnapshot["statuses"][string], state: string, column: number, width: number): ZoomBlock[] {
		const open = this.open!.has(name);
		const time = this.theme.fg("dim", statusClockTime(status.updated));
		const previewRows = open ? Infinity : width < WIDE_FROM ? 2 : 1;
		const phrase = (color: string): string[] => this.preview(status.phrase, color, Math.max(1, width - column), previewRows, visibleWidth(time) + 2, true);
		return [{ target: { sequence: this.numbers.get(name)!, part: "row" }, height: 1 + phrase("muted").length, draw: (start, end, selected) => {
			const factWidth = Math.max(1, width - 2 - visibleWidth(state) - 1);
			return [
				`${this.bar(selected)} ${padVisible(table.fit(row, factWidth), factWidth)} ${state}`,
				...phrase(hasFailed(row) ? "error" : open || selected ? "text" : "muted").map((line, index) => `${" ".repeat(column)}${index === 0 ? `${padVisible(line, width - column - visibleWidth(time))}${time}` : line}`),
			].slice(start, end);
		} }];
	}

	/** Wide: each group under a rule, its labels in the margin. Narrow: the facts that left the teammate's row, then each label on a line of its own. */
	private detailBlocks(view: TeammateView, groups: Detail[][], narrow: boolean, column: number, width: number): ZoomBlock[] {
		if (narrow) {
			const facts = { ...view, name: "" };
			const row = `  ${new FactTable(this.theme, [facts], []).fit(facts, width - 2)}`;
			return [{ height: 1, draw: () => [row] }, ...groups.flat().map((detail) => this.lineDetail(view.name, detail, width))];
		}
		const rule = `${" ".repeat(column)}${this.line(width - column)}`;
		return groups.flatMap((group) => [{ height: 1, draw: () => [rule] }, ...group.map((detail) => this.marginDetail(view.name, detail, column, width))]);
	}

	/** The label in the margin under the name, the text under the status word, the time at the right edge. */
	private marginDetail(name: string, detail: Detail, column: number, width: number): ZoomBlock {
		const time = detail.time ? this.theme.fg("dim", detail.time) : "";
		const room = Math.max(1, width - column - (time ? visibleWidth(time) + 2 : 0));
		const { lines, expandable } = detail.rows(room, 1, false);
		return { target: this.detailTarget(name, detail, expandable), height: lines.length, draw: (start, end, selected) => {
			const label = this.theme.fg(selected ? "text" : "dim", detail.label.padStart(column - 3));
			return (selected ? detail.rows(room, 1, true).lines : lines).slice(start, end).map((line, offset) => {
				const first = start + offset === 0;
				return `${this.bar(selected)}${first ? label : " ".repeat(column - 3)}  ${first && time ? `${padVisible(line, room)}  ${time}` : line}`;
			});
		} };
	}

	/** The label and the time on a line, the text below it from the first column. */
	private lineDetail(name: string, detail: Detail, width: number): ZoomBlock {
		const { lines, expandable } = detail.rows(width, 2, false);
		const time = detail.time ? ` ${this.theme.fg("dim", detail.time)}` : "";
		const beside = detail.short ? `${lines[0]} ` : "";
		return { target: this.detailTarget(name, detail, expandable), height: 1 + (detail.short ? 0 : lines.length), draw: (start, end, selected) => {
			const head = `${selected ? this.bar(true) : this.line(1)}${this.line(1)} ${this.theme.fg(selected ? "text" : "dim", detail.label)} ${beside}`;
			const heading = `${head}${this.line(width - visibleWidth(head) - visibleWidth(time))}${time}`;
			return [heading, ...(detail.short ? [] : selected ? detail.rows(width, 2, true).lines : lines)].slice(start, end);
		} };
	}

	private detailTarget(name: string, { part }: Detail, expandable?: boolean): ZoomTarget | undefined {
		return part && expandable ? { sequence: this.numbers.get(name)!, part } : undefined;
	}

	private line(length: number): string {
		return this.theme.fg("borderMuted", glyphs().line.repeat(Math.max(0, length)));
	}

	private bar(selected: boolean): string {
		return selected ? this.theme.fg("accent", glyphs().codeBar) : " ";
	}
}
