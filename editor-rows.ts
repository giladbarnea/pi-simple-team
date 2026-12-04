import { stripVTControlCharacters } from "node:util";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { PendingReminder } from "@giladbarnea/pi-wake";
import { nextElapsedChange, relativeReminderDue, reminderDueLabels, reminderTimeToken } from "@giladbarnea/pi-wake/presentation";
import { toneOf } from "./render-support/heat.ts";

const widgetKey = "pi-simple-team-editor-rows";
const pulseFrames = ["●••", "•●•", "••●"] as const;
const pulseInterval = 320;
const pulseWidth = 5;
const separator = " · ";

/** The leading names that fit, the last possibly truncated, and the muted tail after them. */
type WorkingFit = { names: string[]; tail: string };

/** @example fittingWorkers(["reviewer", "fixer"], 24) // { names: ["reviewer", "fixer"], tail: " working" } */
function fittingWorkers(names: readonly string[], width: number): WorkingFit | undefined {
	if (visibleWidth(`${names.join(separator)} working`) <= width) return { names: [...names], tail: " working" };
	let best: WorkingFit | undefined;
	for (const [index, name] of names.entries()) {
		const shown = names.slice(0, index + 1);
		const tail = `${separator}+${names.length - index - 1} working`;
		if (visibleWidth(shown.join(separator) + tail) <= width) {
			best = { names: shown, tail };
			continue;
		}
		if (index !== 0) return best;
		const nameTail = names.length === 1 ? " working" : tail;
		const nameWidth = width - visibleWidth(nameTail);
		return nameWidth >= 4 ? { names: [truncateToWidth(name, nameWidth, "…")], tail: nameTail } : undefined;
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
	private workers: { label: string; hue: string }[] = [];
	private workingLayout?: { width: number; fit: WorkingFit | undefined };
	private pulse = 0;
	private pulseTimer?: ReturnType<typeof setInterval>;

	constructor(private readonly ui: ExtensionUIContext) {}

	get workingPulse(): string {
		return pulseFrames[this.pulse]!;
	}

	/** `hue` is the worker's roster hue token. Its name shows in that hue at the muted label's luminance. */
	setWorkers(workers: readonly { team: string; name: string; hue: string }[]): void {
		const counts = new Map<string, number>();
		for (const { name } of workers) counts.set(name, (counts.get(name) ?? 0) + 1);
		const labeled = workers.map(({ team, name, hue }) => ({ label: counts.get(name)! > 1 ? `${displayName(name)} (${displayName(team)})` : displayName(name), hue }));
		if (labeled.length === this.workers.length && labeled.every((worker, index) => worker.label === this.workers[index]!.label && worker.hue === this.workers[index]!.hue)) return;
		this.workers = labeled;
		this.workingLayout = undefined;
		if (labeled.length === 0) {
			clearInterval(this.pulseTimer);
			this.pulseTimer = undefined;
			this.pulse = 0;
		} else if (!this.pulseTimer) {
			this.pulseTimer = setInterval(() => {
				if (!this.workingLayout?.fit) return;
				this.pulse = (this.pulse + 1) % pulseFrames.length;
				this.refresh();
			}, pulseInterval);
			this.pulseTimer.unref();
		}
		this.refresh();
	}

	setReminders(reminders: Iterable<PendingReminder>): void {
		let next: PendingReminder | undefined;
		let count = 0;
		for (const reminder of reminders) {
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
			if (this.workingLayout?.width !== width) this.workingLayout = { width, fit: fittingWorkers(this.workers.map(({ label }) => label), width - pulseWidth) };
			const fit = this.workingLayout.fit;
			const names = fit?.names.map((name, index) => toneOf(this.theme, this.workers[index]!.hue, "muted", name)).join(this.theme.fg("muted", separator));
			lines.push(fit
				? ` ${this.theme.fg("accent", this.workingPulse)} ${names}${this.theme.fg("muted", fit.tail)}`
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
