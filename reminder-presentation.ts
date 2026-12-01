import type { ReminderRecord } from "./reminder-records.ts";
import { futureTime, relativeTime } from "./teamlog.ts";

export type ReminderRowState = ReminderRecord["state"] | "gone";

const REMINDER_TIME_TOKENS = { pending: "accent", delivered: "text", cancelled: "muted", gone: "muted" } as const;

/** @example reminderTimeToken("pending") // "accent" */
export function reminderTimeToken(state: ReminderRowState): "accent" | "text" | "muted" {
	return REMINDER_TIME_TOKENS[state];
}

/** @example reminderDueLabels(new Date(2026, 10, 7, 11, 15)).dated // "Nov 7, 11:15am" */
export function reminderDueLabels(due: Date): { time: string; dated: string; dayStart: number; dayEnd: number } {
	const hour = due.getHours();
	const time = `${hour % 12 || 12}:${String(due.getMinutes()).padStart(2, "0")}${hour < 12 ? "am" : "pm"}`;
	const dated = `${due.toDateString().slice(4, 7)} ${due.getDate()}, ${time}`;
	const midnight = new Date(due.getTime());
	const dayStart = midnight.setHours(0, 0, 0, 0);
	const dayEnd = midnight.setDate(midnight.getDate() + 1);
	return { time, dated, dayStart, dayEnd };
}

/** @example relativeReminderDue(0, 0) // "due now" */
export function relativeReminderDue(dueMilliseconds: number, now: number): string {
	if (now < dueMilliseconds) return futureTime(dueMilliseconds, now);
	const relative = relativeTime(dueMilliseconds, now);
	return relative === "just now" ? "due now" : relative;
}
