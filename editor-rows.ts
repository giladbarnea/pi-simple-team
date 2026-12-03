import { stripVTControlCharacters } from "node:util";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { relativeReminderDue, reminderDueLabels, reminderTimeToken, type ReminderRowState } from "./reminder-presentation.ts";
import { nextElapsedChange } from "./teamlog.ts";

const widgetKey = "pi-simple-team-editor-rows";
const pulseFrames = ["●••", "•●•", "••●"] as const;
const pulseInterval = 320;
const pulseWidth = 5;
const separator = " · ";

interface ReminderCandidate {
	slug: string;
	wakeAt: Date;
	state: ReminderRowState;
}

/** @example fittingWorkers(["reviewer", "fixer"], 24) // "reviewer · fixer working" */
function fittingWorkers(names: readonly string[], width: number): string | undefined {
	const full = `${names.join(separator)} working`;
	if (visibleWidth(full) <= width) return full;
	let prefix = "";
	let best: string | undefined;
	for (const [index, name] of names.entries()) {
		prefix = prefix ? `${prefix}${separator}${name}` : name;
		const tail = `${separator}+${names.length - index - 1} working`;
		if (visibleWidth(prefix + tail) <= width) {
			best = prefix + tail;
			continue;
		}
		if (index !== 0) return best;
		const nameWidth = width - visibleWidth(names.length === 1 ? " working" : tail);
		return nameWidth >= 4 ? truncateToWidth(name, nameWidth, "…") + (names.length === 1 ? " working" : tail) : undefined;
	}
	return best;
}

/** @example displayName("  reviewer\n(two)  ") // "reviewer (two)" */
function displayName(name: string): string {
	return stripVTControlCharacters(name).replace(/[\x00-\x1f\x7f]+/g, " ").trim() || "?";
}

export class EditorRows implements Component {
	private theme!: Theme;
	private requestRender?: () => void;
	private rendered?: { width: number; lines: string[] };
	private reminder?: { slug: string; dueAt: number; labels: ReturnType<typeof reminderDueLabels>; additional: number };
	private reminderTimer?: ReturnType<typeof setTimeout>;
	private countdown?: { slug: string; relative: string; due: string; additional: number };
	private workers: string[] = [];
	private workingLayout?: { width: number; names: string | undefined };
	private pulse = 0;
	private pulseTimer?: ReturnType<typeof setInterval>;

	constructor(private readonly ui: ExtensionUIContext) {}

	get workingPulse(): string {
		return pulseFrames[this.pulse]!;
	}

	setWorkers(workers: readonly { team: string; name: string }[]): void {
		const counts = new Map<string, number>();
		for (const { name } of workers) counts.set(name, (counts.get(name) ?? 0) + 1);
		const names = workers.map(({ team, name }) => counts.get(name)! > 1 ? `${displayName(name)} (${displayName(team)})` : displayName(name));
		if (names.length === this.workers.length && names.every((name, index) => name === this.workers[index])) return;
		this.workers = names;
		this.workingLayout = undefined;
		if (names.length === 0) {
			clearInterval(this.pulseTimer);
			this.pulseTimer = undefined;
			this.pulse = 0;
		} else if (!this.pulseTimer) {
			this.pulseTimer = setInterval(() => {
				if (!this.workingLayout?.names) return;
				this.pulse = (this.pulse + 1) % pulseFrames.length;
				this.refresh();
			}, pulseInterval);
			this.pulseTimer.unref();
		}
		this.refresh();
	}

	setReminders(reminders: Iterable<ReminderCandidate>): void {
		let next: ReminderCandidate | undefined;
		let count = 0;
		for (const reminder of reminders) {
			if (reminder.state !== "pending") continue;
			count++;
			if (!next || reminder.wakeAt < next.wakeAt) next = reminder;
		}
		this.reminder = next && { slug: next.slug, dueAt: next.wakeAt.getTime(), labels: reminderDueLabels(next.wakeAt), additional: count - 1 };
		this.updateCountdown();
	}

	private readonly updateCountdown = (): void => {
		clearTimeout(this.reminderTimer);
		const previous = this.countdown;
		if (!this.reminder) {
			this.countdown = undefined;
		} else {
			const { slug, dueAt, labels, additional } = this.reminder;
			const now = Date.now();
			this.countdown = { slug, relative: relativeReminderDue(dueAt, now), due: now < labels.dayStart || now >= labels.dayEnd ? labels.dated : labels.time, additional };
			if (now < dueAt) {
				const timing = nextElapsedChange(dueAt - now, true);
				const delay = Math.min(timing.delay, now < labels.dayStart ? labels.dayStart - now : Infinity);
				this.reminderTimer = setTimeout(this.updateCountdown, delay);
				this.reminderTimer.unref();
			}
		}
		if (previous?.slug !== this.countdown?.slug || previous?.relative !== this.countdown?.relative || previous?.due !== this.countdown?.due || previous?.additional !== this.countdown?.additional) this.refresh();
	};

	private refresh(): void {
		this.invalidate();
		const visible = this.countdown || this.workers.length > 0;
		if (visible && !this.requestRender) {
			this.ui.setWidget(widgetKey, (tui, theme) => {
				this.theme = theme;
				this.requestRender = () => tui.requestRender();
				return this;
			});
		} else if (!visible && this.requestRender) {
			this.ui.setWidget(widgetKey, undefined);
			this.requestRender = undefined;
		} else {
			this.requestRender?.();
		}
	}

	render(width: number): string[] {
		if (this.rendered?.width === width) return this.rendered.lines;
		const lines: string[] = [];
		if (this.workers.length > 0) {
			if (this.workingLayout?.width !== width) this.workingLayout = { width, names: fittingWorkers(this.workers, width - pulseWidth) };
			const names = this.workingLayout.names;
			lines.push(names
				? ` ${this.theme.fg("accent", this.workingPulse)} ${this.theme.fg("muted", names)}`
				: this.theme.fg("muted", truncateToWidth(`${this.workers.length} working`, width)));
		}
		if (this.countdown) {
			const { slug, relative, due, additional } = this.countdown;
			const token = reminderTimeToken("pending");
			const lead = ` ${this.theme.fg(token, "◷")} `;
			const dueLabel = `${this.theme.fg("dim", "·")} ${this.theme.fg(token, due)}${additional > 0 ? this.theme.fg("dim", ` +${additional}`) : ""}`;
			const tail = ` ${this.theme.fg(token, relative)} ${dueLabel}`;
			const nameWidth = width - visibleWidth(lead) - visibleWidth(tail);
			lines.push(nameWidth >= 3
				? `${lead}${truncateToWidth(slug, nameWidth, "…")}${tail}`
				: truncateToWidth(`${lead}${this.theme.fg(token, relative.replace(/^in /, ""))} ${dueLabel}`, width, "…"));
		}
		this.rendered = { width, lines };
		return lines;
	}

	invalidate(): void {
		this.rendered = undefined;
	}

	stop(): void {
		this.setWorkers([]);
		this.setReminders([]);
	}
}
