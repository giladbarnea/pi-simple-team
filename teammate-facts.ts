import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { padVisible } from "./render-support/ansi.ts";
import { glyphs, glyphStyle } from "./render-support/glyphs.ts";
import { contextGauge, contextHeat, type HeatTheme } from "./render-support/heat.ts";
import { piModelName } from "./model-names.ts";

export interface FactTheme extends HeatTheme {
	bold(text: string): string;
}

/** The facts a teammate row can show. A missing field means the view does not show that fact. A stopped teammate (`live: false`) has a dimmed name. */
export interface TeammateView {
	name: string;
	live?: boolean;
	model?: string;
	thinking?: string;
	forkContext?: boolean;
	canManageOwnTeams?: boolean;
	showOnHerdrPane?: boolean;
	contextPercent?: number;
	/** Its process ended without shutting down in order. Its status text is red, like a failed run's. */
	crashed?: boolean;
}

/** A teammate row: its view facts plus the status word, when the view shows one. */
export interface FactRow extends TeammateView {
	status?: string;
}

export type FactKey = "name" | "status" | "model" | "context" | "fork" | "manager" | "thinking" | "herdr";
export type Form = "full" | "short" | "bare" | "icon";
type FormOrHidden = Form | "hidden";

interface Paint {
	theme: FactTheme;
	roster: string[];
	nameWidth: number;
}

/** Each form renders one cell. A cell is empty when the row lacks the fact. */
type Ladder = { full: (row: FactRow, paint: Paint) => string } & Partial<Record<Exclude<Form, "full">, (row: FactRow, paint: Paint) => string>>;

/** Left to right on every teammate row, across every view. */
export const FACT_ORDER: readonly FactKey[] = ["name", "status", "model", "context", "fork", "manager", "thinking", "herdr"];

const TEAMMATE_HUE_TOKENS = ["mdCode", "customMessageLabel", "mdHeading"] as const;

/**
 * actorHueToken("main", ["scout"]) === "accent"; actorHueToken("scout", ["scout"]) === "mdCode"
 */
export function actorHueToken(name: string, roster: string[]): string {
	if (name === "main") return "accent";
	const index = roster.indexOf(name);
	return index === -1 ? "text" : TEAMMATE_HUE_TOKENS[index % TEAMMATE_HUE_TOKENS.length]!;
}

const STATUS_WORD_TOKENS: Record<string, string> = {
	active: "success",
	busy: "success",
	running: "success",
	working: "success",
	blocked: "warning",
	restarted: "warning",
	resumed: "success",
	reloaded: "success",
	waiting: "warning",
	available: "muted",
	dormant: "muted",
	idle: "muted",
	spawned: "muted",
	stopped: "muted",
	done: "dim",
	exited: "dim",
	error: "error",
	failed: "error",
};

/**
 * statusWordToken("working") === "success"; statusWordToken("reviewing") === "accent"
 */
export function statusWordToken(word: string): string {
	return STATUS_WORD_TOKENS[word.trim().toLowerCase()] ?? "accent";
}

/** A hard failure, whose status text is red in every view: the last run failed, or the process crashed. */
export function hasFailed(row: FactRow): boolean {
	return row.crashed === true || statusWordToken(row.status ?? "") === "error";
}

export const DIM_SGR_OPEN = "\x1b[2m";
export const DIM_SGR_CLOSE = "\x1b[22m";

/**
 * The name of a team or teammate that does not run, dimmed the same in every view.
 * @example notRunning("docs") // "\x1b[2mdocs\x1b[22m"
 */
export function notRunning(name: string): string {
	return `${DIM_SGR_OPEN}${name}${DIM_SGR_CLOSE}`;
}

/** @example modelTail("openai-codex/gpt-6-astra") // "gpt-6-astra" */
function modelTail(model: string): string {
	return model.slice(model.lastIndexOf("/") + 1);
}

/** A boolean fact's ladder: every form is empty unless the row sets the flag. */
function flag(field: "forkContext" | "canManageOwnTeams" | "showOnHerdrPane", forms: Record<Form, string>): Ladder {
	const form = (text: string) => (row: FactRow, paint: Paint) => (row[field] ? paint.theme.fg("muted", text) : "");
	return { full: form(forms.full), short: form(forms.short), bare: form(forms.bare), icon: form(forms.icon) };
}

/** The context gauge and percent share one heat color; the label stays quiet. */
function context(label: string, withGauge = true): (row: FactRow, paint: Paint) => string {
	return (row, paint) => {
		if (row.contextPercent === undefined) return "";
		const reading = `${withGauge ? contextGauge(row.contextPercent) : ""}${Math.round(row.contextPercent)}%`;
		return `${contextHeat(paint.theme, row.contextPercent, reading)}${label ? paint.theme.fg("muted", ` ${label}`) : ""}`;
	};
}

const LADDERS: Record<FactKey, Ladder> = {
	name: {
		full: (row, paint) => {
			const name = paint.theme.fg(actorHueToken(row.name, paint.roster), padVisible(row.name, paint.nameWidth));
			return row.live === false ? notRunning(name) : name;
		},
	},
	status: { full: (row, paint) => (row.status ? paint.theme.fg(statusWordToken(row.status), row.status) : "") },
	model: {
		full: (row, paint) => (row.model ? paint.theme.fg("muted", piModelName(row.model) ?? row.model) : ""),
		short: (row, paint) => (row.model ? paint.theme.fg("muted", piModelName(row.model) ?? modelTail(row.model)) : ""),
	},
	context: { full: context("context"), short: context("ctx"), bare: context("ctx", false), icon: context("") },
	fork: flag("forkContext", { full: "⑂ fork", short: "⑂ fork", bare: "fork", icon: "⑂" }),
	manager: flag("canManageOwnTeams", { full: "〒 team manager", short: "〒 manager", bare: "manager", icon: "〒" }),
	thinking: { full: (row, paint) => (row.thinking ? paint.theme.fg("muted", row.thinking) : "") },
	herdr: flag("showOnHerdrPane", { full: "⧉ herdr pane", short: "⧉ herdr", bare: "herdr", icon: "⧉" }),
};

/**
 * The shrink state machine. State N applies the first N steps, so each later state is narrower.
 * First shorten labels, then drop icons from the labels, then keep icons alone, then hide whole facts.
 * Within each phase, the lowest-priority fact gives up width first.
 */
const SHRINK_STEPS: ReadonlyArray<readonly [FactKey, FormOrHidden]> = [
	["herdr", "short"], ["manager", "short"], ["context", "short"], ["model", "short"],
	["herdr", "bare"], ["manager", "bare"], ["fork", "bare"],
	["herdr", "icon"], ["manager", "icon"], ["fork", "icon"], ["context", "icon"],
	["herdr", "hidden"], ["thinking", "hidden"], ["manager", "hidden"], ["fork", "hidden"], ["context", "hidden"], ["model", "hidden"], ["status", "hidden"],
];

const FULL_FORMS = Object.fromEntries(FACT_ORDER.map((key) => [key, "full"])) as Record<FactKey, FormOrHidden>;

/** formsAt(1).herdr === "short" */
function formsAt(state: number): Record<FactKey, FormOrHidden> {
	return Object.fromEntries([...Object.entries(FULL_FORMS), ...SHRINK_STEPS.slice(0, state)]) as Record<FactKey, FormOrHidden>;
}

const COLUMN_GAP = "  ";

/** ASCII terminals have no fact icons, so any fact with a text-only form always uses it. */
function cell(key: FactKey, form: FormOrHidden, row: FactRow, paint: Paint): string {
	if (form === "hidden") return "";
	const ladder = LADDERS[key];
	const shown = glyphStyle() === "ascii" && ladder.bare ? "bare" : form;
	return ladder[shown]!(row, paint);
}

/** One fact, in its icon form unless another is given, for views that list teammates inline. Empty when the row lacks the fact. */
export function inlineFact(theme: FactTheme, key: FactKey, row: FactRow, form: Form = "icon"): string {
	return cell(key, form, row, { theme, roster: [], nameWidth: 0 });
}

/** The cells of every row at one state, padded into aligned columns. Empty columns drop out. */
function layoutRows(rows: FactRow[], paint: Paint, forms: Record<FactKey, FormOrHidden>): string[] {
	const columns = FACT_ORDER.map((key) => rows.map((row) => cell(key, forms[key], row, paint))).filter((cells) => cells.some((text) => visibleWidth(text) > 0));
	const widths = columns.map((cells) => Math.max(...cells.map((text) => visibleWidth(text))));
	return rows.map((_row, rowIndex) => columns.map((cells, columnIndex) => padVisible(cells[rowIndex]!, widths[columnIndex]!)).join(COLUMN_GAP).trimEnd());
}

/** One aligned set of teammate rows that shrinks as a whole to fit a width. */
export class FactTable {
	private readonly paint: Paint;
	private readonly fittedByWidth = new Map<number, string[]>();

	constructor(theme: FactTheme, private readonly rows: FactRow[], roster: string[], minimumNameWidth = 0) {
		this.paint = { theme, roster, nameWidth: Math.max(minimumNameWidth, ...rows.map((row) => visibleWidth(row.name))) };
	}

	/** The row with every fact in its full form. */
	full(row: FactRow): string {
		return this.fitted(Number.POSITIVE_INFINITY)[this.rows.indexOf(row)]!;
	}

	/** The row at the widest state that fits `width`, clipped only when even the narrowest state does not. */
	fit(row: FactRow, width: number): string {
		return truncateToWidth(this.fitted(width)[this.rows.indexOf(row)]!, Math.max(1, width), glyphs().ellipsis);
	}

	private fitted(width: number): string[] {
		const cached = this.fittedByWidth.get(width);
		if (cached) return cached;
		let lines = layoutRows(this.rows, this.paint, formsAt(0));
		for (let state = 1; state <= SHRINK_STEPS.length && Math.max(...lines.map((line) => visibleWidth(line))) > width; state++) {
			lines = layoutRows(this.rows, this.paint, formsAt(state));
		}
		this.fittedByWidth.set(width, lines);
		return lines;
	}
}
