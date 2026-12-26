import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "bun:test";
import { fauxAssistantMessage, validateToolArguments } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import teamExtension from "../index.ts";
import { claimTeamLease, releaseTeamLease, writeTeamManifest } from "../team-registry.ts";
import { loadAsBunStandalonePi, useEnvironment } from "./pi-launch.ts";

type JsonRecord = Record<string, unknown>;
type ToolResult = { content: Array<{ type: string; text: string }>; details: JsonRecord };
type RegisteredTool = { name: string; parameters: object; execute: (id: string, params: JsonRecord, signal: AbortSignal, update: undefined, context: ExtensionContext) => Promise<ToolResult> };
type Member = { name: string; teammateId: string; sessionFile: string; model: string; thinking: string; live: boolean; active: boolean; contextRestored?: boolean };
type ModelRequest = { model: string; reasoning_effort?: string; messages: unknown[] };
type ShallowForkResponder = { create: (context: ExtensionContext, projectDirectory?: string) => string };

async function withMain(run: (main: Awaited<ReturnType<typeof startMain>>, directory: string) => Promise<void>, herdr = false, shallowFork?: ShallowForkResponder): Promise<void> {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-attachment-"));
	const main = await startMain(directory, herdr, shallowFork);
	try {
		await run(main, directory);
	} finally {
		await main.close();
		fs.rmSync(directory, { recursive: true, force: true });
	}
}

async function startMain(directory: string, herdr: boolean, shallowFork?: ShallowForkResponder) {
	const agentDirectory = path.join(directory, "agent");
	const projectDirectory = path.join(directory, "workspace", "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory, { recursive: true });
	const requests: ModelRequest[] = [];
	const notices: string[] = [];
	const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request: Request): Promise<Response> => {
		requests.push(await request.json() as ModelRequest);
		const chunk = (delta: JsonRecord, finish_reason: string | null) => `data: ${JSON.stringify({ id: "attachment", object: "chat.completion.chunk", created: 1, model: "a", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
		return new Response(chunk({ role: "assistant", content: "Attached." }, null) + chunk({}, "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
	} });
	fs.writeFileSync(path.join(agentDirectory, "models.json"), JSON.stringify({ providers: { local: {
		baseUrl: `http://127.0.0.1:${provider.port}/v1`, api: "openai-completions", apiKey: "local-fixture",
		models: ["a", "b"].map((id) => ({ id, name: id, reasoning: true, thinkingLevelMap: { xhigh: "xhigh" }, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000 })),
	} } }));
	fs.writeFileSync(path.join(agentDirectory, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: "a", defaultThinkingLevel: "medium", compaction: { enabled: false }, retry: { enabled: false } }));
	const executable = Bun.which("pi");
	assert.ok(executable, "Run attachment tests with a pinned Pi on PATH.");
	const launcher = path.join(directory, "pi-launcher");
	const launches = path.join(directory, "pi-launches");
	fs.writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' "$$" >> '${launches.replaceAll("'", "'\\''")}'\nif [ -n "$PI_TEST_PANE_PID_FILE" ]; then printf '%s' "$$" > "$PI_TEST_PANE_PID_FILE"; fi\nexec '${executable.replaceAll("'", "'\\''")}' --no-skills --no-context-files "$@"\n`, { mode: 0o755 });
	const commands = path.join(directory, "bin");
	const paneState = path.join(directory, "panes");
	for (const created of [commands, paneState]) fs.mkdirSync(created);
	fs.copyFileSync(path.join(import.meta.dir, "pty-herdr.cjs"), path.join(commands, "herdr"));
	fs.chmodSync(path.join(commands, "herdr"), 0o755);
	const restore = useEnvironment({
		PI_CODING_AGENT_DIR: agentDirectory, PI_OFFLINE: "1",
		...(herdr ? { PATH: `${commands}${path.delimiter}${process.env.PATH}`, HERDR_TAB_ID: "test-tab", HERDR_PANE_ID: "main-pane", PI_TEST_PANE_STATE: paneState } : {}),
	});
	const tools = new Map<string, RegisteredTool>();
	const handlers = new Map<string, Array<(event: JsonRecord, context: ExtensionContext) => Promise<void>>>();
	const context = {
		cwd: projectDirectory, scopedModels: [], modelRegistry: { getAvailable: () => [{ provider: "local", id: "a" }, { provider: "local", id: "b" }] },
		sessionManager: { getCwd: () => projectDirectory, getSessionId: () => "attachment-main", getSessionFile: () => path.join(directory, "main.jsonl"), getEntries: () => [] },
	} as unknown as ExtensionContext;
	const api = {
		on: (event: string, handler: (event: JsonRecord, context: ExtensionContext) => Promise<void>) => handlers.set(event, [...handlers.get(event) ?? [], handler]),
		registerCommand: () => undefined, registerMessageRenderer: () => undefined,
		getCommands: () => [],
		registerToolRenderer: () => undefined,
		events: { on: () => () => undefined, emit: (name: string, request: object) => {
			if (name === "shallow-fork" && shallowFork) Object.assign(request, shallowFork);
		} },
		registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		sendMessage: (message: { content: string }) => notices.push(message.content),
	} as unknown as ExtensionAPI;
	loadAsBunStandalonePi(launcher, () => teamExtension(api));
	const emit = async (event: string, payload: JsonRecord): Promise<void> => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, context);
	};
	await emit("session_start", { reason: "startup" });
	const execute = async (name: string, params: JsonRecord, signal = new AbortController().signal): Promise<ToolResult> => {
		const tool = tools.get(name)!;
		validateToolArguments(tool as Parameters<typeof validateToolArguments>[0], { type: "toolCall", id: name, name, arguments: params });
		return tool.execute(name, params, signal, undefined, context);
	};
	return {
		projectDirectory, agentDirectory, requests, notices, tools, execute, emit,
		launchCount: () => fs.existsSync(launches) ? fs.readFileSync(launches, "utf8").trimEnd().split("\n").length : 0,
		spawn: (teammates: JsonRecord[], teamName = "imported", startIdle = true) => execute("team_spawn", { teamName, commonPrompt: "New team assignment.", startIdle, teammates }),
		waitFor: async (condition: () => boolean | Promise<boolean>): Promise<void> => {
			for (let attempt = 0; attempt < 1000; attempt++) {
				if (await condition()) return;
				await Bun.sleep(10);
			}
			assert.fail(`Attachment did not settle. Notices: ${JSON.stringify(notices)}`);
		},
		close: async (): Promise<void> => { await emit("session_shutdown", { reason: "new" }); provider.stop(true); restore(); },
	};
}

function ordinarySession(projectDirectory: string, id: string): SessionManager {
	const session = SessionManager.create(projectDirectory, undefined, { id });
	session.appendModelChange("local", "a");
	session.appendThinkingLevelChange("low");
	session.appendMessage({ role: "user", content: "Remember the ordinary conversation's secret: violet telescope.", timestamp: Date.now() });
	session.appendMessage({ ...fauxAssistantMessage("I remember violet telescope."), provider: "local", model: "a" });
	return session;
}

const attachmentTest = test.skipIf(process.env.PI_SIMPLE_TEAM_TEST_REAL_PI !== "1");

for (const operation of ["spawn", "add"] as const) attachmentTest(`${operation} creates fresh and inherited-context teammates with a model and no session selector`, async () => {
	await withMain(async (main, directory) => {
		const parent = ordinarySession(main.projectDirectory, "schema-parent");
		fs.copyFileSync(parent.getSessionFile()!, path.join(directory, "main.jsonl"));
		const source = fs.readFileSync(parent.getSessionFile()!);
		if (operation === "add") await main.spawn([]);
		const teammates = [
			{ name: "fresh", systemPrompt: "FRESH_ASSIGNMENT", model: "local/a" },
			{ name: "fork", systemPrompt: "FORK_ASSIGNMENT", model: "local/b", thinking: "high", forkContext: true },
		];
		const result = operation === "spawn" ? await main.spawn(teammates) : await main.execute("team_add_teammates", { startIdle: true, teammates });
		assert.equal(main.requests.length, 0, "Idle creation must not start model work.");
		assert.equal(result.details.started, false);
		const listing = await main.execute("team_list", { team: "imported" });
		const members = (listing.details.teams as Array<{ teammates: Array<Member & JsonRecord> }>)[0].teammates;
		assert.deepEqual(members.map((member) => [member.name, member.model, member.forkContext, member.canManageOwnTeams, member.showOnHerdrPane]), [
			["fresh", "local/a", false, false, false], ["fork", "local/b", true, false, false],
		]);
		assert.equal(members[0].thinking, "xhigh", "Fresh creation keeps the existing default thinking level, not the parent's low or Pi's medium default.");
		assert.equal(members[1].thinking, "high", "An explicit fork thinking level must override inherited settings.");
		for (const name of ["fresh", "fork"]) {
			await main.execute("team_send_message", { targets: [name], message: `Continue ${name}.` });
			await main.waitFor(() => main.requests.length === (name === "fresh" ? 1 : 2));
		}
		assert.doesNotMatch(JSON.stringify(main.requests[0].messages), /violet telescope/, "Fresh creation must not inherit main's conversation.");
		assert.match(JSON.stringify(main.requests[1].messages), /violet telescope[\s\S]*FORK_ASSIGNMENT/, "A new fork must inherit context and receive its own assignment without session.");
		assert.deepEqual([main.requests[1].model, main.requests[1].reasoning_effort], ["b", "high"]);
		assert.deepEqual(fs.readFileSync(parent.getSessionFile()!), source, "Fork creation must not rewrite the source conversation.");
	});
}, 20000);

for (const operation of ["spawn", "add"] as const) attachmentTest(`${operation} opens the shallow fork supplied by main and keeps explicit settings`, async () => {
	let shallowFile: string;
	await withMain(async (main, directory) => {
		const parent = ordinarySession(main.projectDirectory, "fork-source");
		parent.appendCustomEntry("saved-extension-state", { value: "STATE_ONLY_IN_DEEP_FORK" });
		const source = fs.readFileSync(parent.getSessionFile()!);
		fs.copyFileSync(parent.getSessionFile()!, path.join(directory, "main.jsonl"));
		shallowFile = ordinarySession(main.projectDirectory, "already-shallow").getSessionFile()!;
		const launched = path.join(directory, "launch.json");
		const probe = path.join(directory, "argv.ts");
		fs.writeFileSync(probe, `import fs from 'node:fs'; export default () => fs.writeFileSync(${JSON.stringify(launched)}, JSON.stringify(process.argv.slice(2)));`);
		const create = (name: string, forkContext: boolean | { deep: boolean }) => {
			const teammates = [{ name, systemPrompt: "FORK_ASSIGNMENT", model: "local/b", thinking: "high", forkContext, extensionPaths: [probe] }];
			return operation === "spawn" ? main.spawn(teammates, name, false) : main.execute("team_add_teammates", { team: "imported", teammates });
		};
		if (operation === "add") await main.spawn([]);
		await create("shallow", operation === "spawn" ? true : { deep: false });
		await main.waitFor(() => main.requests.length === 1);
		const shallowArguments: string[] = JSON.parse(fs.readFileSync(launched, "utf8"));
		assert.deepEqual(shallowArguments.slice(shallowArguments.indexOf("--session"), shallowArguments.indexOf("--session") + 2), ["--session", shallowFile]);
		assert.ok(!shallowArguments.includes("--shallow-fork") && !shallowArguments.includes("--fork"), "The child only opens an existing session; it does not fork again.");
		const [shallow] = await listedMembers(main, operation === "spawn" ? "shallow" : "imported");
		assert.equal(shallow.sessionFile, shallowFile);
		assert.doesNotMatch(fs.readFileSync(shallowFile, "utf8"), /STATE_ONLY_IN_DEEP_FORK/);
		assert.deepEqual([main.requests[0].model, main.requests[0].reasoning_effort], ["b", "high"]);
		assert.match(JSON.stringify(main.requests[0].messages), /violet telescope[\s\S]*FORK_ASSIGNMENT/);

		await create("deep", { deep: true });
		await main.waitFor(() => main.requests.length === 2);
		const deep = (await listedMembers(main, operation === "spawn" ? "deep" : "imported")).find(({ name }) => name === "deep")!;
		assert.match(fs.readFileSync(deep.sessionFile, "utf8"), /STATE_ONLY_IN_DEEP_FORK/, "An explicit deep fork still uses Pi's full copy.");
		assert.deepEqual(fs.readFileSync(path.join(directory, "main.jsonl")), source, "Neither fork may rewrite main's file.");
	}, false, { create: () => shallowFile });
}, 20000);

attachmentTest("a shallow teammate added to another project's team runs in that project", async () => {
	let foreignProject: string;
	let forkFile: string;
	await withMain(async (main, directory) => {
		foreignProject = path.join(directory, "foreign");
		fs.mkdirSync(foreignProject);
		forkFile = ordinarySession(foreignProject, "destination-fork").getSessionFile()!;
		const now = new Date().toISOString();
		writeTeamManifest({
			version: 2, id: "foreign-main-foreign-team", name: "foreign-team", originMainSessionId: "foreign-main", projectDirectory: foreignProject,
			state: "dormant", teamPrompt: "Wait.", showOnHerdrPanes: false, createdAt: now, updatedAt: now, members: [],
		});
		await main.execute("team_resume", { team: "foreign-team", projectDirectory: foreignProject, startIdle: true });
		const workplace = path.join(directory, "workplace");
		const probe = path.join(directory, "workplace.ts");
		fs.writeFileSync(probe, `import fs from "node:fs"; export default pi => pi.on("session_start", (_event, context) => fs.writeFileSync(${JSON.stringify(workplace)}, context.cwd));`);
		await main.execute("team_add_teammates", { team: "foreign-team", startIdle: true, teammates: [{ name: "visitor", systemPrompt: "Wait.", model: "local/a", forkContext: true, extensionPaths: [probe] }] });
		await main.waitFor(() => fs.existsSync(workplace));
		assert.equal(fs.readFileSync(workplace, "utf8"), foreignProject);
	}, false, { create: (_context, destination) => {
		assert.equal(destination, foreignProject, "The fork writer must be given the team's project, not main's.");
		return forkFile;
	} });
}, 20000);

attachmentTest("completed reminders and inherited records permit non-idle attachment, whose first request has the new assignment", async () => {
	await withMain(async (main) => {
		const session = ordinarySession(main.projectDirectory, "ordinary-completed");
		const record = { sessionId: session.getSessionId(), id: "reminder-1", slug: "amber-beacon", message: "Old work.", armedAt: "1999-01-01T00:00:00Z", wakeAt: "2000-01-01T00:00:00Z", state: "pending" };
		session.appendCustomEntry("pi-simple-team-reminder", record);
		session.appendCustomEntry("pi-simple-team-reminder", { ...record, state: "cancelled" });
		session.appendCustomEntry("pi-simple-team-reminder", { ...record, id: "reminder-2", state: "delivered" });
		session.appendCustomEntry("pi-simple-team-reminder", { ...record, sessionId: "inherited-origin" });
		session.appendCustomEntry("pi-simple-team-teammate", { sessionId: "inherited-origin", teamId: "past-team", parentSessionId: "past-main" });
		const original = fs.readFileSync(session.getSessionFile()!);
		await main.spawn([{ name: "historian", systemPrompt: "Use the saved history.", session: session.getSessionFile(), canManageOwnTeams: true }], "imported", false);
		await main.waitFor(() => main.requests.length === 1);
		assert.match(JSON.stringify(main.requests[0].messages), /violet telescope[\s\S]*New team assignment\.[\s\S]*Use the saved history/);
		assert.deepEqual(fs.readFileSync(session.getSessionFile()!).subarray(0, original.length), original);
		assert.equal(main.requests.length, 1, "Completed and copied reminders must not wake independently.");
	});
}, 20000);

attachmentTest("a live main lease without a materialized team manifest blocks import and names its place", async () => {
	await withMain(async (main) => {
		const session = ordinarySession(main.projectDirectory, "ordinary-main");
		const lease = claimTeamLease("ordinary-main-owned-team", session.getSessionId());
		try {
			await assert.rejects(main.spawn([{ name: "x", systemPrompt: "Wait.", session: session.getSessionId() }]), /ordinary-main[\s\S]*live[\s\S]*ordinary-main-owned-team/);
		} finally {
			releaseTeamLease(lease);
		}
	});
}, 20000);

attachmentTest("failed startup releases a reservation only after its child exits, without stranding an unresolved member", async () => {
	await withMain(async (main, directory) => {
		const session = ordinarySession(main.projectDirectory, "ordinary-failed");
		const started = path.join(directory, "failed-pid");
		const extension = path.join(directory, "fail.ts");
		fs.writeFileSync(extension, `import fs from 'node:fs'; export default function () { fs.writeFileSync(${JSON.stringify(started)}, String(process.pid)); process.exit(1); }`);
		await assert.rejects(main.spawn([{ name: "failed", systemPrompt: "Wait.", session: session.getSessionId(), extensionPaths: [extension] }]), /failed exited/);
		assert.throws(() => process.kill(Number(fs.readFileSync(started, "utf8")), 0), /ESRCH/, "Rollback must wait for the child to exit.");
		const result = await main.spawn([{ name: "retry", systemPrompt: "Wait.", session: session.getSessionId() }]);
		assert.equal((result.details.teammates as Member[])[0].teammateId, "ordinary-failed", "A known-stopped failed startup must not strand the reservation.");
	});
}, 20000);

for (const operation of ["spawn", "add"] as const) attachmentTest(`a registered import survives a later ${operation} startup failure and resumes with its new briefing`, async () => {
	await withMain(async (main, directory) => {
		if (operation === "add") await main.spawn([{ name: "existing", systemPrompt: "Wait.", model: "local/a" }]);
		const session = ordinarySession(main.projectDirectory, `survivor-${operation}`);
		const original = fs.readFileSync(session.getSessionFile()!);
		const extension = path.join(directory, "fail-second.ts");
		fs.writeFileSync(extension, "export default function () { process.exit(1); }");
		const teammates = [
			{ name: "survivor", systemPrompt: "Use the preserved history.", session: session.getSessionId() },
			{ name: "failed", systemPrompt: "Wait.", model: "local/a", extensionPaths: [extension] },
			{ name: "unstarted", systemPrompt: "Wait.", session: `unstarted-${operation}` },
		];
		const attempt = operation === "spawn" ? main.spawn(teammates, "imported", false) : main.execute("team_add_teammates", { team: "imported", teammates });
		await assert.rejects(attempt, /failed exited/);
		assert.deepEqual(fs.readFileSync(session.getSessionFile()!).subarray(0, original.length), original);
		assert.match(fs.readFileSync(session.getSessionFile()!, "utf8"), /pi-simple-team-teammate/, "The registered child has already acquired its immutable team provenance.");
		const listing = await main.execute("team_list", { includeDormantTeams: true });
		const team = (listing.details.teams as Array<{ teamId: string; state: string; teammates: Member[] }>).find((candidate) => candidate.teammates.some((member) => member.teammateId === session.getSessionId()));
		assert.ok(team, `The registered import must remain resumable after ${operation} fails: ${JSON.stringify(listing.details)}`);
		assert.deepEqual(team.teammates.map(({ name, live }) => ({ name, live })), operation === "spawn" ? [{ name: "survivor", live: false }] : [{ name: "existing", live: true }, { name: "survivor", live: false }]);
		assert.equal(team.state, operation === "spawn" ? "dormant" : "active");
		assert.equal(main.requests.length, 0, "The incomplete batch must not start any model work.");
		const recovered = await main.execute("team_resume", { team: team.teamId, teammates: [session.getSessionId()], startIdle: true });
		const survivor = (recovered.details.teammates as Member[]).find((member) => member.name === "survivor")!;
		assert.deepEqual([survivor.teammateId, survivor.sessionFile, survivor.contextRestored], [session.getSessionId(), session.getSessionFile(), true]);
		assert.equal(main.requests.length, 0, "Recovery must stage instructions without waking the old work.");
		await main.execute("team_send_message", { targets: [session.getSessionId()], message: "Continue after recovery." });
		await main.waitFor(() => main.requests.length === 1);
		const first = JSON.stringify(main.requests[0].messages);
		assert.match(first, /violet telescope[\s\S]*New team assignment\.[\s\S]*Use the preserved history\.[\s\S]*Continue after recovery/);
		assert.equal(first.match(/<team-system-message>/g)?.length, 1, "Recovery must initialize the full team briefing before its first request.");
		await main.waitFor(async () => {
			const result = await main.execute("team_list", { team: team.teamId });
			return !(result.details.teams as Array<{ teammates: Member[] }>)[0].teammates.find((member) => member.name === "survivor")!.active;
		});
		await main.execute("team_shutdown", { team: team.teamId });
		await main.execute("team_resume", { team: team.teamId, teammates: [session.getSessionId()], startIdle: true });
		await main.execute("team_send_message", { targets: [session.getSessionId()], message: "A later ordinary resume." });
		await main.waitFor(() => main.requests.length === 2);
		assert.equal(JSON.stringify(main.requests[1].messages).match(/<team-system-message>/g)?.length, 1, "A later normal resume must inherit the already delivered briefing, not repeat it.");
		assert.deepEqual(fs.readFileSync(session.getSessionFile()!).subarray(0, original.length), original);
	});
}, 20000);

attachmentTest("self, fork conflicts, unavailable projects and invalid files refuse with their current place before startup", async () => {
	await withMain(async (main, directory) => {
		const ordinary = ordinarySession(main.projectDirectory, "ordinary-conflict");
		const foreignProject = path.join(directory, "foreign");
		fs.mkdirSync(foreignProject);
		const foreign = ordinarySession(foreignProject, "foreign-session");
		fs.rmdirSync(foreignProject);
		const empty = path.join(directory, "empty.jsonl");
		const invalid = path.join(directory, "invalid.jsonl");
		fs.writeFileSync(empty, "");
		fs.writeFileSync(invalid, "not json\n");
		for (const [session, extra, expected] of [
			["attachment-main", {}, /attachment-main.*(current|main|own)/i],
			[ordinary.getSessionId(), { forkContext: true }, /session.*forkContext/],
			[foreign.getSessionFile(), {}, /foreign-session.*cannot run in its saved project .*foreign: the directory is unavailable\./],
			[empty, {}, /empty.jsonl.*(header|empty|valid)/],
			[invalid, {}, /invalid.jsonl.*(JSON|valid)/],
			[path.join(directory, "missing.jsonl"), {}, /missing.jsonl/],
			["relative/session.jsonl", {}, /relative.session.jsonl.*project/],
		] as Array<[string, JsonRecord, RegExp]>) await assert.rejects(main.spawn([{ name: "x", systemPrompt: "Wait.", session, ...extra }]), expected);
		assert.equal(main.requests.length, 0);
		assert.deepEqual((await main.execute("team_status", {})).details.teams, []);
	});
}, 20000);

for (const operation of ["spawn", "add"] as const) for (const source of ["saved file", "unreadable candidate", "invalid cwd in renamed file", "registry reservation"] as const) attachmentTest(`${operation} refuses a foreign-only exact ID (${source}) before reserving or launching any teammate`, async () => {
	await withMain(async (main, directory) => {
		const foreignProject = path.join(directory, "foreign");
		fs.mkdirSync(foreignProject);
		const foreign = ordinarySession(foreignProject, "foreign-only");
		let foreignFile = foreign.getSessionFile()!;
		if (source === "invalid cwd in renamed file") {
			const renamed = foreignFile.replace(/_foreign-only\.jsonl$/, "_old-name.jsonl");
			assert.notEqual(renamed, foreignFile);
			const [header, ...history] = fs.readFileSync(foreignFile, "utf8").split("\n");
			const originalHeader = JSON.parse(header) as JsonRecord;
			assert.equal(originalHeader.id, "foreign-only");
			fs.unlinkSync(foreignFile);
			fs.writeFileSync(renamed, [JSON.stringify({ ...originalHeader, cwd: null }), ...history].join("\n"));
			foreignFile = renamed;
		}
		const original = fs.readFileSync(foreignFile);
		if (source === "unreadable candidate" || source === "registry reservation") fs.unlinkSync(foreignFile);
		const unavailable = path.join(directory, "unavailable.jsonl");
		if (source === "unreadable candidate") fs.symlinkSync(unavailable, foreignFile);
		if (source === "registry reservation") {
			const now = new Date().toISOString();
			writeTeamManifest({
				version: 2, id: "foreign-main-source", name: "source", originMainSessionId: "foreign-main", projectDirectory: foreignProject,
				state: "active", teamPrompt: "Wait.", showOnHerdrPanes: false, createdAt: now, updatedAt: now,
				members: [{
					name: "reserved", session: foreign.getSessionId(), teammateId: foreign.getSessionId(), sessionFile: foreignFile,
					systemPrompt: "Wait.", model: "local/a", thinking: "medium", forkContext: false, canManageOwnTeams: false,
					showOnHerdrPane: false, live: false, active: false, sessionMaterialized: false, importPending: true,
				}],
			});
		}
		if (operation === "add") await main.spawn([]);
		const registry = path.join(main.agentDirectory, "pi-simple-team", "teams-v2");
		const snapshot = () => fs.existsSync(registry) ? fs.readdirSync(registry).sort().map((file) => [file, fs.readFileSync(path.join(registry, file), "utf8")]) : [];
		const before = snapshot();
		const sessionsDirectory = path.join(main.agentDirectory, "sessions");
		const sessionFiles = () => fs.readdirSync(sessionsDirectory, { recursive: true }).filter((file) => file.endsWith(".jsonl")).sort();
		const beforeFiles = sessionFiles();
		const teammates = [
			{ name: "sibling", systemPrompt: "Wait.", session: "unused-sibling" },
			{ name: "historian", systemPrompt: "Continue the saved conversation.", session: foreign.getSessionId() },
		];
		const reason = source === "unreadable candidate" || source === "invalid cwd in renamed file" ? "could not check whether that exact ID already exists. No new session was created." : "that exact ID exists in another project. No new session was created. Pass the absolute JSONL path of the stopped session to attach it.";
		for (const startIdle of [true, false]) {
			const attempt = operation === "spawn" ? main.spawn(teammates, "imported", startIdle) : main.execute("team_add_teammates", { team: "imported", startIdle, teammates });
			await assert.rejects(attempt, { message: `Cannot attach session foreign-only in project ${main.projectDirectory}: ${reason}` });
			assert.equal(main.launchCount(), 0, `No process may launch, including an idle one (startIdle: ${startIdle}).`);
			assert.deepEqual(snapshot(), before, "No reservation or roster change may persist.");
			assert.deepEqual(sessionFiles(), beforeFiles, "No new session file may appear.");
			if (source === "saved file" || source === "invalid cwd in renamed file") assert.deepEqual(fs.readFileSync(foreignFile), original, "The original session must stay byte-identical.");
			if (source === "unreadable candidate") assert.equal(fs.readlinkSync(foreignFile), unavailable);
		}
	});
}, 20000);

attachmentTest("an uncertain pending import survives expiry and refuses explicit resume and automatic reattachment", async () => {
	await withMain(async (main) => {
		const session = ordinarySession(main.projectDirectory, "ordinary-uncertain");
		await main.spawn([{ name: "historian", systemPrompt: "Wait.", session: session.getSessionId() }]);
		const prefix = path.join(main.agentDirectory, "pi-simple-team", "teams-v2", "attachment-main-imported");
		const lease = JSON.parse(fs.readFileSync(prefix + ".lease", "utf8"));
		await main.execute("team_shutdown", { team: "imported" });
		const manifest = JSON.parse(fs.readFileSync(prefix + ".json", "utf8"));
		manifest.members[0].importPending = true;
		manifest.expiresAt = "2000-01-01T00:00:00Z";
		fs.writeFileSync(prefix + ".json", JSON.stringify(manifest));
		const listed = await main.execute("team_list", { includeDormantTeams: true });
		assert.equal((listed.details.teams as unknown[]).length, 1, "An unknown writer must not be forgotten by TTL expiry.");
		await assert.rejects(main.execute("team_resume", { team: "imported", startIdle: true }), /ordinary-uncertain[\s\S]*import pending[\s\S]*attachment-main-imported/i);
		manifest.state = "active";
		manifest.members[0].live = true;
		fs.writeFileSync(prefix + ".json", JSON.stringify(manifest));
		fs.writeFileSync(prefix + ".lease", JSON.stringify({ ...lease, processId: 2147483647 }));
		await main.emit("session_start", { reason: "startup" });
		assert.deepEqual((await main.execute("team_status", {})).details.teams, []);
		assert.match(main.notices.join("\n"), /ordinary-uncertain[\s\S]*import pending[\s\S]*attachment-main-imported/i);
		assert.doesNotMatch(main.notices.join("\n"), /Use team_resume to restart it/, "An unresolved import must not recommend a resume that it refuses.");
		assert.equal(main.requests.length, 0);
	});
}, 20000);

/** Runs a team until each teammate has a saved conversation, then stops it. */
async function stoppedTeam(main: Awaited<ReturnType<typeof startMain>>, teamName: string, names: string[]): Promise<Member[]> {
	const before = main.requests.length;
	const { details } = await main.spawn(names.map((name) => ({ name, systemPrompt: `Remember that ${name}'s secret is violet-${name}.`, model: "local/a" })), teamName, false);
	const members = details.teammates as Member[];
	await main.waitFor(() => main.requests.length === before + names.length && members.every(({ sessionFile }) => fs.existsSync(sessionFile)));
	await main.waitFor(async () => (await listedMembers(main, teamName)).every(({ active }) => !active));
	await main.execute("team_shutdown", { team: teamName });
	return members;
}

const listedMembers = async (main: Awaited<ReturnType<typeof startMain>>, team: string): Promise<Member[]> =>
	((await main.execute("team_list", { team })).details.teams as Array<{ teammates: Member[] }>)[0].teammates;

for (const operation of ["spawn", "add"] as const) attachmentTest(`${operation} moves a stopped team's teammate with its conversation itself, and the old team works on without it`, async () => {
	await withMain(async (main) => {
		const [mover, stayer] = await stoppedTeam(main, "original", ["mover", "stayer"]);
		const conversation = fs.readFileSync(mover.sessionFile);
		if (operation === "add") await main.spawn([], "destination");
		const teammates = [{ name: "moved", systemPrompt: "Use what you know.", session: mover.teammateId }];
		const { details } = operation === "spawn" ? await main.spawn(teammates, "destination") : await main.execute("team_add_teammates", { team: "destination", startIdle: true, teammates });
		assert.equal(details.teamId, "attachment-main-destination", "The result names the teammate's new team.");
		assert.deepEqual((details.teammates as Member[]).map(({ name, teammateId, sessionFile, contextRestored }) => ({ name, teammateId, sessionFile, contextRestored })), [{ name: "moved", teammateId: mover.teammateId, sessionFile: fs.realpathSync(mover.sessionFile), contextRestored: true }]);
		assert.deepEqual(fs.readFileSync(mover.sessionFile).subarray(0, conversation.length), conversation, "The move continues the same file.");

		const before = main.requests.length;
		await main.execute("team_send_message", { targets: ["moved"], message: "What is your secret?" });
		await main.waitFor(() => main.requests.length === before + 1);
		assert.match(JSON.stringify(main.requests.at(-1)!.messages), /violet-mover[\s\S]*Use what you know\.[\s\S]*What is your secret/);

		assert.deepEqual((await listedMembers(main, "original")).map(({ name }) => name), ["stayer"]);
		const resumed = await main.execute("team_resume", { team: "original", startIdle: true });
		assert.deepEqual((resumed.details.teammates as Member[]).map(({ name, teammateId, live }) => ({ name, teammateId, live })), [{ name: "stayer", teammateId: stayer.teammateId, live: true }]);
		await assert.rejects(main.execute("team_resume", { team: "original", teammates: ["mover"] }), /Unknown target "mover"/);
	});
}, 20000);

attachmentTest("a move takes the teammate off the list that main's restart brings back, and keeps the rest of that list", async () => {
	await withMain(async (main) => {
		const [mover] = await stoppedTeam(main, "original", ["mover", "stayer"]);
		const file = path.join(main.agentDirectory, "pi-simple-team", "teams-v2", "attachment-main-original.json");
		const saved = () => JSON.parse(fs.readFileSync(file, "utf8")) as JsonRecord;
		// As a managing teammate's Pi leaves its team when main quits.
		fs.writeFileSync(file, JSON.stringify({ ...saved(), interrupted: { byTeammate: true, mainSessionId: "manager", teammates: ["mover", "stayer"], working: ["mover", "stayer"] } }));
		await main.spawn([{ name: "moved", systemPrompt: "Wait.", session: mover.teammateId }], "destination");
		assert.deepEqual(saved().interrupted, { byTeammate: true, mainSessionId: "manager", teammates: ["stayer"], working: ["stayer"] });
	});
}, 20000);

for (const left of ["was removed from its team", "outlived its expired team"] as const) attachmentTest(`a teammate that ${left} joins another team`, async () => {
	await withMain(async (main) => {
		const [member] = await stoppedTeam(main, "original", ["mover"]);
		if (left === "was removed from its team") await main.execute("team_remove_teammates", { team: "original", teammates: ["mover"] });
		else fs.rmSync(path.join(main.agentDirectory, "pi-simple-team", "teams-v2", "attachment-main-original.json"));
		const { details } = await main.spawn([{ name: "moved", systemPrompt: "Use what you know.", session: member.teammateId }], "destination");
		assert.deepEqual((details.teammates as Member[]).map(({ teammateId, contextRestored }) => ({ teammateId, contextRestored })), [{ teammateId: member.teammateId, contextRestored: true }]);
	});
}, 20000);

attachmentTest("a running team keeps its teammate", async () => {
	await withMain(async (main) => {
		const { details } = await main.spawn([{ name: "mover", systemPrompt: "Wait.", model: "local/a", session: ordinarySession(main.projectDirectory, "ordinary-running").getSessionId() }], "original");
		await assert.rejects(main.spawn([{ name: "moved", systemPrompt: "Wait.", session: "ordinary-running" }], "destination"), /^Error: Team attachment-main-original is already owned by main session attachment-main$/);
		assert.deepEqual((await listedMembers(main, "original")).map(({ name, live }) => ({ name, live })), [{ name: "mover", live: true }]);
		assert.equal(details.teamId, "attachment-main-original");
	});
}, 20000);

attachmentTest("a teammate that cannot start in its new team stays in the old one", async () => {
	await withMain(async (main, directory) => {
		const [member] = await stoppedTeam(main, "original", ["mover"]);
		const extension = path.join(directory, "fail.ts");
		fs.writeFileSync(extension, "export default function () { process.exit(1); }");
		await assert.rejects(main.spawn([{ name: "moved", systemPrompt: "Wait.", session: member.teammateId, model: "local/b", thinking: "low", extensionPaths: [extension] }], "destination"), /moved exited/);
		const resumed = await main.execute("team_resume", { team: "original", startIdle: true });
		assert.deepEqual((resumed.details.teammates as Member[]).map(({ name, teammateId, model, thinking, live }) => ({ name, teammateId, model, thinking, live })), [{ name: "mover", teammateId: member.teammateId, model: "local/a", thinking: "xhigh", live: true }], "It stays with the settings it had.");
	});
}, 20000);

for (const operation of ["spawn", "add"] as const) attachmentTest.skipIf(process.platform !== "linux")(`${operation} cancelled while the second of two moves starts in its pane leaves each teammate resumable on one team`, async () => {
	await withMain(async (main, directory) => {
		const [ready, slow] = await stoppedTeam(main, "original", ["ready", "slow"]);
		const started = path.join(directory, "slow-started");
		const extension = path.join(directory, "slow.ts");
		fs.writeFileSync(extension, `import fs from 'node:fs'; export default async function () { fs.writeFileSync(${JSON.stringify(started)}, ""); await new Promise(resolve => setTimeout(resolve, 60000)); }`);
		if (operation === "add") await main.spawn([], "destination");
		const teammates = [ready, slow].map(({ name, teammateId }) => ({ name, systemPrompt: "Wait.", session: teammateId, showOnHerdrPane: true, ...(name === "slow" ? { extensionPaths: [extension] } : {}) }));
		const escape = new AbortController();
		const move = operation === "spawn" ? main.execute("team_spawn", { teamName: "destination", commonPrompt: "Wait.", startIdle: true, teammates }, escape.signal) : main.execute("team_add_teammates", { team: "destination", startIdle: true, teammates }, escape.signal);
		const cancelled = assert.rejects(move);
		await main.waitFor(() => fs.existsSync(started));
		escape.abort();
		await cancelled;
		for (const [team, name, teammateId] of [["original", "slow", slow.teammateId], ["destination", "ready", ready.teammateId]]) {
			assert.deepEqual((await listedMembers(main, team)).map(({ name, live }) => ({ name, live })), [{ name, live: false }]);
			const resumed = await main.execute("team_resume", { team, startIdle: true });
			assert.deepEqual((resumed.details.teammates as Member[]).map(({ name, teammateId, live }) => ({ name, teammateId, live })), [{ name, teammateId, live: true }]);
		}
	}, true);
}, 30000);

attachmentTest("a move out of an expired team succeeds when another Pi deletes that team's file meanwhile", async () => {
	await withMain(async (main, directory) => {
		const [member] = await stoppedTeam(main, "original", ["mover"]);
		const extension = path.join(directory, "expire.ts");
		fs.writeFileSync(extension, `import fs from 'node:fs'; export default function () { fs.rmSync(${JSON.stringify(path.join(main.agentDirectory, "pi-simple-team", "teams-v2", "attachment-main-original.json"))}); }`);
		const { details } = await main.spawn([{ name: "moved", systemPrompt: "Wait.", session: member.teammateId, extensionPaths: [extension] }], "destination");
		assert.deepEqual((details.teammates as Member[]).map(({ teammateId, live }) => ({ teammateId, live })), [{ teammateId: member.teammateId, live: true }]);
	});
}, 20000);

attachmentTest("a conversation of another project joins by its path and keeps running in that project", async () => {
	await withMain(async (main, directory) => {
		const foreignProject = path.join(directory, "foreign");
		fs.mkdirSync(foreignProject);
		const foreign = ordinarySession(foreignProject, "foreign-session");
		const workplace = path.join(directory, "workplace");
		const extension = path.join(directory, "workplace.ts");
		fs.writeFileSync(extension, `import fs from 'node:fs'; export default function (pi) { pi.on("session_start", (_event, context) => fs.writeFileSync(${JSON.stringify(workplace)}, context.cwd)); }`);
		const { details } = await main.spawn([{ name: "visitor", systemPrompt: "Use what you know.", session: foreign.getSessionFile(), extensionPaths: [extension] }], "destination", false);
		assert.deepEqual((details.teammates as Member[]).map(({ teammateId, sessionFile }) => ({ teammateId, sessionFile })), [{ teammateId: "foreign-session", sessionFile: fs.realpathSync(foreign.getSessionFile()!) }]);
		await main.waitFor(() => main.requests.length === 1);
		assert.match(JSON.stringify(main.requests[0].messages), /violet telescope/);
		assert.equal(fs.readFileSync(workplace, "utf8"), foreignProject);
	});
}, 20000);

attachmentTest("two overlapping ID/path imports reserve once before either child registers", async () => {
	await withMain(async (main, directory) => {
		const session = ordinarySession(main.projectDirectory, "ordinary-race");
		const gate = path.join(directory, "gate");
		const started = path.join(directory, "started");
		const extension = path.join(directory, "gate.ts");
		fs.writeFileSync(extension, `import fs from 'node:fs'; export default async function () { fs.writeFileSync(${JSON.stringify(started)}, String(process.pid)); while (!fs.existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 10)); }`);
		const first = main.spawn([{ name: "winner", systemPrompt: "Wait.", session: session.getSessionId(), extensionPaths: [extension] }], "first");
		const outcome = first.then((value) => ({ value }), (error: Error) => ({ error }));
		try {
			await main.waitFor(() => fs.existsSync(started));
			await assert.rejects(main.spawn([{ name: "loser", systemPrompt: "Wait.", session: session.getSessionFile() }], "second"), /ordinary-race[\s\S]*reserved \(import pending\) in team attachment-main-first,.*\. Use team_resume for registered teammates\.$/);
			const worker = Bun.spawn([process.execPath, path.join(import.meta.dir, "session-attachment-worker.ts"), main.projectDirectory, session.getSessionFile()!, path.join(directory, "pi-launcher")], { env: process.env, stdout: "pipe", stderr: "pipe" });
			const output = await new Response(worker.stdout).text();
			const stderr = await new Response(worker.stderr).text();
			assert.equal(await worker.exited, 0, stderr);
			assert.match(JSON.parse(output).error ?? "", /ordinary-race[\s\S]*reserved[\s\S]*attachment-main-first/, `A separate parent process must refuse the same reservation: ${output}`);
		} finally {
			fs.writeFileSync(gate, "open");
			const settled = await outcome;
			assert.ok("value" in settled, JSON.stringify(settled));
		}
		const listed = await main.execute("team_list", { includeDormantTeams: true });
		assert.equal((listed.details.teams as unknown[]).length, 1, "Only the winning team may have launched a child.");
		assert.equal(main.requests.length, 0);
	});
}, 20000);

for (const due of ["2000-01-01T00:00:00Z", "2099-01-01T00:00:00Z"]) attachmentTest(`pending reminder due ${due} refuses the whole batch read-only before loading or starting siblings`, async () => {
	await withMain(async (main) => {
		const session = ordinarySession(main.projectDirectory, "ordinary-reminder");
		session.appendCustomEntry("pi-simple-team-reminder", { sessionId: session.getSessionId(), id: "reminder-1", slug: "amber-beacon", message: "Old work must not wake.", armedAt: "1999-01-01T00:00:00Z", wakeAt: due, state: "pending" });
		session.branch(session.getEntries().find((entry) => entry.type === "message")!.id);
		session.appendCustomEntry("active-branch", {});
		const file = session.getSessionFile()!;
		fs.writeFileSync(file, fs.readFileSync(file, "utf8").trimEnd());
		const original = fs.readFileSync(file);
		await assert.rejects(main.spawn([{ name: "sibling", systemPrompt: "Wait.", model: "local/a" }, { name: "historian", systemPrompt: "Wait.", session: file, model: "local/b", thinking: "high", canManageOwnTeams: true }]), (error: Error) => {
			for (const fact of ["ordinary-reminder", file, "1 pending reminder", "reminder-1", "amber-beacon"]) assert.ok(error.message.includes(fact), `Refusal must include ${fact}: ${error.message}`);
			return true;
		});
		assert.deepEqual(fs.readFileSync(file), original, "Refusal must not even repair the missing final newline.");
		assert.equal(main.requests.length, 0, "Neither old reminders nor new siblings may start work.");
		assert.deepEqual((await main.execute("team_status", {})).details.teams, [], "The rejected batch must leave no team runtime.");
	});
}, 20000);

attachmentTest("spawn attaches a never-teamed exact local ID even when another project has the same ID", async () => {
	await withMain(async (main, directory) => {
		// These paths encode to the same standard Pi session directory.
		const foreignProject = path.join(directory, "workspace-project");
		fs.mkdirSync(foreignProject);
		const foreign = ordinarySession(foreignProject, "ordinary-exact");
		const foreignBytes = fs.readFileSync(foreign.getSessionFile()!);
		await Bun.sleep(2);
		const session = ordinarySession(main.projectDirectory, "ordinary-exact");
		assert.equal(path.dirname(foreign.getSessionFile()!), path.dirname(session.getSessionFile()!));
		assert.notEqual(foreign.getSessionFile(), session.getSessionFile());
		const original = fs.readFileSync(session.getSessionFile()!);
		const result = await main.spawn([{ name: "historian", systemPrompt: "Explain previous decisions.", session: session.getSessionId() }]);
		const [member] = result.details.teammates as Member[];
		assert.deepEqual([member.teammateId, member.sessionFile, member.contextRestored, member.model, member.thinking], ["ordinary-exact", session.getSessionFile(), true, "local/a", "low"]);
		assert.deepEqual(fs.readFileSync(member.sessionFile).subarray(0, original.length), original, "Attachment must append without rewriting conversation history.");
		assert.deepEqual(fs.readFileSync(foreign.getSessionFile()!), foreignBytes, "The local match must leave the foreign copy untouched.");
		assert.equal(main.requests.length, 0, "startIdle must not wake old work.");
		await main.execute("team_send_message", { targets: [member.teammateId], message: "What do you remember?" });
		await main.waitFor(() => main.requests.length === 1);
		assert.match(JSON.stringify(main.requests[0].messages), /violet telescope[\s\S]*New team assignment\.[\s\S]*Explain previous decisions\.[\s\S]*What do you remember/);
	});
}, 20000);

attachmentTest("add attaches an absolute JSONL path and appends explicit settings without losing the selected branch", async () => {
	await withMain(async (main) => {
		await main.spawn([]);
		const session = ordinarySession(main.projectDirectory, "ordinary-path");
		const savedLeaf = session.getLeafId()!;
		session.appendMessage({ role: "user", content: "ABANDONED_BRANCH_MUST_NOT_REPLAY", timestamp: Date.now() });
		session.branch(savedLeaf);
		session.appendCustomEntry("active-branch", {});
		const original = fs.readFileSync(session.getSessionFile()!);
		const result = await main.execute("team_add_teammates", { team: "imported", startIdle: true, teammates: [{ name: "historian", systemPrompt: "Use the saved history.", session: session.getSessionFile(), model: "local/b", thinking: "high" }] });
		const [member] = result.details.teammates as Member[];
		assert.deepEqual([member.teammateId, member.sessionFile, member.contextRestored], ["ordinary-path", session.getSessionFile(), true]);
		assert.deepEqual(fs.readFileSync(member.sessionFile).subarray(0, original.length), original);
		assert.equal(main.requests.length, 0);
		await main.execute("team_send_message", { targets: ["historian"], message: "Continue." });
		await main.waitFor(() => main.requests.length === 1);
		assert.deepEqual([main.requests[0].model, main.requests[0].reasoning_effort], ["b", "high"]);
		assert.match(JSON.stringify(main.requests[0].messages), /violet telescope/);
		assert.doesNotMatch(JSON.stringify(main.requests[0].messages), /ABANDONED_BRANCH_MUST_NOT_REPLAY/);
	});
}, 20000);

attachmentTest("a missing exact ID uses Pi defaults and keeps that ID through a never-materialized shutdown and resume", async () => {
	await withMain(async (main) => {
		ordinarySession(main.projectDirectory, "short-prefix-longer");
		const foreignProject = path.join(path.dirname(main.projectDirectory), "foreign");
		fs.mkdirSync(foreignProject);
		ordinarySession(foreignProject, "foreign_short-prefix");
		const result = await main.spawn([{ name: "newcomer", systemPrompt: "Wait.", session: "short-prefix" }]);
		const [member] = result.details.teammates as Member[];
		assert.deepEqual([member.teammateId, member.contextRestored, member.model, member.thinking], ["short-prefix", false, "local/a", "medium"]);
		assert.equal(fs.existsSync(member.sessionFile), false, "Idle setup follows Pi's ordinary delayed materialization.");
		await main.execute("team_shutdown", { team: "imported" });
		const resumed = await main.execute("team_resume", { team: "imported", startIdle: true });
		const [restarted] = resumed.details.teammates as Member[];
		assert.equal(restarted.teammateId, "short-prefix");
		assert.equal(main.requests.length, 0);
		await main.execute("team_send_message", { targets: ["newcomer"], message: "Make this ID durable." });
		await main.waitFor(() => main.requests.length === 1 && fs.existsSync(restarted.sessionFile));
		assert.equal(JSON.parse(fs.readFileSync(restarted.sessionFile, "utf8").split("\n")[0]).id, "short-prefix");
	});
}, 20000);
