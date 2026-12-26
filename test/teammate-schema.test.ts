import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import teamExtension from "../index.ts";

type ToolResultMessage = Extract<AgentSession["messages"][number], { role: "toolResult" }>;

async function withFauxSession(run: (session: AgentSession, call: (name: string, arguments_: ToolCall["arguments"]) => Promise<ToolResultMessage>, enteredTools: string[]) => Promise<void>, ...extraExtensions: Array<(pi: ExtensionAPI) => void>): Promise<void> {
	const directory = mkdtempSync(join(tmpdir(), "pi-team-schema-"));
	const faux = fauxProvider();
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const enteredTools: string[] = [];
	const resourceLoader = new DefaultResourceLoader({
		cwd: directory, agentDir: directory, settingsManager,
		noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [teamExtension, createCodemodeExtension(), (pi: ExtensionAPI) => {
			pi.on("tool_call", (event) => { enteredTools.push(event.toolName); });
		}, ...extraExtensions],
	});
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null, modelsStorePath: join(directory, "models-store.json"), refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const { session } = await createAgentSession({
		cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, settingsManager, resourceLoader,
		sessionManager: SessionManager.inMemory(directory),
	});
	await session.bindExtensions({});
	session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
	const call = async (name: string, arguments_: ToolCall["arguments"]): Promise<ToolResultMessage> => {
		const id = crypto.randomUUID();
		faux.setResponses([fauxAssistantMessage(fauxToolCall(name, arguments_, { id }), { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
		await session.prompt("Run the scripted tool call.");
		const result = session.messages.find((message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === id);
		assert.ok(result, `Pi must return the scripted ${name} tool result. Messages: ${JSON.stringify(session.messages)}`);
		return result;
	};
	try {
		await run(session, call, enteredTools);
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
		session.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
}

for (const name of ["team_spawn", "team_add_teammates"]) test(`${name} exposes teammate fields and conditional requirements through codemode discovery`, async () => {
	await withFauxSession(async (_session, call) => {
		const result = await call("codemode", { code: `text(await describeTool(${JSON.stringify(name)}));` });
		const text = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
		assert.equal(result.isError, false, text);
		for (const field of ["name: string", "systemPrompt: string", "model?: string", "session?: string", "forkContext?: boolean", "thinking?:", "extensionPaths?: Array<string>", "piCliArgs?: Array<string>", "canManageOwnTeams?: boolean", "showOnHerdrPane?: boolean"]) {
			assert.ok(text.includes(field), `Agents must discover ${field} without reading implementation source. Actual discovery: ${text}`);
		}
		assert.match(text, /Required without session/, "Discovery must explain the required model for a new teammate.");
		assert.match(text, /When a dedicated tool input param exists for your need, use it over a CLI argument\./);
		assert.match(text, /forkContext[\s\S]*Defaults to false|Defaults to false[\s\S]*forkContext/, "Discovery must retain the fresh-context default.");
		assert.match(text, /Defaults to xhigh without session; with session, omission restores Pi's settings/, "Discovery must preserve the distinct new and attachment defaults.");
	});
});

for (const name of ["team_spawn", "team_add_teammates"]) test(`${name} exposes shallow and deep choices only when Shallow Fork answers`, async () => {
	const description = "Start as a fork of your context window rather than fresh. Defaults to false. true forks shallow (recommended): your whole current context window, without previous ones, so the teammate can't /tree into those. What extensions saved, such as Code Mode's stored values, stays behind too. { deep: true } also brings every previous window, from before compactions and context edits, which you don't see now either. You probably want the teammate to fork you in your current form, not a previous one.";
	for (const enabled of [true, false]) await withFauxSession(async (session, call) => {
		const tool = session.getAllTools().find((tool) => tool.name === name)!;
		const validate = (forkContext: unknown): unknown => validateToolArguments(tool, fauxToolCall(name, {
			...(name === "team_spawn" ? { teamName: "valid", commonPrompt: "Wait." } : {}),
			teammates: [{ name: "reviewer", systemPrompt: "Wait.", model: "faux/faux-1", forkContext }],
		}));
		const discovery = await call("codemode", { code: `text(await describeTool(${JSON.stringify(name)}));` });
		const text = discovery.content.map((block) => block.type === "text" ? block.text : "").join("\n");
		assert.ok(text.includes(enabled ? description : "Start as a fork of your context window rather than fresh. Defaults to false."), text);
		for (const choice of [{ deep: false }, { deep: true }]) {
			if (enabled) assert.doesNotThrow(() => validate(choice), JSON.stringify(choice));
			else assert.throws(() => validate(choice), /Validation failed/, JSON.stringify(choice));
		}
		for (const invalid of [{}, { deep: "deep" }, { deep: true, other: true }]) assert.throws(() => validate(invalid), /Validation failed/, JSON.stringify(invalid));
	}, (pi) => {
		if (enabled) pi.events.on("shallow-fork", (request) => Object.assign(request as object, { create: () => assert.fail("Schema discovery must not fork any session.") }));
	});
});

for (const name of ["team_spawn", "team_add_teammates"]) test(`${name} diagnoses a missing new/fork model before executing any teammate request`, async () => {
	await withFauxSession(async (_session, call, enteredTools) => {
		for (const extra of [{ forkContext: true }, {}, { inheritMainContext: true }]) {
			const result = await call(name, { ...(name === "team_spawn" ? { teamName: "invalid", commonPrompt: "Wait." } : {}), teammates: [{ name: "reviewer", systemPrompt: "Wait.", ...extra }] });
			const text = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
			assert.equal(result.isError, true, text);
			const diagnosis = text.split("Received arguments:")[0];
			assert.match(diagnosis, /teammates\.0\.model:/, `A new teammate requires model, not a session attachment. Got: ${diagnosis}`);
			assert.doesNotMatch(diagnosis, /teammates\.0\.session:/, "Do not suggest attaching a session when creating a new teammate.");
			if ("inheritMainContext" in extra) assert.match(diagnosis, /inheritMainContext/, "The unapproved alias must remain rejected.");
		}
		assert.deepEqual(enteredTools, [], "Invalid arguments must never enter tool execution or start teammates.");
		const status = await call("team_status", {});
		assert.equal(status.isError, false);
		assert.deepEqual(status.details, { teams: [] }, "Invalid requests must leave no team state.");
	});
});

for (const name of ["team_spawn", "team_add_teammates"]) test(`${name} preserves accepted new, fork and session inputs through native argument validation`, async () => {
	await withFauxSession(async (session) => {
		const tool = session.getAllTools().find((tool) => tool.name === name)!;
		const validate = (teammate: Record<string, unknown>): unknown => validateToolArguments(tool, fauxToolCall(name, {
			...(name === "team_spawn" ? { teamName: "valid", commonPrompt: "Wait." } : {}), teammates: [teammate],
		}));
		const required = { name: "reviewer", systemPrompt: "Wait." };
		for (const settings of [
			{ model: "faux/faux-1" },
			{ model: "faux/faux-1", forkContext: true },
			{ session: "saved-session" },
			{ piCliArgs: ["--model", "faux/faux-1"] },
			{ piCliArgs: ["--session-id", "saved-session"] },
			{ model: "faux/faux-1", piCliArgs: ["-e", "/extension.ts", "-e", "/extension.ts"] },
			{ session: "/sessions/saved.jsonl", model: "faux/faux-1", thinking: "high", forkContext: false },
			{ model: "faux/faux-1", thinking: "max", forkContext: false, canManageOwnTeams: true, showOnHerdrPane: true, extensionPaths: ["/trusted/extension.ts"] },
		]) {
			const teammate = { ...required, ...settings };
			const validated = validate(teammate) as { teammates: unknown[] };
			assert.deepEqual(validated.teammates, [teammate], "Validation must preserve explicit settings and leave defaults to execution.");
		}
		const normalized = validate({ ...required, model: "faux/faux-1", session: null, thinking: null, forkContext: null }) as { teammates: unknown[] };
		assert.deepEqual(normalized.teammates, [{ ...required, model: "faux/faux-1" }], "Pi's optional-null normalization must still permit new teammates.");
		for (const invalid of [
			{ systemPrompt: "Wait.", model: "faux/faux-1" },
			{ name: "reviewer", model: "faux/faux-1" },
			{ ...required, model: "faux/faux-1", unknown: true },
			{ ...required, session: "saved-session", unknown: true },
			{ ...required, session: "" },
			{ ...required, model: "faux/faux-1", thinking: "off" },
			{ ...required, model: "faux/faux-1", extensionPaths: ["/duplicate", "/duplicate"] },
		]) assert.throws(() => validate(invalid), /Validation failed/, `Invalid teammate must stay rejected: ${JSON.stringify(invalid)}`);
	});
});
