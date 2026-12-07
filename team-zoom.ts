import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, Markdown, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

import { foldLogEntries, layoutLogRows, logBodyParts, teamMessageHeader, type TeamMessageDetails, type ThemeLike } from "./render.ts";
import { glyphs } from "./render-support/glyphs.ts";
import { limitMessageRows, messageBodyLines, type MessageLine, type PreviewMarkdown } from "./team-preview.ts";
import type { TeamSnapshot } from "./team-ui.ts";
import { nextLogRowTimeChange, type TeamLogEntry, type TeamLogKind } from "./teamlog.ts";
import { ZoomViewport, type ZoomBlock, type ZoomTarget } from "./team-viewport.ts";
import { RetainedText, sanitizeLogText, toolSections, type Section, type SectionPart } from "./team-zoom-text.ts";

export const MESSAGE_LOG_KINDS = new Set<TeamLogKind>(["send", "deliver", "ack", "main_message"]);
const SECTION_PARTS = ["input", "output"] as const;

type LogAction = ReturnType<typeof foldLogEntries>[number];
type LogLayoutRow = ReturnType<typeof layoutLogRows>[number];
interface SectionContent { section: Section; retained: RetainedText }
interface OpenRow {
	full: Set<SectionPart>;
	tool?: { call: NonNullable<LogAction["toolCall"]>; sections: Record<SectionPart, SectionContent> };
	detail?: RetainedText;
	markdown?: Markdown;
}

interface ZoomFeed {
	first?: TeamLogEntry;
	last?: TeamLogEntry;
	length: number;
	count: number;
	actions: LogAction[];
	messages: Array<{ sequence: number; message: TeamMessageDetails }>;
}

interface ZoomLayout {
	team: TeamSnapshot;
	width: number;
	height: number;
	checkedAt: number;
	refreshAt: number;
	roster: string;
}

interface ZoomView {
	label: string;
	title: string;
	lines: string[];
	hint: string;
}

export function teamMessage(entry: TeamLogEntry): TeamMessageDetails | undefined {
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

export class TeamZoom {
	private readonly viewport = new ZoomViewport();
	private readonly openRows = new Map<number, OpenRow>();
	private feed?: ZoomFeed;
	private layout?: ZoomLayout;

	constructor(private readonly widget: "messages" | "log", private readonly theme: ThemeLike, private readonly previews: PreviewMarkdown) {}

	get hasSelection(): boolean { return this.viewport.selected !== undefined; }

	scroll(delta: number): void { this.viewport.scroll(delta); }

	invalidate(): void {
		for (const row of this.openRows.values()) {
			row.tool = undefined;
			row.markdown = undefined;
		}
		this.layout = undefined;
	}

	handleInput(data: string, confirm: boolean): boolean {
		const keys = getKeybindings();
		if (confirm && this.viewport.selected) this.toggle(this.viewport.selected);
		else if (keys.matches(data, "tui.select.up")) this.viewport.move(-1);
		else if (keys.matches(data, "tui.select.down")) this.viewport.move(1);
		else if (keys.matches(data, "tui.select.pageUp")) this.viewport.page(-1);
		else if (keys.matches(data, "tui.select.pageDown")) this.viewport.page(1);
		else return false;
		return true;
	}

	render(team: TeamSnapshot, width: number, height: number): ZoomView {
		this.updateLayout(team, width, height);
		const count = this.feed!.count;
		const lines = this.viewport.draw();
		const messages = this.widget === "messages";
		const label = messages ? "Messages" : "Log";
		const position = this.viewport.atBottom ? "latest" : "older";
		const title = messages ? `Messages · ${count}` : `Log · ${position} ${Math.max(1, lines.length)} rows · ${count} events`;
		if (!count) lines.push(this.theme.fg("muted", messages ? "No recent messages." : "no matching events"));
		const hint = count ? "↑↓ select · Enter toggle · PgUp/PgDn · Esc back" : "Enter/Esc back to team view";
		return { label, title, lines, hint };
	}

	private toggle({ sequence, part }: ZoomTarget): void {
		let focus: ZoomTarget | undefined;
		if (part !== "row") {
			const row = this.openRows.get(sequence)!;
			if (!row.full.delete(part)) row.full.add(part);
		} else if (!this.openRows.delete(sequence)) focus = this.openRow(sequence);
		const layout = this.layout;
		this.layout = undefined;
		if (layout) this.updateLayout(layout.team, layout.width, layout.height);
		if (focus) this.viewport.select(focus, { sequence, part: "row" }, { sequence, part: "output" });
		else this.viewport.reveal(true);
	}

	private openRow(sequence: number): ZoomTarget | undefined {
		const tool = this.feed!.actions.some((action) => action.sequence === sequence && action.toolCall);
		this.openRows.set(sequence, { full: new Set() });
		if (!tool) return undefined;
		return { sequence, part: "input" };
	}

	private updateLayout(team: TeamSnapshot, width: number, height: number): void {
		const previous = this.feed;
		const entries = team.log;
		const now = Date.now();
		const roster = team.roster.join("\0");
		// The retained log only appends/evicts immutable entries, even when a snapshot copies its array.
		const changed = !previous || previous.length !== entries.length || previous.first !== entries[0] || previous.last !== entries.at(-1);
		if (changed) this.updateFeed(entries);
		const layout = this.layout;
		if (!changed && layout?.width === width && layout.height === height && layout.roster === roster
			&& now >= layout.checkedAt && now < layout.refreshAt) return;
		const feed = this.feed!;
		const blocks = this.widget === "log" ? layoutLogRows(feed.actions, now).flatMap((row) => this.logBlocks(row, team.roster, width))
			: this.messageBlocks(feed.messages, team.roster, width, height);
		this.viewport.setBlocks(blocks, height);
		const midnight = new Date(now).setHours(24, 0, 0, 0);
		const refreshAt = this.widget === "log"
			? Math.min(midnight, ...feed.actions.map((action) => nextLogRowTimeChange(action.epochMilliseconds, now)))
			: (Math.floor(now / 60_000) + 1) * 60_000;
		this.layout = { team, width, height, checkedAt: now, refreshAt, roster };
	}

	private updateFeed(entries: TeamLogEntry[]): void {
		const logs = this.widget === "log" ? entries.filter((entry) => !MESSAGE_LOG_KINDS.has(entry.kind)) : [];
		const actions = foldLogEntries(logs, { includeNonText: false });
		const messages = this.widget === "messages" ? entries.flatMap((entry) => {
			const message = teamMessage(entry);
			return message ? [{ sequence: entry.sequence, message }] : [];
		}) : [];
		const retained = new Set((this.widget === "log" ? actions : messages).map(({ sequence }) => sequence));
		for (const sequence of this.openRows.keys()) {
			if (!retained.has(sequence)) this.openRows.delete(sequence);
		}
		this.feed = { first: entries[0], last: entries.at(-1), length: entries.length, count: logs.length + messages.length, actions, messages };
	}

	private bar(selected: boolean, dim = false): string {
		return selected || dim ? `${this.theme.fg(selected ? "accent" : "dim", glyphs().codeBar)} ` : "  ";
	}

	private logBlocks(layout: LogLayoutRow, roster: string[], width: number): ZoomBlock[] {
		const headers = new Map<boolean, string>();
		const drawHeader = (selected: boolean): string => {
			const cached = headers.get(selected);
			if (cached !== undefined) return cached;
			const parts = logBodyParts(this.theme, layout.render(this.theme, roster, selected), roster, selected);
			parts[0] = sliceByColumn(parts[0], 2, visibleWidth(parts[0]));
			const header = `${this.bar(selected)}${this.previews.render(parts, width - 2, "middle")}`;
			headers.set(selected, header);
			return header;
		};
		const action = layout.action;
		if (!action) return [{ height: 1, draw: () => [drawHeader(false)] }];
		const { sequence, toolCall } = action;
		const target = { sequence, part: "row" } as const;
		const header: ZoomBlock = { target, height: 1, draw: (_start, _end, selected) => [drawHeader(selected)] };
		const row = this.openRows.get(sequence);
		if (!row) return [header];
		if (toolCall) {
			if (!row.tool || row.tool.call.start !== toolCall.start || row.tool.call.end !== toolCall.end) {
				const sections = toolSections(toolCall);
				const prepare = (section: Section): SectionContent => ({ section, retained: new RetainedText(section.text, section.syntax) });
				row.tool = { call: toolCall, sections: { input: prepare(sections.input), output: prepare(sections.output) } };
			}
			const actor = layout.actorColumn!;
			const [input, output] = SECTION_PARTS.map((part) => this.sectionBlock(sequence, part, row.tool!.sections[part], row.full.has(part), width, actor));
			const rule = `${" ".repeat(actor)}${this.theme.fg("borderMuted", glyphs().line.repeat(Math.max(0, width - actor)))}`;
			return [header, { height: 1, draw: () => [rule] }, input!, { height: 1, draw: () => [rule] }, output!, { height: 1, draw: () => [""] }];
		}
		const detail = action.fullDetail ?? action.details.flatMap((part) => part.style !== "actors" && part.text ? [part.text] : []).join(" · ");
		row.detail ??= new RetainedText(detail || "No retained detail.");
		const lines = row.detail.wrap(Math.max(1, width - 4));
		return [{ target, height: 1 + lines.length, draw: (start, end, selected) => [
			...(start === 0 ? [drawHeader(selected)] : []),
			...lines.slice(Math.max(0, start - 1), end - 1).map((line) =>
				`${this.bar(selected)}  ${this.theme.fg(action.iconToken === "error" ? "error" : "text", line)}`),
		] }];
	}

	/** A call's Input or Output: its label in the Log's chrome margin, ending before the actor column; its content two columns past it. */
	private sectionBlock(sequence: number, part: SectionPart, { section, retained }: SectionContent, full: boolean, width: number, actorColumn: number): ZoomBlock {
		const labelWidth = actorColumn - 1;
		const lines = retained.wrap(Math.max(1, width - actorColumn - 2));
		const preview = full ? { lines, hidden: 0, omissionIndex: -1 } : retained.preview(lines);
		const annotation = section.annotation;
		const rows = [...(annotation ? [undefined] : []), ...preview.lines];
		if (!rows.length) rows.push("");
		return {
			target: { sequence, part },
			height: rows.length,
			draw: (start, end, selected) => {
				const bar = selected ? this.theme.fg("accent", glyphs().codeBar) : " ";
				const label = this.theme.fg(selected ? "text" : "dim", part.padStart(labelWidth));
				return rows.slice(start, end).map((line, offset) => {
					const index = start + offset;
					const margin = `${index === 0 ? label : " ".repeat(labelWidth)}  `;
					const omission = index - (annotation ? 1 : 0) === preview.omissionIndex;
					const text = line === undefined ? this.theme.fg("muted", annotation!)
						: omission ? this.theme.fg("muted", `⋯ ${preview.hidden} of ${lines.length} lines hidden · Enter shows all`)
						: this.theme.fg(section.tone === "text" && !selected && !section.syntax ? "muted" : section.tone, line);
					return `${bar}${margin}${text}`;
				});
			},
		};
	}

	private messageBlocks(messages: ZoomFeed["messages"], roster: string[], width: number, height: number): ZoomBlock[] {
		return messages.flatMap(({ sequence, message }, index): ZoomBlock[] => {
			const row = this.openRows.get(sequence);
			const bodyWidth = Math.max(1, width - 2);
			let body: readonly MessageLine[];
			if (row) {
				row.markdown ??= new Markdown(sanitizeLogText(message.message), 0, 0, {
					...getMarkdownTheme(), bold: (text) => this.theme.bold(text), highlightCode: undefined,
				});
				body = row.markdown.render(bodyWidth);
			} else {
				body = limitMessageRows(["", ...messageBodyLines(message.message, "")], Math.max(1, height)).slice(1);
			}
			const block: ZoomBlock = { target: { sequence, part: "row" }, height: 1 + body.length, draw: (start, end, selected) => {
				const bar = this.bar(selected, true);
				const lines = body.slice(Math.max(0, start - 1), end - 1).map((line) => {
					const styled = typeof line === "string" ? line : this.previews.render(
						[{ text: line.text, markdown: line.markdown, color: selected ? "text" : "muted" }], bodyWidth, "middle");
					return `${bar}${styled}`;
				});
				if (start === 0) lines.unshift(`${this.bar(selected)}${teamMessageHeader(this.theme, message, roster, undefined, selected)}`);
				return lines;
			} };
			return index === 0 ? [block] : [{ height: 1, draw: () => [""] }, block];
		});
	}
}
