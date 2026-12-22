import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

const teammates = [
	{ name: "builder", systemPrompt: "Build it.", model: "faux/faux-reload", thinking: "high", contextPercent: 12 },
	{ name: "reviewer", systemPrompt: "Review it.", model: "faux/faux-reload", thinking: "off", contextPercent: 3 },
];

/** Pi's own component for a saved call, built as interactive Pi builds it when it redraws the chat: it keeps the renderers it was built with. */
function savedRow(session: Awaited<ReturnType<typeof createAgentSession>>["session"], cwd: string): ToolExecutionComponent {
	const call = session.messages.flatMap((message) => message.role === "assistant" ? message.content : []).find((part) => part.type === "toolCall")!;
	const result = session.messages.find((message) => message.role === "toolResult")!;
	const renderers = session.extensionRunner.resolveToolRenderers(call.name, () => session.getToolDefinition(call.name));
	const row = new ToolExecutionComponent(call.name, call.id, call.arguments, undefined, renderers, { requestRender() {} } as TUI, cwd);
	row.updateResult({ content: result.content, details: result.details, isError: result.isError });
	return row;
}

test("/reload keeps the look of an earlier Team Spawn row, collapsed and expanded", async () => {
	initTheme("dark");
	const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-reload-rows-")));
	const saved = SessionManager.create(directory, path.join(directory, "sessions"));
	const call = fauxToolCall("team_spawn", { teamName: "demo", commonPrompt: "Work together.", teammates: teammates.map(({ name, systemPrompt }) => ({ name, systemPrompt })) }, { id: "spawn-call" });
	saved.appendMessage({ role: "user", content: [{ type: "text", text: "Spawn a team." }], timestamp: Date.now() });
	saved.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	const details = { teamName: "demo", teamId: "demo-id", teammates };
	saved.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: JSON.stringify(details) }], details, isError: false, timestamp: Date.now() });

	const faux = fauxProvider({ models: [{ id: "faux-reload" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "local-test");
	const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, additionalExtensionPaths: [path.resolve(import.meta.dir, "..", "index.ts")], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await resourceLoader.reload();
	const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, resourceLoader, sessionManager: saved, settingsManager: SettingsManager.inMemory() });
	try {
		const errors: unknown[] = [];
		await session.bindExtensions({ onError: (error) => errors.push(error) });
		const draw = (row: ToolExecutionComponent): string[][] => [false, true].map((expanded) => {
			row.setExpanded(expanded);
			return row.render(100);
		});
		const before = draw(savedRow(session, directory));
		assert.match(before[0]!.map(stripVTControlCharacters).join("\n"), /● Team Spawn demo · 2 teammates\s*\n  ├─ builder .*\n  └─ reviewer /, "The row's designed look");

		// Interactive Pi redraws the chat here: the extensions are loaded again, and their session_start has not run yet.
		let redrawn: ToolExecutionComponent | undefined;
		await session.reload({ beforeSessionStart: () => { redrawn = savedRow(session, directory); } });
		assert.deepEqual(draw(redrawn!), before, "The row Pi builds during /reload must look as it did before, colors included.");
		assert.deepEqual(errors, []);
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		fs.rmSync(directory, { recursive: true, force: true });
	}
}, 30_000);
