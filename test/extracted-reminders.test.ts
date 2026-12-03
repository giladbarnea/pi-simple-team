import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { jest, setSystemTime, test } from "bun:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, ToolExecutionComponent, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

const teamEntry = fileURLToPath(new URL("../index.ts", import.meta.url));
const bundledWake = dirname(fileURLToPath(import.meta.resolve("@giladbarnea/pi-wake")));
const approvedDescription = "Schedule a one-shot wake for this session. If work needs a later check, arm it before ending your turn. For periodic checks, arm the next after each check.";

test.each(["standalone first", "Team first"])("both packages preserve live reminder displays with %s", async (order) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-team-wake-order-"));
	const previousTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const standalone = join(directory, "standalone");
	cpSync(bundledWake, standalone, { recursive: true });
	const standaloneEntry = join(standalone, "index.ts");
	const entries = order === "Team first" ? [teamEntry, standaloneEntry] : [standaloneEntry, teamEntry];
	const errors: unknown[] = [];
	const widgets = new Map<string, Component & { dispose?(): void }>();
	const tui = { mode: "fullscreen", requestRender() {} } as unknown as TUI;
	const editorTheme = {
		fg: (token: string, value: string) => token === "accent" ? `\x1b[35m${value}\x1b[39m` : value,
	} as Theme;
	const ui = {
		setWidget(key: string, factory?: (tui: TUI, widgetTheme: Theme) => Component) {
			widgets.get(key)?.dispose?.();
			widgets.delete(key);
			if (factory) widgets.set(key, factory(tui, editorTheme));
		},
		notify() {}, setStatus() {},
	} as unknown as ExtensionUIContext;
	const widgetLines = () => [...widgets.values()].flatMap((widget) => widget.render(120));
	const manager = SessionManager.inMemory(directory);
	manager.appendCustomEntry("pi-simple-team-reminder", {
		sessionId: manager.getSessionId(), id: "reminder-1", slug: "amber-badger", message: "Saved before the upgrade.",
		armedAt: "2026-11-07T08:00:00.000Z", wakeAt: "2026-11-07T09:00:00.000Z", state: "pending",
	});
	const faux = fauxProvider({ models: [{ id: "dual-wake" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "local-test");
	const loader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, additionalExtensionPaths: entries, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await loader.reload();
	const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, resourceLoader: loader, sessionManager: manager, settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }) });
	process.env.TZ = "Asia/Jerusalem";
	initTheme("dark");
	jest.useFakeTimers();
	setSystemTime(new Date("2026-11-07T08:30:00Z"));
	try {
		await session.bindExtensions({ uiContext: ui, mode: "tui", onError: (error) => errors.push(error) });
		const definition = session.getToolDefinition("schedule_wake");
		assert.equal(definition?.description, approvedDescription);
		const registeringCopies = loader.getExtensions().extensions.filter(ext => ext.tools.has("schedule_wake"));
		assert.deepEqual(registeringCopies.map(ext => ext.path), [entries[0]], "Only the first copy registers before Pi deduplicates tools");
		assert.match(stripVTControlCharacters(widgetLines().join("\n")), /◷.*amber-badger in 30m · 11:00am/, "Team sees restored reminders even if its copy starts after the owner");
		faux.setResponses([fauxAssistantMessage([fauxToolCall("cancel_wakes", { reminders: ["reminder-1"] })]), fauxAssistantMessage("Cancelled the saved reminder.")]);
		await session.prompt("Cancel the saved reminder.");
		assert.deepEqual(widgetLines(), []);

		faux.setResponses([fauxAssistantMessage([fauxToolCall("schedule_wake", { delayMinutes: 45, message: "Check the build." })]), fauxAssistantMessage("Armed.")]);
		await session.prompt("Arm a reminder.");
		const call = session.messages.flatMap(message => message.role === "assistant" ? message.content : []).find(part => part.type === "toolCall" && part.name === "schedule_wake");
		assert.ok(call?.type === "toolCall");
		const result = session.messages.find(message => message.role === "toolResult" && message.toolCallId === call.id);
		assert.ok(result?.role === "toolResult" && !result.isError);
		assert.ok(definition?.renderResult);
		const renderResult = definition.renderResult;
		let toolTheme: Theme | undefined;
		const tool = new ToolExecutionComponent("schedule_wake", call.id, call.arguments, undefined, {
			...definition,
			renderResult(result, options, theme, context) {
				toolTheme = theme;
				return renderResult(result, options, theme, context);
			},
		}, tui, directory);
		tool.markExecutionStarted();
		tool.updateResult({ content: result.content, details: result.details, isError: false });
		const row = () => tool.render(120).find(line => stripVTControlCharacters(line).includes("Schedule Wake"))!;
		assert.match(stripVTControlCharacters(row()), /for 11:15am · in 45m · ~4 tokens/);
		assert.ok(row().includes(toolTheme!.fg("accent", "for 11:15am")), "The pending tool row uses accent time");
		assert.match(stripVTControlCharacters(widgetLines().join("\n")), /◷.*in 45m · 11:15am/, "Team sees the winning copy’s pending reminder");
		assert.ok(widgetLines().join("\n").includes(editorTheme.fg("accent", "11:15am")), "The editor row shares the pending color");

		jest.advanceTimersByTime(60_000);
		assert.match(stripVTControlCharacters(row()), /in 44m/);
		assert.match(stripVTControlCharacters(widgetLines().join("\n")), /in 44m/);
		faux.setResponses([fauxAssistantMessage([fauxToolCall("cancel_wakes", { reminders: ["reminder-2"] })]), fauxAssistantMessage("Cancelled.")]);
		await session.prompt("Cancel the reminder.");
		assert.match(stripVTControlCharacters(row()), /^─ Schedule Wake for Nov 7, 11:15am · cancelled · ~4 tokens$/, "The cancelled row keeps the 2.0.44 marker and label");
		assert.ok(row().includes(toolTheme!.fg("muted", "for Nov 7, 11:15am")), "The cancelled row uses muted dated time");
		assert.deepEqual(widgetLines(), [], "Cancellation removes the live editor row");
		assert.deepEqual(errors, []);
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		jest.useRealTimers();
		setSystemTime();
		process.env.TZ = previousTimeZone;
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each(["unsteered", "steered"] as const)("Simple Team's bundled Pi Wake explains retired names in a %s turn and neither schedules nor cancels", async (turn) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-team-wake-retired-"));
	const manager = SessionManager.inMemory(directory);
	manager.appendCustomEntry("pi-simple-team-reminder", {
		sessionId: manager.getSessionId(), id: "reminder-1", slug: "amber-badger", message: "Saved before the upgrade.",
		armedAt: new Date(Date.now() - 60_000).toISOString(), wakeAt: new Date(Date.now() + 3_600_000).toISOString(), state: "pending",
	});
	const faux = fauxProvider({ models: [{ id: "retired-wake" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "local-test");
	const loader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, additionalExtensionPaths: [teamEntry], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await loader.reload();
	const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, resourceLoader: loader, sessionManager: manager, settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }) });
	const errors: unknown[] = [];
	const oldNames = ["schedule_reminder", "list_reminders", "cancel_reminders"];
	const explanations = [
		"schedule_reminder was renamed to schedule_wake. Retry with schedule_wake and the same arguments. No wake was scheduled.",
		"list_reminders was renamed to list_wakes. Retry with list_wakes and the same arguments.",
		"cancel_reminders was renamed to cancel_wakes. Retry with cancel_wakes and the same arguments. Nothing was cancelled.",
	];
	const records = () => manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "pi-simple-team-reminder");
	try {
		await session.bindExtensions({ onError: (error) => errors.push(error) });
		const registered = loader.getExtensions().extensions.flatMap(extension => [...extension.tools.keys()]);
		assert.ok(["schedule_wake", "list_wakes", "cancel_wakes"].every(name => registered.includes(name)));
		assert.ok(!oldNames.some(name => registered.includes(name)), "Retired names are not registered");
		const observed: string[] = [];
		faux.setResponses([async () => {
			if (turn === "steered") await session.steer("Continue checking the wake.");
			return fauxAssistantMessage(oldNames.map((name, index) => fauxToolCall(name, [{ delayMinutes: 30, message: "Old tool." }, {}, { all: true }][index]!)));
		}, context => {
			if (turn === "steered") assert.match(JSON.stringify(context.messages.at(-1)), /Continue checking the wake\./, "Steering follows the tool results in the next request");
			for (const message of context.messages) {
				if (message.role === "toolResult" && oldNames.includes(message.toolName)) observed.push(message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"));
			}
			return fauxAssistantMessage("I will use the new tools.");
		}]);
		await session.prompt("Try the three retired names.");
		assert.deepEqual(observed, explanations);
		assert.deepEqual(records().map(entry => (entry as { data: { state: string } }).data.state), ["pending"], "No wake scheduled and the saved wake not cancelled");
		const saved = manager.getEntries().flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" && oldNames.includes(entry.message.toolName) ? [entry.message.content] : []);
		assert.deepEqual(saved, oldNames.map(name => [{ type: "text", text: `Tool ${name} not found` }]), "The saved transcript keeps Pi's own result");
		assert.deepEqual(errors, []);
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});
