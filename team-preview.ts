import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

import type { ThemeLike } from "./render.ts";

type MessageBodyLine = { prefix: string; text: string; markdown?: true };
export type MessageLine = string | MessageBodyLine;

/** messageBodyLines("```\ncode\n```\ntext", "").map((line) => !!line.markdown) -> [false, false, false, true] */
export function messageBodyLines(message: string, prefix: string): MessageBodyLine[] {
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

export function limitMessageRows(lines: MessageLine[], height: number): MessageLine[] {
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

/** Strings are already styled chrome. Text parts are literal unless explicitly marked as Markdown. */
export type PreviewPart = string | { text: string; color?: string; markdown?: true };

export class PreviewMarkdown {
	private previousFrame = new Map<string, string>();
	private currentFrame = new Map<string, string>();
	private readonly markdownTheme = { ...getMarkdownTheme(), bold: (text: string) => this.theme.bold(text) };

	constructor(private readonly theme: ThemeLike) {}

	nextFrame(): void {
		this.previousFrame = this.currentFrame;
		this.currentFrame = new Map();
	}

	invalidate(): void {
		this.previousFrame.clear();
		this.currentFrame.clear();
	}

	/** Cuts in terminal columns; every span of raw Markdown that survives a cut is rendered independently. */
	render(parts: readonly PreviewPart[], width: number, cut: "middle" | "end"): string {
		if (width <= 0) return "";
		const columns = parts.map((part) => {
			const text = typeof part === "string" ? part : stripVTControlCharacters(part.text).replace(/\t/g, "   ").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
			return { text, width: visibleWidth(text) };
		});
		const total = columns.reduce((sum, part) => sum + part.width, 0);
		const renderRange = (start: number, end: number): string => {
			let position = 0;
			return columns.map(({ text, width: partWidth }, index) => {
				const left = Math.max(0, start - position);
				const right = Math.min(partWidth, end - position);
				position += partWidth;
				if (right <= left) return "";
				const retained = left === 0 && right === partWidth ? text : sliceByColumn(text, left, right - left, true);
				const part = parts[index]!;
				if (typeof part === "string") return retained;
				if (part.markdown) return this.renderFragment(retained, part.color);
				return part.color ? this.theme.fg(part.color, retained) : retained;
			}).join("");
		};
		if (total <= width) return renderRange(0, total);
		const head = cut === "end" ? width - 1 : Math.ceil((width - 1) / 2);
		const tail = width - 1 - head;
		const left = renderRange(0, head);
		const right = renderRange(total - tail, total);
		const reset = "\x1b[0m";
		return `${left}${left.includes("\x1b") ? reset : ""}…${right}`;
	}

	private renderFragment(text: string, color?: string): string {
		const key = `${color ?? ""}\0${text}`;
		const cached = this.currentFrame.get(key) ?? this.previousFrame.get(key);
		if (cached !== undefined) {
			this.currentFrame.set(key, cached);
			return cached;
		}
		const core = text.trim();
		if (!core) return text;
		const foreground = color ? (value: string) => this.theme.fg(color, value) : undefined;
		const lines = new Markdown(core, 0, 0, this.markdownTheme, { color: foreground }).render(visibleWidth(core));
		// Previews occupy one row. If a block construct or an expanded link needs extra rows, keep its retained source.
		const rendered = lines.length === 1 ? text.replace(core, () => lines[0]!.trimEnd()) : foreground?.(text) ?? text;
		this.currentFrame.set(key, rendered);
		return rendered;
	}
}
