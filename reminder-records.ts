import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface ReminderRecord {
	sessionId: string;
	id: string;
	slug: string;
	message: string;
	armedAt: string;
	wakeAt: string;
	state: "pending" | "delivered" | "cancelled";
}

export const reminderType = "pi-simple-team-reminder";
export const MAX_LIVE_REMINDER_ROWS = 256;

type ScheduleResult = Extract<Extract<SessionEntry, { type: "message" }>["message"], { role: "toolResult" }>;

function scheduledResult(entry: SessionEntry): ScheduleResult | undefined {
	if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "schedule_reminder" || entry.message.isError) return undefined;
	return entry.message;
}

/** @example recentReminderCalls([]).size // 0 */
export function recentReminderCalls(entries: readonly SessionEntry[]): Set<string> {
	const recent = new Set<string>();
	for (let index = entries.length - 1; index >= 0 && recent.size < MAX_LIVE_REMINDER_ROWS; index -= 1) {
		const result = scheduledResult(entries[index]!);
		if (result) recent.add(result.toolCallId);
	}
	return new Set([...recent].reverse());
}

/** Rebind existing tool results without changing their stored shape. A match must belong to this call's own turn and owner. @example reminderIdsByCall([], "s").size // 0 */
export function reminderIdsByCall(entries: readonly SessionEntry[], sessionId: string | undefined): Map<string, string> {
	const byEntry = new Map(entries.map((entry) => [entry.id, entry]));
	const binding = new Map<string, string>();
	for (const entry of entries) {
		const result = scheduledResult(entry);
		if (!result) continue;
		const details = result.details as { slug: string; scheduledAt: string; message: string } | undefined;
		if (!details) continue;
		let matchingRecord: ReminderRecord | undefined;
		let matchedCall = false;
		for (let parent = byEntry.get(entry.parentId ?? ""); parent; parent = byEntry.get(parent.parentId ?? "")) {
			if (parent.type === "message" && parent.message.role === "assistant") {
				matchedCall = parent.message.content.some((part) => part.type === "toolCall" && part.id === result.toolCallId && part.name === result.toolName);
				break;
			}
			if (parent.type !== "custom" || parent.customType !== reminderType) continue;
			const record = parent.data as ReminderRecord;
			if (record.state !== "pending" || record.slug !== details.slug || record.wakeAt !== details.scheduledAt || record.message !== details.message) continue;
			if (matchingRecord) {
				matchedCall = false;
				break;
			}
			matchingRecord = record;
		}
		if (matchedCall && matchingRecord && matchingRecord.sessionId === sessionId) binding.set(result.toolCallId, matchingRecord.id);
	}
	return binding;
}

/** Select this session’s latest reminder records across all branches. @example latestReminderRecords([], "s").size // 0 */
export function latestReminderRecords(entries: readonly SessionEntry[], sessionId: string | undefined): Map<string, ReminderRecord> {
	return new Map(entries
		.flatMap((entry) => entry.type === "custom" && entry.customType === reminderType && (entry.data as ReminderRecord).sessionId === sessionId ? [entry.data as ReminderRecord] : [])
		.map((record) => [record.id, record]));
}
