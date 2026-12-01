import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { jest, setSystemTime, test } from "bun:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, ToolExecutionComponent, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMode } from "@earendil-works/pi-tui";
import { stripAnsi } from "../render-support/ansi.ts";
// Load the extension's modules before the test sets TZ, as durable-reminders.test.ts does.
import "../index.ts";

const extensionPath = path.resolve(import.meta.dir, "..", "index.ts");
const MINUTE = 60_000;

/** The TUI handle Pi passes to widget factories: its mode, and a counter of the frames the extension requests. */
interface FakeTui {
	mode: TuiMode;
	requestedFrames: number;
	requestRender(): void;
}

/** An interactive UI context that builds the widgets the extension sets with `tui`, as Pi's interactive mode does. Pi spreads it, so it is a plain object. */
function interactiveUi(tui: FakeTui): ExtensionUIContext {
	const widgets = new Map<string, Component & { dispose?(): void }>();
	return {
		setWidget: (key: string, content: unknown) => {
			widgets.get(key)?.dispose?.();
			widgets.delete(key);
			if (typeof content === "function") widgets.set(key, content(tui as unknown as TUI, undefined));
		},
		setStatus: () => undefined,
		notify: () => undefined,
	} as unknown as ExtensionUIContext;
}

/** Arms a 45-minute reminder at 10:30am Asia/Jerusalem in a Pi session whose TUI runs in `mode`, and returns Pi's own tool row for it. */
async function armedReminderRow(mode: TuiMode, restored?: "same-session" | "fork" | "missing" | "many") {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-reminder-due-"));
	const faux: FauxProviderHandle = fauxProvider({ models: [{ id: "faux-reminder-due" }] });
	const errors: unknown[] = [];
	let paint = (): string => "";
	let painted = "";
	const tui: FakeTui = { mode, requestedFrames: 0, requestRender() { this.requestedFrames += 1; painted = paint(); } };
	const previousTimeZone = process.env.TZ;
	process.env.TZ = "Asia/Jerusalem";
	initTheme("dark");
	jest.useFakeTimers();
	setSystemTime(new Date("2026-11-07T08:30:00Z"));
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "local-test");
	const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, additionalExtensionPaths: [extensionPath], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await resourceLoader.reload();
	const manager = SessionManager.create(directory, path.join(directory, "sessions"));
	const open = async (sessionManager: SessionManager) => {
		const { session } = await createAgentSession({
			cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, resourceLoader, sessionManager,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
		});
		await session.bindExtensions({ uiContext: interactiveUi(tui), mode: "interactive", onError: (error) => errors.push(error) });
		return session;
	};
	let session = await open(manager);
	const messages = restored === "many" ? Array.from({ length: 257 }, (_, index) => `Check build ${index + 1}.`) : ["Check the build."];
	faux.setResponses([fauxAssistantMessage(messages.map((message) => fauxToolCall("schedule_reminder", { delayMinutes: 45, message }))), fauxAssistantMessage("Armed.")]);
	await session.prompt("Arm a reminder.");
	if (restored) {
		const entries = manager.getEntries();
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		await resourceLoader.reload();
		if (restored === "missing") {
			const detached = SessionManager.inMemory(directory, { id: manager.getSessionId() });
			for (const entry of entries) if (entry.type === "message") detached.appendMessage(entry.message);
			session = await open(detached);
		} else {
			const file = restored === "fork" ? manager.createBranchedSession(manager.getLeafId()!) : manager.getSessionFile();
			assert.ok(file, "The saved reminder conversation must have a file.");
			session = await open(SessionManager.open(file));
		}
	}
	const calls = session.messages.flatMap((message) => message.role === "assistant" ? message.content : []).filter((part) => part.type === "toolCall" && part.name === "schedule_reminder");
	const makePaint = (index: number) => {
		const call = calls[index];
		assert.ok(call?.type === "toolCall", "The faux turn ran schedule_reminder.");
		const result = session.messages.find((message) => message.role === "toolResult" && message.toolCallId === call.id);
		assert.ok(result?.role === "toolResult" && !result.isError, `Expected a successful result for ${call.id}.`);
		const component = new ToolExecutionComponent("schedule_reminder", call.id, call.arguments, undefined, session.getToolDefinition("schedule_reminder"), tui as unknown as TUI, directory);
		component.markExecutionStarted();
		component.updateResult({ content: result.content, details: result.details, isError: false });
		return () => component.render(120).map((line) => stripAnsi(line).trim()).find((line) => line.length > 0) ?? "";
	};
	paint = makePaint(0);
	tui.requestedFrames = 0;
	return {
		tui,
		faux,
		async cancel() {
			faux.setResponses([fauxAssistantMessage([fauxToolCall("cancel_reminders", { reminders: ["reminder-1"] })]), fauxAssistantMessage("Cancelled.")]);
			await session.prompt("Cancel the build reminder.");
		},
		/** Reads the last painted row without causing a redraw. */
		painted: () => painted,
		header: () => (painted = paint()),
		headerAt: (index: number) => makePaint(index)(),
		/** Lets `minutes` pass on the clock and on every timer, as an idle Pi would. */
		wait: (minutes: number) => jest.advanceTimersByTime(minutes * MINUTE),
		async close() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			jest.useRealTimers();
			setSystemTime();
			if (previousTimeZone === undefined) delete process.env.TZ;
			else process.env.TZ = previousTimeZone;
			fs.rmSync(directory, { recursive: true, force: true });
			assert.deepEqual(errors, []);
		},
	};
}

test("in fullscreen, a completed reminder row shows its due time and a countdown that slows down with age and then stops", async () => {
	const row = await armedReminderRow("fullscreen");
	try {
		assert.match(row.header(), /Schedule Reminder for 11:15am .*in 45/, "An owned pending reminder has its due time and live countdown.");

		row.wait(20);
		assert.ok(row.tui.requestedFrames >= 19, `An idle fullscreen Pi gets a frame each minute; got ${row.tui.requestedFrames} in 20 minutes.`);
		assert.equal(row.painted(), "● Schedule Reminder for 11:15am · in 25m · ~4 tokens");

		row.faux.setResponses([fauxAssistantMessage("Checked.")]);
		row.wait(25);
		assert.equal(row.painted(), "✓ Schedule Reminder for 11:15am · due now · ~4 tokens");
		row.wait(15);
		assert.equal(row.painted(), "✓ Schedule Reminder for 11:15am · 15m ago · ~4 tokens");

		row.wait(45);
		assert.equal(row.painted(), "✓ Schedule Reminder for 11:15am · 1h 00m ago · ~4 tokens");
		row.wait(178);
		assert.match(row.painted(), /3h 58m ago/);
		row.wait(1);
		assert.match(row.painted(), /3h 59m ago/);
		row.wait(1);
		assert.match(row.painted(), /4h ago/);
		const framesAfterFourHours = row.tui.requestedFrames;
		row.wait(59);
		assert.equal(row.tui.requestedFrames, framesAfterFourHours, "Whole-hour labels do not request minute frames.");
		row.wait(1);
		row.wait(0.01);
		assert.match(row.painted(), /5h ago/);
		row.wait(2 * 24 * 60 - 5 * 60 + 1);
		assert.match(row.painted(), /2d ago/);
		const framesAfterTwoDays = row.tui.requestedFrames;
		row.wait(23 * 60);
		assert.equal(row.tui.requestedFrames, framesAfterTwoDays, "Whole-day labels do not request hourly frames.");
		row.wait((28 - 2) * 24 * 60 - 23 * 60);
		assert.match(row.painted(), /4w ago/);
		row.wait(2 * 24 * 60 + 1);
		assert.equal(row.painted(), "✓ Schedule Reminder for Nov 7, 11:15am · ~4 tokens", "At 30 days the row turns absolute without input.");
		const framesAfterLastLiveRow = row.tui.requestedFrames;
		row.wait(30);
		assert.equal(row.tui.requestedFrames, framesAfterLastLiveRow, "With no live row left, the clock requests no frames.");
	} finally {
		await row.close();
	}
});

test("in regular mode, a completed reminder row shows only its dated due time and the clock never redraws it", async () => {
	const row = await armedReminderRow("regular");
	try {
		assert.equal(row.header(), "● Schedule Reminder for Nov 7, 11:15am · ~4 tokens");
		row.wait(20);
		assert.equal(row.tui.requestedFrames, 0, "Regular mode would clear scrollback and replay history on each tick.");
		assert.equal(row.header(), "● Schedule Reminder for Nov 7, 11:15am · ~4 tokens");
	} finally {
		await row.close();
	}
});

test("cancel_reminders repaints the existing row as fixed, without a timer frame afterwards", async () => {
	const row = await armedReminderRow("fullscreen");
	try {
		assert.match(row.header(), /in 45/);
		await row.cancel();
		assert.equal(row.painted(), "─ Schedule Reminder for Nov 7, 11:15am · cancelled · ~4 tokens", "Cancelling repaints the already completed row without waiting for a tick.");
		const frames = row.tui.requestedFrames;
		row.wait(60);
		assert.equal(row.tui.requestedFrames, frames);
	} finally {
		await row.close();
	}
});

test("same-session resume restores the row's reminder and can cancel it", async () => {
	const row = await armedReminderRow("fullscreen", "same-session");
	try {
		assert.match(row.header(), /in 45m/);
		await row.cancel();
		assert.match(row.painted(), /^─ Schedule Reminder for Nov 7, 11:15am · cancelled · ~4 tokens$/);
	} finally {
		await row.close();
	}
});

for (const reason of ["fork", "missing"] as const) {
	test(`${reason}: a saved result without an owned record shows unavailable and never ticks`, async () => {
		const row = await armedReminderRow("fullscreen", reason);
		try {
			assert.equal(row.header(), "○ Schedule Reminder for Nov 7, 11:15am · unavailable · ~4 tokens");
			row.wait(60);
			assert.equal(row.tui.requestedFrames, 0);
		} finally {
			await row.close();
		}
	});
}

test("only the newest 256 completed reminder rows keep a live countdown after resume", async () => {
	const row = await armedReminderRow("fullscreen", "many");
	try {
		assert.match(row.headerAt(0), /for Nov 7, 11:15am · ~4 tokens$/, "The 257th-newest row keeps its saved absolute time, not a countdown.");
		assert.match(row.headerAt(1), /for 11:15am · in 45m/, "The 256th-newest row still has a countdown.");
	} finally {
		await row.close();
	}
});

test("a row that is not live reads the same just before and just after midnight", async () => {
	const row = await armedReminderRow("regular");
	try {
		row.faux.setResponses([fauxAssistantMessage("Checked.")]);
		setSystemTime(new Date("2026-11-07T21:59:30Z"));
		const beforeMidnight = row.header();
		setSystemTime(new Date("2026-11-07T22:00:30Z"));
		const afterMidnight = row.header();
		assert.equal(afterMidnight, beforeMidnight, "At 00:00:30 Asia/Jerusalem, the next day, the row must read as at 23:59:30: in regular mode a changed row above the viewport replays history.");
		assert.equal(beforeMidnight, "● Schedule Reminder for Nov 7, 11:15am · ~4 tokens");
	} finally {
		await row.close();
	}
});
