import { stripVTControlCharacters } from "node:util";
import { highlightCode } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";

import type { TeamLogEntry } from "./teamlog.ts";

const SECTION_PREVIEW = { threshold: 6, edge: 2 };
const MAX_HIGHLIGHT_LENGTH = 32_768;

type Syntax = "javascript" | "json";

/** @example sanitizeLogText("\u001b[31mred\r\n\tindented") // "red\n    indented" */
export function sanitizeLogText(text: string): string {
	return stripVTControlCharacters(text).replace(/\r\n/g, "\n").replace(/\t/g, "    ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
}

export interface Section {
	label: string;
	annotation?: string;
	tone: "text" | "muted" | "error";
	text: string;
	syntax?: Syntax;
}

function inputSection(start?: TeamLogEntry): Section {
	if (!start) return { label: "Input not retained", tone: "muted", text: "" };
	const args = start.details?.args;
	const script = (args as { code?: unknown } | undefined)?.code;
	if (start.details?.toolName === "codemode" && typeof script === "string") {
		return { label: "Input", annotation: "JavaScript", tone: "text", text: script, syntax: "javascript" };
	}
	return { label: "Input", annotation: "JSON", tone: "text", text: JSON.stringify(args ?? {}, null, 2), syntax: "json" };
}

function outputSection(end?: TeamLogEntry): Section {
	if (!end) return { label: "Output pending", tone: "muted", text: "" };
	const event = end.details;
	const result = event?.result as {
		content?: Array<{ type: string; text?: string }>;
		details?: { fullOutputPath?: string; truncation?: { truncated?: boolean } };
	} | undefined;
	const parts = result?.content ?? [];
	const textParts = parts.flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []);
	const text = textParts.join("\n");
	const images = parts.filter((part) => part?.type === "image").length;
	const truncated = result?.details?.truncation?.truncated || Boolean(result?.details?.fullOutputPath)
		|| (event?.toolName === "codemode" && textParts.some((part) => /^Warning: truncated output \(original token count: \d+\)\nTotal output lines: \d+/m.test(part)));
	const annotation = [event?.isError && "Failed", truncated && "Pi truncated output",
		images > 0 && `Image output (${images})`, !text && images === 0 && "Empty output"].filter(Boolean).join(" · ");
	return { label: "Output", annotation, tone: event?.isError ? "error" : "text", text };
}

export type SectionPart = "input" | "output";

export function toolSections(call: { start?: TeamLogEntry; end?: TeamLogEntry }): Record<SectionPart, Section> {
	return { input: inputSection(call.start), output: outputSection(call.end) };
}

/** Wraps printable ASCII runs by columns without grapheme segmentation of a giant unbroken line. */
function wrapLine(line: string, width: number): string[] {
	if (line.length > width && /^[!-~]+$/.test(line)) {
		return Array.from({ length: Math.ceil(line.length / width) }, (_, index) => line.slice(index * width, (index + 1) * width));
	}
	return wrapTextWithAnsi(line, width);
}

export class RetainedText {
	private readonly text: string;
	private readonly source: string[];
	private highlighted?: string[];
	private layout?: { width: number; lines: string[] };

	constructor(text: string, private readonly syntax?: Syntax) {
		this.text = sanitizeLogText(text);
		this.source = this.text ? this.text.split("\n") : [];
	}

	get lineCount(): number { return this.source.length; }

	wrap(width: number): string[] {
		if (this.layout?.width === width) return this.layout.lines;
		if (!this.highlighted && this.syntax && this.text.length <= MAX_HIGHLIGHT_LENGTH) {
			this.highlighted = highlightCode(this.text, this.syntax);
		}
		const lines = (this.highlighted ?? this.source).flatMap((line) => wrapLine(line, width));
		this.layout = { width, lines };
		return lines;
	}

	preview(lines: string[]): { lines: string[]; hidden: number; omissionIndex: number } {
		if (lines.length <= SECTION_PREVIEW.threshold) return { lines, hidden: 0, omissionIndex: -1 };
		const { edge } = SECTION_PREVIEW;
		return { lines: [...lines.slice(0, edge), "", ...lines.slice(-edge)], hidden: lines.length - 2 * edge, omissionIndex: edge };
	}
}
