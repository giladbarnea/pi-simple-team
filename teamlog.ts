export type TeamLogKind =
	| "spawn"
	| "send"
	| "deliver"
	| "ack"
	| "status"
	| "agent_start"
	| "agent_end"
	| "agent_settled"
	| "tool_start"
	| "tool_end"
	| "main_message"
	| "stderr"
	| "exit"
	| "error";

export type TeamLogDirection = "main->teammate" | "teammate->main" | "teammate->teammate" | "runtime";

export interface TeamLogEntry {
	sequence: number;
	timestamp: string;
	epochMilliseconds: number;
	team: string;
	teammate?: string;
	direction?: TeamLogDirection;
	kind: TeamLogKind;
	summary: string;
	details?: Record<string, unknown>;
}

export interface TeamLogState {
	log: TeamLogEntry[];
	nextLogSequence: number;
}

export type TeamLogEntryInput = Omit<TeamLogEntry, "sequence" | "timestamp" | "epochMilliseconds">;

export interface TeamLogFilterParams {
	teammate?: string;
	kind?: string[];
	search?: string;
	since?: string;
}

export interface TeamLogPageParams {
	limit?: number;
	cursor?: string;
}

export interface TeamLogPage {
	entries: TeamLogEntry[];
	totalMatched: number;
	returned: number;
	nextCursor?: string;
	limit: number;
}

export interface TeamLogPageView extends TeamLogPage {
	team: string;
}

const MAX_LOG_ENTRIES = 1000;
const DEFAULT_PREVIEW_LENGTH = 160;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const dateFormatter = new Intl.DateTimeFormat("en-US", { month: "long", day: "2-digit" });
const timeFormatter = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

export function timeOfDay(epochMilliseconds: number): string {
	return timeFormatter.format(new Date(epochMilliseconds));
}

export function monthDay(epochMilliseconds: number): string {
	return dateFormatter.format(new Date(epochMilliseconds));
}

const MINUTE_MILLISECONDS = 60_000;
const HOUR_MILLISECONDS = 60 * MINUTE_MILLISECONDS;
const DAY_MILLISECONDS = 24 * HOUR_MILLISECONDS;
const WEEK_MILLISECONDS = 7 * DAY_MILLISECONDS;
export const MONTH_MILLISECONDS = 30 * DAY_MILLISECONDS;

const ELAPSED_TIERS = [
	{ until: HOUR_MILLISECONDS, step: MINUTE_MILLISECONDS },
	{ until: 4 * HOUR_MILLISECONDS, step: MINUTE_MILLISECONDS },
	{ until: DAY_MILLISECONDS, step: HOUR_MILLISECONDS },
	{ until: 2 * DAY_MILLISECONDS, step: HOUR_MILLISECONDS },
	{ until: WEEK_MILLISECONDS, step: DAY_MILLISECONDS },
	{ until: MONTH_MILLISECONDS, step: WEEK_MILLISECONDS },
	{ until: Infinity, step: MONTH_MILLISECONDS },
] as const;

/** @example nextElapsedChange(5 * 3_600_000, false) // { delay: 3_600_000, resolution: 3_600_000 } */
export function nextElapsedChange(elapsedMilliseconds: number, approaching: boolean): { delay: number; resolution: number } {
	const index = ELAPSED_TIERS.findIndex(({ until }) => elapsedMilliseconds < until);
	const { until, step } = ELAPSED_TIERS[index]!;
	if (approaching) {
		if (elapsedMilliseconds < 2 * MINUTE_MILLISECONDS) return { delay: elapsedMilliseconds, resolution: step };
		const lower = index === 0 ? 0 : ELAPSED_TIERS[index - 1]!.until;
		const boundary = Math.max(lower, Math.floor(elapsedMilliseconds / step) * step);
		const crossesTier = boundary === lower;
		return { delay: elapsedMilliseconds - boundary + 1, resolution: crossesTier ? ELAPSED_TIERS[Math.max(0, index - 1)]!.step : step };
	}
	return { delay: Math.min(until - elapsedMilliseconds, step - elapsedMilliseconds % step), resolution: step };
}

/** formatElapsed(12 * 60_000) === "12m"; formatElapsed(33 * 3_600_000) === "1d 9h"; formatElapsed(5 * 86_400_000) === "5d" */
function formatElapsed(elapsedMilliseconds: number): string {
	const tier = ELAPSED_TIERS.findIndex(({ until }) => elapsedMilliseconds < until);
	const hours = Math.floor(elapsedMilliseconds / HOUR_MILLISECONDS);
	switch (tier) {
		case 0: return `${Math.max(1, Math.floor(elapsedMilliseconds / MINUTE_MILLISECONDS))}m`;
		case 1: return `${hours}h ${String(Math.floor((elapsedMilliseconds % HOUR_MILLISECONDS) / MINUTE_MILLISECONDS)).padStart(2, "0")}m`;
		case 2: return `${hours}h`;
		case 3: return `1d ${hours - 24}h`;
		case 4: return `${Math.floor(elapsedMilliseconds / DAY_MILLISECONDS)}d`;
		case 5: return `${Math.floor(elapsedMilliseconds / WEEK_MILLISECONDS)}w`;
	}
	return `${Math.floor(elapsedMilliseconds / MONTH_MILLISECONDS)}mo`;
}

/**
 * Elapsed-only relative time, one grammar across all tiers.
 * relativeTime(now - 20_000, now) === "just now"; relativeTime(now - 12 * 60_000, now) === "12m ago"; relativeTime(now - 5 * 86_400_000, now) === "5d ago"
 */
export function relativeTime(epochMilliseconds: number, nowMilliseconds: number): string {
	const elapsed = Math.max(0, nowMilliseconds - epochMilliseconds);
	if (elapsed < MINUTE_MILLISECONDS) return "just now";
	return `${formatElapsed(elapsed)} ago`;
}

/**
 * Log row time: short elapsed time under an hour, absolute time of day from then on.
 * logRowTime(now - 44 * 60_000, now) === "44m"; logRowTime(now - 20_000, now) === "now"; logRowTime(now - 3_600_000, now) === timeOfDay(now - 3_600_000)
 */
export function logRowTime(epochMilliseconds: number, nowMilliseconds: number): string {
	const elapsed = Math.max(0, nowMilliseconds - epochMilliseconds);
	if (elapsed >= HOUR_MILLISECONDS) return timeOfDay(epochMilliseconds);
	if (elapsed < MINUTE_MILLISECONDS) return "now";
	return formatElapsed(elapsed);
}

/**
 * futureTime(now + 20 * 86_400_000, now) === "in 2w"
 */
export function futureTime(epochMilliseconds: number, nowMilliseconds: number): string {
	return `in ${formatElapsed(Math.max(0, epochMilliseconds - nowMilliseconds))}`;
}

function safeStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

export function preview(value: unknown, maxLength = DEFAULT_PREVIEW_LENGTH): string {
	const text = typeof value === "string" ? value : safeStringify(value);
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxLength) return normalized;
	return `${normalized.slice(0, maxLength)} (truncated, ${normalized.length} chars)`;
}

export function appendTeamLog(state: TeamLogState, input: TeamLogEntryInput, now: Date = new Date()): TeamLogEntry {
	const entry: TeamLogEntry = {
		...input,
		sequence: state.nextLogSequence++,
		timestamp: now.toISOString(),
		epochMilliseconds: now.getTime(),
	};
	state.log.push(entry);
	if (state.log.length > MAX_LOG_ENTRIES) state.log.shift();
	return entry;
}

function parseSince(since: string | undefined): number | undefined {
	if (since === undefined) return undefined;
	const threshold = Date.parse(since);
	if (Number.isNaN(threshold)) throw new Error(`Invalid since timestamp: ${since}`);
	return threshold;
}

function matchesSearch(entry: TeamLogEntry, search: string): boolean {
	const needle = search.toLowerCase();
	const haystacks = [entry.summary, entry.teammate ?? "", entry.direction ?? "", entry.kind, entry.details ? safeStringify(entry.details) : ""];
	return haystacks.some((haystack) => haystack.toLowerCase().includes(needle));
}

export function filterTeamLog(entries: TeamLogEntry[], params: TeamLogFilterParams): TeamLogEntry[] {
	const sinceThreshold = parseSince(params.since);
	return entries.filter((entry) => {
		if (params.teammate !== undefined && entry.teammate !== params.teammate) return false;
		if (params.kind !== undefined && !params.kind.includes(entry.kind)) return false;
		if (sinceThreshold !== undefined && entry.epochMilliseconds < sinceThreshold) return false;
		if (params.search !== undefined && !matchesSearch(entry, params.search)) return false;
		return true;
	});
}

function resolveLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_LIMIT;
	if (!Number.isFinite(limit) || limit < 1) throw new Error(`Invalid limit: ${limit}. Must be at least 1.`);
	return Math.min(Math.floor(limit), MAX_LIMIT);
}

type LogPosition = [epochMilliseconds: number, team: string, sequence: number];

/** @example logPosition({ epochMilliseconds: 1000, team: "review", sequence: 2 }) // [1000, "review", 2] */
function logPosition(entry: Pick<TeamLogEntry, "epochMilliseconds" | "team" | "sequence">): LogPosition {
	return [entry.epochMilliseconds, entry.team, entry.sequence];
}

/** @example compareLogPositions([1000, "a", 1], [1000, "b", 1]) < 0 // true */
function compareLogPositions(left: LogPosition, right: LogPosition): number {
	return left[0] - right[0] || left[1].localeCompare(right[1]) || left[2] - right[2];
}

function parseCursor(cursor: string | undefined): LogPosition | undefined {
	if (cursor === undefined) return undefined;
	let position: unknown;
	try {
		position = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
	} catch {
		throw new Error(`Invalid cursor: ${cursor}`);
	}
	if (!Array.isArray(position) || position.length !== 3 || !Number.isFinite(position[0]) || typeof position[1] !== "string" || !Number.isSafeInteger(position[2])) throw new Error(`Invalid cursor: ${cursor}`);
	return position as LogPosition;
}

export function pageTeamLog(filteredEntries: TeamLogEntry[], params: TeamLogPageParams): TeamLogPage {
	const limit = resolveLimit(params.limit);
	const before = parseCursor(params.cursor);
	const totalMatched = filteredEntries.length;

	const eligible = filteredEntries.filter((entry) => before === undefined || compareLogPositions(logPosition(entry), before) < 0)
		.sort((left, right) => compareLogPositions(logPosition(left), logPosition(right)));

	const pageEntries = eligible.slice(Math.max(0, eligible.length - limit));
	const hasOlder = eligible.length > pageEntries.length;
	const oldestInPage = pageEntries[0];

	return {
		entries: pageEntries,
		totalMatched,
		returned: pageEntries.length,
		nextCursor: hasOlder && oldestInPage ? Buffer.from(JSON.stringify(logPosition(oldestInPage))).toString("base64url") : undefined,
		limit,
	};
}

const COLUMN_WIDTHS = { sequence: 3, time: 8, teammate: 10, kind: 12, direction: 19 } as const;

function column(text: string, width: number): string {
	return text.padEnd(width);
}

function renderRow(entry: TeamLogEntry): string {
	return [
		column(String(entry.sequence).padStart(COLUMN_WIDTHS.sequence, "0"), COLUMN_WIDTHS.sequence),
		column(timeOfDay(entry.epochMilliseconds), COLUMN_WIDTHS.time),
		column(entry.teammate ?? "main", COLUMN_WIDTHS.teammate),
		column(entry.kind, COLUMN_WIDTHS.kind),
		column(entry.direction ?? "", COLUMN_WIDTHS.direction),
		entry.summary,
	].join(" ");
}

export function renderTeamLogPage(view: TeamLogPageView): string {
	const header = `Team ${view.team} — latest ${view.returned} of ${view.totalMatched} matching events`;
	const columnHeader = [
		column("seq", COLUMN_WIDTHS.sequence),
		column("time", COLUMN_WIDTHS.time),
		column("teammate", COLUMN_WIDTHS.teammate),
		column("kind", COLUMN_WIDTHS.kind),
		column("dir", COLUMN_WIDTHS.direction),
		"summary",
	].join(" ");
	const rows = view.entries.map(renderRow);
	const cursorSuffix = view.nextCursor ? ` nextCursor="${view.nextCursor}"` : "";
	const footer = `Showing ${view.returned} of ${view.totalMatched} matching events.${cursorSuffix}`;
	return [header, columnHeader, ...rows, footer].join("\n");
}

/** Child team tools always emit a semantic entry (send/main_message/status), so their tool frames would be pure triplication. */
const TEAM_CHILD_TOOLS = new Set(["team_send_message", "send_main_message", "team_status"]);

export function normalizeChildEvent(team: string, teammate: string, event: Record<string, unknown>): TeamLogEntryInput | undefined {
	const type = event.type;

	if (type === "agent_start") {
		return { team, teammate, direction: "runtime", kind: "agent_start", summary: `${teammate} started` };
	}

	if (type === "agent_end") {
		const messages = event.messages;
		const messageCount = Array.isArray(messages) ? messages.length : undefined;
		const summary = messageCount === undefined ? `${teammate} attempt ended` : `${teammate} attempt ended (${messageCount} message${messageCount === 1 ? "" : "s"})`;
		return { team, teammate, direction: "runtime", kind: "agent_end", summary, details: messageCount === undefined ? undefined : { messageCount } };
	}

	if (type === "agent_settled") {
		return { team, teammate, direction: "runtime", kind: "agent_settled", summary: `${teammate} run ${event.aborted ? "cancelled" : "ended"}`, details: { aborted: event.aborted } };
	}

	if (type === "tool_execution_start") {
		const toolName = String(event.toolName ?? "tool");
		if (TEAM_CHILD_TOOLS.has(toolName)) return undefined;
		return {
			team,
			teammate,
			direction: "runtime",
			kind: "tool_start",
			summary: `${teammate} started ${toolName}: ${preview(event.args)}`,
			details: { toolCallId: event.toolCallId, toolName, args: event.args },
		};
	}

	if (type === "tool_execution_end") {
		const toolName = String(event.toolName ?? "tool");
		if (TEAM_CHILD_TOOLS.has(toolName)) return undefined;
		const isError = Boolean(event.isError);
		return {
			team,
			teammate,
			direction: "runtime",
			kind: "tool_end",
			summary: `${teammate} ${isError ? "failed" : "finished"} ${toolName}: ${preview(event.result)}`,
			details: { toolCallId: event.toolCallId, toolName, isError, result: event.result },
		};
	}

	if (type === "extension_error") {
		return {
			team,
			teammate,
			direction: "runtime",
			kind: "error",
			summary: `${teammate} extension error: ${preview(event.error)}`,
			details: { extensionPath: event.extensionPath, event: event.event, error: event.error },
		};
	}

	return undefined;
}
