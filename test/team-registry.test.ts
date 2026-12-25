import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { setSystemTime, test } from "bun:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { claimTeamLease, releaseTeamLease, type TeamLease } from "../team-registry.ts";
import { piModelRegistry } from "./model-registry.ts";
import { useEnvironment, useFakePiPackage } from "./pi-launch.ts";

type JsonRecord = Record<string, unknown>;

type ToolResult = {
	content: Array<{ type: string; text: string }>;
	details?: JsonRecord;
};

type RegisteredTool = {
	name: string;
	execute: (
		toolCallId: string,
		params: JsonRecord,
		signal: AbortSignal,
		onUpdate: undefined,
		context: ExtensionContext,
	) => Promise<ToolResult>;
};

type ExtensionEventHandler = (event: JsonRecord, context: ExtensionContext) => Promise<unknown> | unknown;
type TeamExtension = (api: ExtensionAPI) => void;

class ExtensionHost {
	readonly tools = new Map<string, RegisteredTool>();
	readonly mainMessages: string[] = [];
	readonly mainMessageRecords: Array<{ customType: string; content: string; display: boolean; options?: JsonRecord }> = [];
	private readonly sessionStartHandlers: ExtensionEventHandler[] = [];
	private readonly sessionShutdownHandlers: ExtensionEventHandler[] = [];

	constructor(
		teamExtension: TeamExtension,
		readonly context: ExtensionContext,
	) {
		const api = {
			on: (event: string, handler: ExtensionEventHandler) => {
				if (event === "session_start") this.sessionStartHandlers.push(handler);
				if (event === "session_shutdown") this.sessionShutdownHandlers.push(handler);
			},
			registerCommand: () => undefined,
			getCommands: () => [],
			registerToolRenderer: () => undefined,
			registerMessageRenderer: () => undefined,
			events: { on: () => () => undefined, emit: () => undefined },
			registerTool: (tool: RegisteredTool) => this.tools.set(tool.name, tool),
			getActiveTools: () => [...this.tools.keys()],
			setActiveTools: () => undefined,
			sendMessage: (message: { customType: string; content: string; display: boolean }, options?: JsonRecord) => {
				this.mainMessages.push(message.content);
				this.mainMessageRecords.push({ ...message, options });
			},
		} as unknown as ExtensionAPI;

		teamExtension(api);
	}

	async start(reason = "startup"): Promise<void> {
		for (const handler of this.sessionStartHandlers) {
			// Pi reports extension event-handler errors without crashing the session; the harness mirrors that.
			await Promise.resolve(handler({ type: "session_start", reason }, this.context)).catch(() => undefined);
		}
	}

	async execute(toolName: string, params: JsonRecord): Promise<ToolResult> {
		const tool = this.tools.get(toolName);
		if (!tool) throw new Error(`Expected the extension to register ${toolName}.`);
		return tool.execute("test-call", params, new AbortController().signal, undefined, this.context);
	}

	async shutdown(reason = "quit"): Promise<void> {
		for (const handler of this.sessionShutdownHandlers) {
			await handler({ type: "session_shutdown", reason }, this.context);
		}
	}
}

const FAKE_MODEL_REGISTRY: Pick<ModelRegistry, "getAvailable" | "find"> = {
	getAvailable: () => [{ provider: "fake", id: "fake-model" }] as ReturnType<ModelRegistry["getAvailable"]>,
	find: () => undefined,
};

function makeContext(sessionId: string, projectDirectory: string, modelRegistry = FAKE_MODEL_REGISTRY): ExtensionContext {
	return {
		cwd: projectDirectory,
		hasUI: true,
		mode: "tui",
		ui: { setWidget: () => undefined } satisfies Pick<ExtensionUIContext, "setWidget">,
		shutdown: () => undefined,
		scopedModels: [],
		modelRegistry,
		getContextUsage: () => ({ tokens: 43_210, contextWindow: 200_000, percent: 21.605 }),
		sessionManager: {
			getCwd: () => projectDirectory,
			getSessionFile: () => path.join(projectDirectory, `${sessionId}.jsonl`),
			getSessionId: () => sessionId,
			getBranch: () => [],
			getEntries: () => [],
		},
	} as unknown as ExtensionContext;
}

type FakePiInvocation = {
	member: string;
	args: string[];
	sessionId: string;
	sessionFile: string;
	cwd: string;
	canManageOwnTeams: boolean;
	parentSession: [string | undefined, string | undefined];
};

type FakePiTurn = {
	member: string;
	message: string;
};

const fakePiScript = String.raw`#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";

const root = process.env.PI_SIMPLE_TEAM_TEST_ROOT;
const member = process.env.PI_SIMPLE_TEAM_MEMBER;
// A discovered copy of pi-simple-team stays inert only when main names the runtime it loads with -e.
if (member === "conflict-sensitive" && process.env.PI_SIMPLE_TEAM_RUNTIME_PATH !== process.argv[process.argv.indexOf("-e") + 1]) {
	process.stderr.write("conflicting discovered team extension");
	process.exit(1);
}
const sequencePath = path.join(root, member + ".sequence");
const sequence = fs.existsSync(sequencePath) ? Number(fs.readFileSync(sequencePath, "utf8")) + 1 : 1;
fs.writeFileSync(sequencePath, String(sequence));

const sessionArgumentIndex = process.argv.indexOf("--session");
const requestedSessionFile = sessionArgumentIndex === -1 ? undefined : process.argv[sessionArgumentIndex + 1];
const sessionFile = requestedSessionFile ?? path.join(root, "sessions", member + "-" + sequence + ".jsonl");
const sessionId = path.basename(sessionFile, ".jsonl");
if (!requestedSessionFile && (member === "persisted" || sequence > 1)) {
	fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sessionId }) + "\n");
}
fs.appendFileSync(
	path.join(root, "invocations.jsonl"),
	JSON.stringify({
		member,
		args: process.argv.slice(2),
		sessionId,
		sessionFile,
		cwd: process.cwd(),
		canManageOwnTeams: process.env.PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS === "1",
		parentSession: [process.env.PI_SIMPLE_TEAM_PARENT_SESSION_ID, process.env.PI_SIMPLE_TEAM_PARENT_SESSION_FILE],
	}) + "\n",
);
const sessionStartHandlers = [];
const sessionShutdownHandlers = [];
const activityHandlers = new Map();
const registeredTools = new Map();
const extensionArgumentIndex = process.argv.indexOf("-e");
const extensionPath = process.argv[extensionArgumentIndex + 1];
const extensionApi = {
	on: (event, handler) => {
		if (event === "session_start") sessionStartHandlers.push(handler);
		if (event === "session_shutdown") sessionShutdownHandlers.push(handler);
		if (event === "agent_start" || event === "agent_settled") activityHandlers.set(event, handler);
	},
	registerCommand: () => undefined,
	getCommands: () => [],
	registerToolRenderer: () => undefined,
	registerMessageRenderer: () => undefined,
	events: { on: () => () => undefined, emit: () => undefined },
	registerTool: (tool) => registeredTools.set(tool.name, tool),
	getActiveTools: () => [...registeredTools.keys()],
	setActiveTools: () => undefined,
	appendEntry: () => undefined,
	// Custom-message work starts without a user-prompt lifecycle hook.
	sendMessage: (message, options) => {
		if (message.customType === "pi-simple-team-reattached") {
			fs.appendFileSync(path.join(root, "notices.jsonl"), JSON.stringify({ member, message: message.content, options }) + "\n");
			return;
		}
		if (options.triggerTurn === false) return;
		void (async () => {
			await activityHandlers.get("agent_start")?.({}, extensionContext);
			fs.appendFileSync(path.join(root, "turns.jsonl"), JSON.stringify({ member, message: message.content }) + "\n");
			if (message.content.includes("FINISH_ACTIVITY_TEST")) {
				await new Promise((resolve) => setTimeout(resolve, 50));
				await activityHandlers.get("agent_settled")?.({ aborted: false });
			}
		})();
	},
};
const { default: teamExtension } = await import(extensionPath);
teamExtension(extensionApi);

// Like Pi, a session records its launch model and thinking level only when it is new.
// Resume restores them, and a --thinking flag overrides the recorded level without recording it.
const settingsPath = sessionFile + ".settings.json";
const launchSettings = () => {
	const model = process.argv[process.argv.indexOf("--model") + 1].split("/");
	return { model: { provider: model[0], id: model[1] }, thinkingLevel: process.argv[process.argv.indexOf("--thinking") + 1] };
};
if (!requestedSessionFile) fs.writeFileSync(settingsPath, JSON.stringify(launchSettings()));
const recordedSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
const thinkingArgumentIndex = process.argv.indexOf("--thinking");
const runtimeSettings = thinkingArgumentIndex === -1 ? recordedSettings : { ...recordedSettings, thinkingLevel: process.argv[thinkingArgumentIndex + 1] };
const extensionContext = {
	cwd: process.cwd(),
	shutdown: () => process.exit(1),
	...runtimeSettings,
	scopedModels: [],
	getContextUsage: () => ({ tokens: 87_000, contextWindow: 272_000, percent: 31.985 }),
	modelRegistry: { getAvailable: () => [{ provider: "fake", id: "fake-model" }], find: () => undefined },
	sessionManager: {
		getCwd: () => process.cwd(),
		getSessionFile: () => sessionFile,
		getSessionId: () => sessionId,
		getBranch: () => [],
		getEntries: () => [],
	},
};
if ((member === "resume-fails" && sequence > 1) || member === "add-fails") {
	process.stderr.write("planned readiness failure");
	process.exit(1);
}
// SIGTERM handlers must exist before session_start registers with the parent:
// the parent may shut the team down the moment registration resolves.
if (member === "slow-stop") {
	process.on("SIGTERM", () => {
		setTimeout(() => {
			fs.appendFileSync(path.join(root, "exits.jsonl"), JSON.stringify({ member }) + "\n");
			process.exit(0);
		}, 150);
	});
}
if (member === "recursive-descendant") {
	process.on("SIGTERM", () => {
		fs.appendFileSync(path.join(root, "exits.jsonl"), JSON.stringify({ member }) + "\n");
		process.exit(0);
	});
}
if (member === "recursive-slow-stop") {
	process.on("SIGTERM", () => {
		// Pi exits at once, without its shutdown handlers, on a second signal, such as a closed terminal's.
		if (fs.existsSync(path.join(root, "cut-off"))) process.exit(143);
		void (async () => {
			for (const handler of sessionShutdownHandlers) {
				await handler({ type: "session_shutdown", reason: "quit" }, extensionContext);
			}
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			fs.appendFileSync(path.join(root, "exits.jsonl"), JSON.stringify({ member }) + "\n");
			process.exit(0);
		})();
	});
}
// Holds a gated teammate before registration until the test opens its gate.
while (member.startsWith("gated-") && !fs.existsSync(path.join(root, member + ".open"))) {
	await new Promise((resolve) => setTimeout(resolve, 10));
}
if (member === "gated-fail") {
	process.stderr.write("planned gated readiness failure");
	process.exit(1);
}
for (const handler of sessionStartHandlers) {
	await handler({ type: "session_start", reason: "startup" }, extensionContext);
}
fs.appendFileSync(path.join(root, "started.jsonl"), JSON.stringify({ member }) + "\n");
if (member === "recursive-slow-stop" && sequence === 1) {
	const spawnTool = registeredTools.get("team_spawn");
	await spawnTool.execute(
		"recursive-test-call",
		{
			teamName: "descendant-team",
			startIdle: true, commonPrompt: "Recursive shutdown descendant.",
			teammates: [{ name: "recursive-descendant", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		},
		new AbortController().signal,
		undefined,
		extensionContext,
	);
	fs.writeFileSync(path.join(root, "descendant-ready"), "1\n");
}


async function handleCommand(command) {
	if (command.type === "prompt") {
		fs.appendFileSync(path.join(root, "turns.jsonl"), JSON.stringify({ member, message: command.message }) + "\n");
	}

	const response = {
		type: "response",
		id: command.id,
		command: command.type,
		success: true,
		data: command.type === "get_state"
			? { isStreaming: false, sessionId, sessionFile }
			: undefined,
	};
	process.stdout.write(JSON.stringify(response) + "\n");
}

let input = "";
let commandQueue = Promise.resolve();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	input += chunk;
	while (input.includes("\n")) {
		const newline = input.indexOf("\n");
		const line = input.slice(0, newline);
		input = input.slice(newline + 1);
		if (!line.trim()) continue;
		const command = JSON.parse(line);
		commandQueue = commandQueue.then(() => handleCommand(command));
	}
});
// Like Pi, a teammate whose parent died ends with its input.
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`;

function installFakePi(root: string): () => void {
	const executableDirectory = path.join(root, "bin");
	fs.mkdirSync(executableDirectory);
	fs.mkdirSync(path.join(root, "sessions"));
	const executable = path.join(executableDirectory, "pi");
	fs.writeFileSync(executable, fakePiScript, { mode: 0o755 });
	const restorePiPackage = useFakePiPackage(executableDirectory, "pi");
	const restoreEnvironment = useEnvironment({ PATH: `${executableDirectory}${path.delimiter}${process.env.PATH ?? ""}`, PI_SIMPLE_TEAM_TEST_ROOT: root });
	return () => {
		restorePiPackage();
		restoreEnvironment();
	};
}

function readFakePiInvocations(root: string): FakePiInvocation[] {
	const invocationPath = path.join(root, "invocations.jsonl");
	if (!fs.existsSync(invocationPath)) return [];
	return fs
		.readFileSync(invocationPath, "utf8")
		.split("\n")
		.slice(0, -1) // A last line without its newline is an append still being written, not a record yet.
		.map((line) => JSON.parse(line) as FakePiInvocation);
}

function readFakePiTurns(root: string): FakePiTurn[] {
	const turnsPath = path.join(root, "turns.jsonl");
	if (!fs.existsSync(turnsPath)) return [];
	return fs
		.readFileSync(turnsPath, "utf8")
		.split("\n")
		.slice(0, -1) // A last line without its newline is an append still being written, not a record yet.
		.map((line) => JSON.parse(line) as FakePiTurn);
}

async function waitForFakePiTurns(root: string, expectedCount: number): Promise<FakePiTurn[]> {
	const deadline = Date.now() + 3_000;
	while (Date.now() < deadline) {
		const turns = readFakePiTurns(root);
		if (turns.length >= expectedCount) return turns;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Expected ${expectedCount} fake Pi turns. Got: ${JSON.stringify(readFakePiTurns(root))}`);
}

async function waitForFakePiInvocation(root: string, member: string): Promise<void> {
	const deadline = Date.now() + 3_000;
	while (!readFakePiInvocations(root).some((invocation) => invocation.member === member)) {
		if (Date.now() > deadline) throw new Error(`Expected ${member}'s process to start.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function listedTeam(result: ToolResult, teamId: string): JsonRecord | undefined {
	const teams = Array.isArray(result.details?.teams) ? result.details.teams : [];
	return teams.find((candidate) => typeof candidate === "object" && candidate !== null && (candidate as JsonRecord).teamId === teamId) as JsonRecord | undefined;
}

function listedMember(result: ToolResult, teamId: string, memberName: string): JsonRecord | undefined {
	const team = listedTeam(result, teamId);
	const members = Array.isArray(team?.teammates) ? team.teammates : [];
	return members.find((candidate) => typeof candidate === "object" && candidate !== null && (candidate as JsonRecord).name === memberName) as JsonRecord | undefined;
}

test("idle resume reports the complete team and work that was already active", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-active-resume-"));
	const agentDirectory = path.join(root, "agent");
	const projectDirectory = path.join(root, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(root);
	let host: ExtensionHost | undefined;
	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("main-activity", projectDirectory));
		await host.start();
		await host.execute("team_spawn", { teamName: "activity", commonPrompt: "Work.", teammates: [{ name: "persisted", systemPrompt: "Keep working.", model: "fake/fake-model" }] });
		await waitForFakePiTurns(root, 1);
		const result = await host.execute("team_resume", { team: "activity", startIdle: true });
		assert.equal(result.details?.started, true, "An idle no-op resume must report the work already underway.");
		const members = result.details?.teammates as JsonRecord[] | undefined;
		assert.deepEqual(members?.map(({ name, live, active }) => ({ name, live, active })), [{ name: "persisted", live: true, active: true }], "The already-live teammate must remain visible and active in the result.");
		assert.deepEqual(result.details?.alreadyActiveTeammates, [{ name: "persisted", teammateId: "persisted-1" }], "The caller must know which pre-existing teammate is active despite startIdle.");
		assert.doesNotMatch(String(result.details?.instruction), /These teammates are idle/, "The success instruction must agree with the actual team state.");
		assert.equal(readFakePiInvocations(root).length, 1, "No-op resume must not restart the active Pi session.");
		assert.equal(readFakePiTurns(root).length, 1, "No-op resume must not deliver another kickoff.");
		const added = await host.execute("team_add_teammates", { team: "activity", startIdle: true, teammates: [{ name: "waiting", systemPrompt: "Wait.", model: "fake/fake-model" }] });
		assert.deepEqual(added.details?.teammates, [
			{ name: "persisted", teammateId: "persisted-1", live: true, active: true },
			{ name: "waiting", teammateId: "waiting-1", live: true, active: false },
		], "Add must return a lightweight complete roster with each teammate's actual state.");
		assert.equal(added.details?.started, true, "Adding an idle teammate must not hide existing active work.");
		const listed = await host.execute("team_list", { includeDormantTeams: true });
		assert.equal(listedMember(listed, "main-activity-activity", "persisted")?.active, true, "List must use the same activity meaning as lifecycle results.");
		await host.execute("team_send_message", { targets: ["persisted"], message: "FINISH_ACTIVITY_TEST" });
		await waitForFakePiTurns(root, 2);
		const settlementQuery = { targets: ["persisted"], kind: ["agent_settled"] };
		const settlementDeadline = Date.now() + 3_000;
		let settlementLog = await host.execute("team_log", settlementQuery);
		while (settlementLog.details?.returned === 0 && Date.now() < settlementDeadline) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			settlementLog = await host.execute("team_log", settlementQuery);
		}
		assert.equal(settlementLog.details?.returned, 1, "The parent must receive the settlement callback before checking idle resume.");
		const settled = await host.execute("team_resume", { team: "activity", startIdle: true });
		assert.equal(settled.details?.started, false, "After the runtime settles, a live process must not count as active work.");
		assert.deepEqual(settled.details?.alreadyActiveTeammates, [], "Settled teammates must not be reported as already active.");
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("context usage selects same-named teammates by Pi session ID across teams", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-selection-"));
	const agentDirectory = path.join(root, "agent");
	const projectDirectory = path.join(root, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(root);
	let host: ExtensionHost | undefined;
	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("selection-main", projectDirectory));
		await host.start();
		for (const teamName of ["first", "second"]) {
			await host.execute("team_spawn", { teamName, startIdle: true, commonPrompt: "Wait.", teammates: [{ name: "reviewer", systemPrompt: "Wait.", model: "fake/fake-model" }] });
		}
		const result = await host.execute("get_context_window_usage", { targets: ["reviewer-1", "reviewer-2", "first"] });
		const text = result.content.map((block) => block.text).join("\n");
		assert.match(text, /reviewer.*reviewer-1.*first.*87k/, "The first report must identify the first Pi session and its team.");
		assert.match(text, /reviewer.*reviewer-2.*second.*87k/, "The second report must identify the other same-named Pi session and its team.");
		assert.equal(text.match(/87k/g)?.length, 2, "Overlapping team and teammate selections must query each session once.");
		assert.match(text, /You have used 43k/, "The caller's own usage remains included.");
		await assert.rejects(() => host!.execute("get_context_window_usage", { targets: ["reviewer"] }), /Ambiguous target.*reviewer-1.*reviewer-2/s, "Ambiguous names must supply both usable IDs.");
		await assert.rejects(() => host!.execute("team_send_message", { targets: ["first", "reviewer"], message: "Must not publish." }), /Ambiguous target.*reviewer-1.*reviewer-2/s, "The whole recipient list must resolve before any message is published.");
		assert.equal(readFakePiTurns(root).length, 0, "A rejected mixed selection must not start the valid recipient either.");
		const published = await host.execute("team_send_message", { targets: ["first", "reviewer-1", "reviewer-2"], message: "CROSS_TEAM_MESSAGE", interrupt: ["reviewer-2"] });
		assert.equal(published.details?.published, true, "The message call must acknowledge publication across both teams.");
		assert.deepEqual((published.details?.teams as JsonRecord[] | undefined)?.map((team) => team.teamId), ["selection-main-first", "selection-main-second"], "The result must identify both teams whose statuses it returns.");
		const turns = await waitForFakePiTurns(root, 2);
		assert.equal(turns.filter((turn) => turn.message.includes("CROSS_TEAM_MESSAGE")).length, 2, "Overlapping recipients must receive one message per Pi session.");
		const logged = await host.execute("team_log", { targets: ["reviewer-1", "reviewer-2"], kind: ["send"], search: "CROSS_TEAM_MESSAGE", limit: 1 });
		assert.equal(logged.details?.totalMatched, 2, "One log query must find both same-named teammates' messages.");
		assert.equal(logged.details?.returned, 1, "The limit applies across selected teams.");
		assert.equal(typeof logged.details?.nextCursor, "string", "The first page must expose an opaque cursor for the remaining message.");
		const older = await host.execute("team_log", { targets: ["reviewer-1", "reviewer-2"], kind: ["send"], search: "CROSS_TEAM_MESSAGE", limit: 1, cursor: logged.details?.nextCursor });
		const firstEntries = logged.details?.entries as JsonRecord[] | undefined;
		const secondEntries = older.details?.entries as JsonRecord[] | undefined;
		assert.equal(older.details?.returned, 1, "The second page must contain the other selected team's message.");
		assert.notEqual(firstEntries?.[0]?.team, secondEntries?.[0]?.team, "Paging must not confuse the two teams' local sequence numbers.");
		const tables = logged.content[0]?.text + older.content[0]?.text;
		assert.match(tables, /selection-main-first/, "The log text must identify the first team unambiguously.");
		assert.match(tables, /selection-main-second/, "The log text must identify the second team unambiguously.");
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("team_spawn names its team runtime so a discovered copy of the team extension stays inert", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-extension-conflict-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		const result = await host.execute("team_spawn", {
			teamName: "isolated-team",
			startIdle: true, commonPrompt: "Ignore unrelated team extensions.",
			teammates: [{ name: "conflict-sensitive", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		});
		assert.equal(result.details?.teamId, "origin-main-session-id-isolated-team", `Expected teammate startup to survive a discovered team extension copy. Got: ${JSON.stringify(result.details)}`);
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("an unreadable manifest blocks nothing: other projects ignore it, and its own project's team_list reports it", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-unreadable-manifest-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	const manifestsDirectory = path.join(agentDirectory, "pi-simple-team", "teams-v2");
	const ownProjectManifest = path.join(manifestsDirectory, "old-format.json");
	let host: ExtensionHost | undefined;

	try {
		fs.mkdirSync(manifestsDirectory, { recursive: true });
		fs.writeFileSync(path.join(manifestsDirectory, "other-project.json"), JSON.stringify({ version: 2, projectDirectory: "/another/project" }));
		fs.writeFileSync(ownProjectManifest, JSON.stringify({ version: 2, projectDirectory: fs.realpathSync(projectDirectory) }));
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		const spawned = await host.execute("team_spawn", {
			teamName: "unblocked-team",
			startIdle: true, commonPrompt: "Wait.",
			teammates: [{ name: "waiter", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		});
		assert.equal(spawned.details?.teamId, "origin-main-session-id-unblocked-team");
		const listed = await host.execute("team_list", { includeDormantTeams: true });
		assert.deepEqual((listed.details?.teams as JsonRecord[]).map((team) => team.teamName), ["unblocked-team"]);
		assert.deepEqual((listed.details?.unreadableManifests as JsonRecord[]).map((entry) => entry.filePath), [ownProjectManifest]);
		assert.match(listed.content[0]!.text, /old-format\.json/, "The model must see the unreadable manifest too.");
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team_spawn returns each durable Pi session identity", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-spawn-identity-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		const result = await host.execute("team_spawn", {
			teamName: "identity-team",
			startIdle: true, commonPrompt: "Expose durable session identities.",
			teammates: [{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low", canManageOwnTeams: true }],
		});
		const invocation = readFakePiInvocations(temporaryDirectory)[0];
		assert.deepEqual(
			result.details?.teammates,
			[{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low", forkContext: false, canManageOwnTeams: true, showOnHerdrPane: false, contextPercent: 31.985, teammateId: invocation?.sessionId, sessionFile: invocation?.sessionFile, live: true, active: false }],
			`Expected team_spawn to return the reported Pi session identity. Got: ${JSON.stringify(result.details)}`,
		);
		const manifestPath = path.join(agentDirectory, "pi-simple-team", "teams-v2", "origin-main-session-id-identity-team.json");
		const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as JsonRecord;
		assert.equal(manifest.version, 2, "The current manifest must have a distinct version without legacy field adapters.");
		assert.deepEqual((manifest.members as JsonRecord[] | undefined)?.[0], { ...(result.details?.teammates as JsonRecord[])[0], sessionMaterialized: true }, "Storage must preserve the current teammate fields directly.");
		const listed = await host.execute("team_list", { includeDormantTeams: true });
		const listedTeam = (listed.details?.teams as JsonRecord[] | undefined)?.find((team) => team.teamId === "origin-main-session-id-identity-team");
		const listedMember = (listedTeam?.teammates as JsonRecord[] | undefined)?.find((member) => member.name === "persisted");
		assert.equal(
			listedMember?.canManageOwnTeams,
			true,
			`Expected the durable attachment to retain recursive-team oversight. Got: ${JSON.stringify(listed.details)}`,
		);
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team screens show Pi model names while results, the manifest and Pi arguments keep model IDs (issue 14)", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-model-names-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	const plainTheme = { bold: (text: string) => text, fg: (_token: string, text: string) => text };
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory, await piModelRegistry()));
		await host.start();
		const args = {
			teamName: "names-team",
			startIdle: true, commonPrompt: "Wait.",
			teammates: [{ name: "named", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		};
		const result = await host.execute("team_spawn", args);
		const listed = await host.execute("team_list", { includeDormantTeams: true });
		const agentFacing = JSON.stringify([result, listed]);
		assert.match(agentFacing, /fake\/fake-model/, "Expected agent-facing results to carry the model ID.");
		assert.doesNotMatch(agentFacing, /fake-alias/, `Expected no model name in agent-facing results. Got: ${agentFacing}`);
		const manifestPath = path.join(agentDirectory, "pi-simple-team", "teams-v2", "origin-main-session-id-names-team.json");
		const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { members: JsonRecord[] };
		assert.equal(manifest.members[0]?.model, "fake/fake-model", "Expected the saved manifest to keep the model ID.");
		const invocation = readFakePiInvocations(temporaryDirectory)[0];
		assert.equal(invocation?.args[invocation.args.indexOf("--model") + 1], "fake/fake-model", "Expected Pi to receive the model ID.");

		const tool = host.tools.get("team_spawn") as RegisteredTool & { renderResult: (...parameters: unknown[]) => { render(width: number): string[] } };
		const namedLine = tool.renderResult(result, { expanded: false }, plainTheme, { args }).render(120).find((line) => line.includes("named")) ?? "";
		assert.match(namedLine, /named +fake-alias\b/, `Expected the Team Spawn renderer to show the Pi model name. Got: ${namedLine}`);
		assert.doesNotMatch(namedLine, /fake\/fake-model/);
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team_spawn cannot overwrite a dormant team attachment", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-spawn-collision-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "existing-team";
		const teamId = `origin-main-session-id-${teamName}`;
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", {
			teamName: teamName,
			startIdle: true, commonPrompt: "Keep this attachment.",
			teammates: [{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		});
		await host.execute("team_shutdown", { team: teamName });
		const originalMember = listedMember(await host.execute("team_list", { includeDormantTeams: true }), teamId, "persisted");
		const invocationCount = readFakePiInvocations(temporaryDirectory).length;

		await assert.rejects(
			() => host!.execute("team_spawn", {
				teamName: teamName,
				startIdle: true, commonPrompt: "Replace the attachment.",
				teammates: [{ name: "replacement", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
			}),
			/already exists.*team_resume/i,
			"Expected team_spawn to preserve an existing dormant team attachment.",
		);
		assert.equal(readFakePiInvocations(temporaryDirectory).length, invocationCount, "Expected the rejected spawn to start no replacement Pi session.");
		assert.deepEqual(
			listedMember(await host.execute("team_list", { includeDormantTeams: true }), teamId, "persisted"),
			originalMember,
			"Expected the rejected spawn to leave the durable member identity unchanged.",
		);
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team_spawn cannot overwrite an unreadable team attachment with the same team ID", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-unreadable-collision-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "old-format-team";
		const manifestPath = path.join(agentDirectory, "pi-simple-team", "teams-v2", `origin-main-session-id-${teamName}.json`);
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", {
			teamName: teamName,
			startIdle: true, commonPrompt: "Keep this attachment.",
			teammates: [{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		});
		await host.execute("team_shutdown", { team: teamName });
		fs.writeFileSync(manifestPath, fs.readFileSync(manifestPath, "utf8").replaceAll("\"forkContext\"", "\"inheritMainContext\""));
		const originalBytes = fs.readFileSync(manifestPath, "utf8");
		const listed = await host.execute("team_list", { includeDormantTeams: true });
		assert.deepEqual((listed.details?.unreadableManifests as JsonRecord[] | undefined)?.map((entry) => entry.filePath), [manifestPath], "Precondition: the old-format attachment must be unreadable.");
		const invocationCount = readFakePiInvocations(temporaryDirectory).length;

		await assert.rejects(
			() => host!.execute("team_spawn", {
				teamName: teamName,
				startIdle: true, commonPrompt: "Replace the attachment.",
				teammates: [{ name: "replacement", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
			}),
			/already exists.*team_resume/i,
			"Expected team_spawn to refuse a team ID whose attachment file exists, even when that file is unreadable.",
		);
		assert.equal(readFakePiInvocations(temporaryDirectory).length, invocationCount, "Expected the rejected spawn to start no replacement Pi session.");
		assert.equal(fs.readFileSync(manifestPath, "utf8"), originalBytes, "Expected the rejected spawn to leave the unreadable attachment bytes unchanged.");
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("canonical team IDs distinguish live teams with the same display name", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-canonical-id-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const hosts: ExtensionHost[] = [];

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "shared-name";
		for (const sessionId of ["first-main", "second-main"]) {
			const host = new ExtensionHost(teamExtension, makeContext(sessionId, projectDirectory));
			hosts.push(host);
			await host.start();
			await host.execute("team_spawn", { teamName: teamName, startIdle: true, commonPrompt: sessionId, teammates: [] });
			const result = await host.execute("team_status", { team: `${sessionId}-${teamName}` });
			assert.equal(result.details?.teamName, teamName, `Expected ${sessionId} to address its live team by canonical ID.`);
		}
	} finally {
		for (const host of hosts.reverse()) await host.shutdown();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team_resume rejects an ambiguous team name and asks for the persistent team ID", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-ambiguous-resume-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const hosts: ExtensionHost[] = [];

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "shared-name";
		for (const sessionId of ["first-main", "second-main"]) {
			const host = new ExtensionHost(teamExtension, makeContext(sessionId, projectDirectory));
			hosts.push(host);
			await host.start();
			await host.execute("team_spawn", { teamName: teamName, startIdle: true, commonPrompt: sessionId, teammates: [] });
			await host.shutdown();
		}

		const resumingHost = new ExtensionHost(teamExtension, makeContext("resuming-main", projectDirectory));
		hosts.push(resumingHost);
		await resumingHost.start();
		await assert.rejects(
			() => resumingHost.execute("team_resume", { startIdle: true, team: teamName }),
			/Ambiguous team name.*persistent team ID/i,
			"Expected team_resume to reject a name shared by multiple current-project teams.",
		);
		await assert.rejects(
			() => resumingHost.execute("team_add_teammates", { startIdle: true, team: teamName, teammates: [{ name: "late", systemPrompt: "Wait.", model: "fake/fake-model" }] }),
			/Ambiguous team name.*persistent team ID/i,
			"Expected team_add_teammates to ask for the persistent ID when a name matches several stopped teams.",
		);
	} finally {
		for (const host of hosts.reverse()) await host.shutdown();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("an overseeing teammate can discover and resume only teams it created", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-recursive-scope-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const hosts: ExtensionHost[] = [];

	try {
		const { default: teamExtension } = await import("../index.ts");
		for (const [sessionId, teamName] of [["top-main-session", "parent-team"], ["sibling-session", "sibling-team"]] as const) {
			const host = new ExtensionHost(teamExtension, makeContext(sessionId, projectDirectory));
			hosts.push(host);
			await host.start();
			await host.execute("team_spawn", { teamName: teamName, startIdle: true, commonPrompt: "Foreign scope.", teammates: [] });
			await host.shutdown();
			hosts.pop();
		}

		const childEnvironment = {
			PI_SIMPLE_TEAM_CHILD: "1",
			PI_SIMPLE_TEAM_CALLBACK_URL: "http://127.0.0.1:1/callback",
			PI_SIMPLE_TEAM_CALLBACK_TOKEN: "unused",
			PI_SIMPLE_TEAM_TEAM: "top-main-session-parent-team",
			PI_SIMPLE_TEAM_TEAM_NAME: "parent-team",
			PI_SIMPLE_TEAM_MEMBER: "lead", PI_SIMPLE_TEAM_PROCESS: "test-process",
			PI_SIMPLE_TEAM_PARTICIPANTS: JSON.stringify(["lead"]),
			PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS: "1",
		};
		const restoreChildEnvironment = useEnvironment(childEnvironment);
		const overseer = new ExtensionHost(teamExtension, makeContext("lead-session", projectDirectory));
		hosts.push(overseer);
		await overseer.start();
		restoreChildEnvironment();

		const foreignSession = SessionManager.create(projectDirectory, undefined, { id: "foreign-source" });
		foreignSession.appendMessage({ role: "user", content: "Foreign conversation.", timestamp: Date.now() });
		const foreignManifestFile = path.join(agentDirectory, "pi-simple-team", "teams-v2", "top-main-session-parent-team.json");
		const foreignManifest = JSON.parse(fs.readFileSync(foreignManifestFile, "utf8"));
		foreignManifest.members = [{ name: "foreign", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low", forkContext: false, canManageOwnTeams: false, showOnHerdrPane: false, live: false, active: false, teammateId: foreignSession.getSessionId(), sessionFile: foreignSession.getSessionFile(), sessionMaterialized: true }];
		fs.writeFileSync(foreignManifestFile, JSON.stringify(foreignManifest));
		await assert.rejects(overseer.execute("team_spawn", { teamName: "forbidden-import", startIdle: true, commonPrompt: "Wait.", teammates: [{ name: "imported", systemPrompt: "Wait.", session: foreignSession.getSessionId() }] }), (error: Error) => {
			assert.match(error.message, /foreign-source.*outside your management scope/);
			assert.doesNotMatch(error.message, /top-main-session|parent-team/, "A managing teammate must not discover another main's registry through import errors.");
			return true;
		});
		const formerTeammate = SessionManager.create(projectDirectory, undefined, { id: "former-source" });
		formerTeammate.appendCustomEntry("pi-simple-team-teammate", { sessionId: "former-source", parentSessionId: "top-main-session", teamId: "top-main-session-parent-team" });
		formerTeammate.appendMessage({ role: "user", content: "Removed from another main's team.", timestamp: Date.now() });
		await assert.rejects(overseer.execute("team_spawn", { teamName: "forbidden-import", startIdle: true, commonPrompt: "Wait.", teammates: [{ name: "imported", systemPrompt: "Wait.", session: "former-source" }] }), /former-source.*outside your management scope\. Ask main to handle this session\.$/);
		await overseer.execute("team_spawn", { teamName: "owned-team", startIdle: true, commonPrompt: "Owned scope.", teammates: [] });
		const listed = await overseer.execute("team_list", { includeDormantTeams: true });
		assert.deepEqual(
			(listed.details?.teams as JsonRecord[] | undefined)?.map((team) => team.teamId),
			["lead-session-owned-team"],
			`Expected the overseeing teammate to discover only its own teams. Got: ${JSON.stringify(listed.details)}`,
		);
		await assert.rejects(
			() => overseer.execute("team_resume", { startIdle: true, team: "top-main-session-parent-team" }),
			/Unknown team "top-main-session-parent-team" in project/,
			"Expected the overseeing teammate to reject its dormant parent team as outside its management scope.",
		);
		await assert.rejects(
			() => overseer.execute("team_add_teammates", { startIdle: true, team: "top-main-session-parent-team", teammates: [{ name: "intruder", systemPrompt: "Wait.", model: "fake/fake-model" }] }),
			/^Error: Unknown team: "top-main-session-parent-team"/,
			"Expected the overseeing teammate to see a dormant team outside its management scope as unknown, not as resumable.",
		);
		await overseer.execute("team_shutdown", { team: "owned-team" });
		await assert.rejects(
			() => overseer.execute("team_add_teammates", { startIdle: true, team: "owned-team", teammates: [{ name: "late", systemPrompt: "Wait.", model: "fake/fake-model" }] }),
			/^Error: Team "owned-team" \(team ID: lead-session-owned-team\) is stopped\. Resume it with team_resume/,
			"Expected the overseeing teammate to see its own dormant team as stopped.",
		);
	} finally {
		for (const host of hosts.reverse()) await host.shutdown();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team_shutdown waits for every RPC runtime before releasing ownership", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-shutdown-wait-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", {
			teamName: "slow-shutdown-team",
			startIdle: true, commonPrompt: "Wait for process exit.",
			teammates: [{ name: "slow-stop", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		});
		await host.execute("team_shutdown", { team: "slow-shutdown-team" });
		const exitsPath = path.join(temporaryDirectory, "exits.jsonl");
		assert.equal(fs.existsSync(exitsPath), true, "Expected team_shutdown to return only after the RPC child exited.");
	} finally {
		await host?.shutdown();
		await new Promise((resolve) => setTimeout(resolve, 200));
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team_shutdown gives an overseeing teammate time to stop its own teams", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-recursive-shutdown-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", {
			teamName: "recursive-shutdown-team",
			startIdle: true, commonPrompt: "Allow descendant shutdown.",
			teammates: [{
				name: "recursive-slow-stop",
				systemPrompt: "Stop descendants before exiting.",
				model: "fake/fake-model",
				thinking: "low",
				canManageOwnTeams: true,
			}],
		});
		const descendantReadyPath = path.join(temporaryDirectory, "descendant-ready");
		const readinessDeadline = Date.now() + 5_000;
		while (!fs.existsSync(descendantReadyPath) && Date.now() < readinessDeadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(fs.existsSync(descendantReadyPath), true, "Expected the overseeing teammate to finish spawning its descendant team.");
		await host.execute("team_shutdown", { team: "recursive-shutdown-team" });
		const exitsPath = path.join(temporaryDirectory, "exits.jsonl");
		assert.equal(
			fs.existsSync(exitsPath),
			true,
			"Expected the overseeing teammate to finish recursive cleanup before team_shutdown returned.",
		);
		const exits = fs.readFileSync(exitsPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as JsonRecord);
		assert.deepEqual(
			exits.map((exit) => exit.member).sort(),
			["recursive-descendant", "recursive-slow-stop"],
			"Expected recursive shutdown to stop the descendant before the overseeing teammate exited.",
		);
		const listed = await host.execute("team_list", { includeDormantTeams: true });
		const descendantTeam = (listed.details?.teams as JsonRecord[] | undefined)?.find(
			(team) => team.teamId === "recursive-slow-stop-1-descendant-team",
		);
		assert.deepEqual(
			{
				state: descendantTeam?.state,
				leaseState: descendantTeam?.leaseState,
				memberLive: (descendantTeam?.teammates as JsonRecord[] | undefined)?.[0]?.live,
			},
			{ state: "dormant", leaseState: "unclaimed", memberLive: false },
			`Expected recursive shutdown to leave the descendant attachment dormant and unclaimed. Got: ${JSON.stringify(descendantTeam)}`,
		);
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team_add_teammates accepts a team name and grows the owned running team", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-add-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);

	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "growing-team";
		const teamId = `origin-main-session-id-${teamName}`;
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", {
			teamName: teamName,
			startIdle: true, commonPrompt: "Add public-interface test.",
			teammates: [{ name: "original", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		});

		const invocationCountBeforeRejectedAdds = readFakePiInvocations(temporaryDirectory).length;
		await assert.rejects(
			() =>
				host!.execute("team_add_teammates", { startIdle: true,
					team: teamId,
					teammates: [
						{ name: "duplicate", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
						{ name: " duplicate ", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
					],
				}),
			/duplicate teammate name/i,
			"Expected team_add_teammates to reject duplicate names within one request before starting a session.",
		);
		await assert.rejects(
			() =>
				host!.execute("team_add_teammates", { startIdle: true,
					team: teamId,
					teammates: [{ name: "original", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
				}),
			/already.*team|duplicate teammate name/i,
			"Expected team_add_teammates to reject a name already present in the team.",
		);
		await assert.rejects(
			() =>
				host!.execute("team_add_teammates", { startIdle: true,
					team: teamId,
					teammates: [{ name: "main", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
				}),
			/"main" is reserved/i,
			"Expected team_add_teammates to reject the reserved main name.",
		);
		assert.equal(
			readFakePiInvocations(temporaryDirectory).length,
			invocationCountBeforeRejectedAdds,
			"Expected rejected additions to start no Pi sessions.",
		);

		const addResult = await host.execute("team_add_teammates", { startIdle: true,
			team: teamName,
			teammates: [
				{ name: "security", systemPrompt: "Review security.", model: "fake/fake-model", thinking: "high" },
				{ name: "operations", systemPrompt: "Review operations.", model: "fake/fake-model", thinking: "medium" },
			],
		});
		assert.deepEqual(
			(addResult.details?.teammates as JsonRecord[] | undefined)?.map((member) => member.name),
			["original", "security", "operations"],
			`Expected team_add_teammates to return the complete roster. Got: ${JSON.stringify(addResult.details)}`,
		);

		const invocations = readFakePiInvocations(temporaryDirectory);
		for (const memberName of ["security", "operations"]) {
			const invocation = invocations.find((candidate) => candidate.member === memberName);
			assert.deepEqual(
				invocation?.args.slice(0, 2),
				["--mode", "rpc"],
				`Expected ${memberName} to start as a new RPC Pi session. Got: ${JSON.stringify(invocation)}`,
			);
			assert.equal(
				invocation?.args.includes("--session"),
				false,
				`Expected ${memberName} to start a new session instead of attaching an existing session. Got: ${JSON.stringify(invocation)}`,
			);
		}

		const listed = await host.execute("team_list", { includeDormantTeams: true });
		assert.deepEqual(
			(listedTeam(listed, teamId)?.teammates as JsonRecord[] | undefined)?.map((member) => member.name),
			["original", "security", "operations"],
			`Expected team_list to expose the persisted expanded roster. Got: ${JSON.stringify(listed.details)}`,
		);
		for (const memberName of ["security", "operations"]) {
			const member = listedMember(listed, teamId, memberName);
			assert.equal(typeof member?.teammateId, "string", `Expected ${memberName} to have a persisted session ID. Got: ${JSON.stringify(member)}`);
			assert.equal(typeof member?.sessionFile, "string", `Expected ${memberName} to have a persisted session file. Got: ${JSON.stringify(member)}`);
		}

		assert.deepEqual(readFakePiTurns(temporaryDirectory), [], "Expected team_add_teammates to leave the original teammate asleep.");
		await host.execute("team_send_message", { targets: ["original", "security", "operations"],
			message: "Report the current roster.",
		});
		const turns = await waitForFakePiTurns(temporaryDirectory, 3);
		for (const memberName of ["original", "security", "operations"]) {
			const turn = turns.find((candidate) => candidate.member === memberName);
			assert.ok(turn, `Expected a delivery to ${memberName}.`);
			const currentStatus = JSON.parse(turn.message.split("Current team status:\n")[1]) as JsonRecord;
			assert.deepEqual(Object.keys(currentStatus).sort(), ["main", "operations", "original", "security"], `Expected ${memberName}'s next message to contain the current roster without a system-prompt rewrite.`);
		}

		await host.execute("team_shutdown", { team: teamName });
		const invocationCountAfterShutdown = readFakePiInvocations(temporaryDirectory).length;
		for (const team of [teamName, teamId]) {
			await assert.rejects(
				() =>
					host!.execute("team_add_teammates", { startIdle: true,
						team,
						teammates: [{ name: "too-late", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
					}),
				(error: Error) => error.message === `Team "${teamName}" (team ID: ${teamId}) is stopped. Resume it with team_resume before adding teammates.`,
				`Expected team_add_teammates to report the known dormant team ${JSON.stringify(team)} as stopped and requiring team_resume.`,
			);
		}
		assert.equal(readFakePiInvocations(temporaryDirectory).length, invocationCountAfterShutdown, "Expected a stopped-team rejection to start no Pi sessions.");
		assert.equal(listedTeam(await host.execute("team_list", { includeDormantTeams: true }), teamId)?.state, "dormant", "Expected a stopped-team rejection not to resume the team.");
		await assert.rejects(
			() =>
				host!.execute("team_add_teammates", { startIdle: true,
					team: "never-created",
					teammates: [{ name: "too-late", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
				}),
			/^Error: Unknown team: "never-created"\. Available owned team IDs by name: \{\}\./,
			"Expected team_add_teammates to keep the unknown-team error for a name with no current-project team.",
		);
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("a teammate that is still starting does not turn accepted messages to an existing teammate into failures", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-add-sibling-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;
	let addition: Promise<ToolResult> | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "add-sibling-team";
		const teamId = `origin-main-session-id-${teamName}`;
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", {
			teamName,
			startIdle: true, commonPrompt: "Keep working while the team grows.",
			teammates: [{ name: "original", systemPrompt: "Work.", model: "fake/fake-model", thinking: "low" }],
		});

		addition = host.execute("team_add_teammates", { team: teamName, startIdle: true, teammates: [{ name: "gated-start", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }] });
		await waitForFakePiInvocation(temporaryDirectory, "gated-start");

		await host.execute("team_send_message", { targets: ["original"], message: "First instruction." });
		await host.execute("team_send_message", { targets: ["original"], message: "Second instruction." });
		const settledEntries = async (): Promise<JsonRecord[]> => {
			const settleDeadline = Date.now() + 3_000;
			while (Date.now() < settleDeadline) {
				const entries = (await host!.execute("team_log", { targets: ["original"], limit: 100 })).details?.entries as JsonRecord[];
				if (entries.filter((entry) => entry.kind === "ack").length >= 2 || entries.some((entry) => entry.kind === "error")) return entries;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error("Expected both deliveries to original to settle.");
		};
		const entries = await settledEntries();
		await new Promise((resolve) => setTimeout(resolve, 50));

		assert.deepEqual(
			readFakePiTurns(temporaryDirectory).filter((turn) => turn.member === "original").map((turn) => turn.message.split("\n")[1]),
			["First instruction.", "Second instruction."],
			"Expected the existing teammate to accept and act on both instructions.",
		);
		assert.deepEqual(
			entries.filter((entry) => entry.kind === "error").map((entry) => entry.summary),
			[],
			"Expected no delivery or lifecycle error for the existing teammate while its sibling starts.",
		);
		assert.deepEqual(
			host.mainMessages.filter((message) => message.startsWith("Message delivery failed")),
			[],
			"Expected main to receive no delivery-failure notification for accepted messages.",
		);
		const statuses = (await host.execute("team_status", {})).details?.teams as Array<{ status: Record<string, { word: string }> }>;
		assert.notEqual(statuses[0]?.status.original?.word, "error", `Expected the existing teammate's status to stay healthy. Got: ${JSON.stringify(statuses)}`);

		fs.writeFileSync(path.join(temporaryDirectory, "gated-start.open"), "1");
		await addition;
		const listed = await host.execute("team_list", { includeDormantTeams: true });
		assert.equal(typeof listedMember(listed, teamId, "gated-start")?.teammateId, "string", `Expected the added teammate to persist once registered. Got: ${JSON.stringify(listed.details)}`);
	} finally {
		fs.writeFileSync(path.join(temporaryDirectory, "gated-start.open"), "1");
		await addition?.catch(() => undefined);
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("a failed addition leaves no rolled-back teammate in the manifest after a sibling was persisted", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-add-rollback-persist-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "add-rollback-persist-team";
		const teamId = `origin-main-session-id-${teamName}`;
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", {
			teamName,
			startIdle: true, commonPrompt: "Keep working while an addition fails.",
			teammates: [{ name: "original", systemPrompt: "Work.", model: "fake/fake-model", thinking: "low" }],
		});

		const addition = host.execute("team_add_teammates", { team: teamName, startIdle: true, teammates: [
			{ name: "added-ok", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
			{ name: "gated-fail", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
		] });
		const additionOutcome = addition.then(() => "fulfilled", (error: Error) => error.message);
		await waitForFakePiInvocation(temporaryDirectory, "gated-fail");
		// A delivery persists the manifest while added-ok is registered and gated-fail is still starting.
		await host.execute("team_send_message", { targets: ["original"], message: "Persist while the addition starts." });
		await waitForFakePiTurns(temporaryDirectory, 1);
		fs.writeFileSync(path.join(temporaryDirectory, "gated-fail.open"), "1");
		assert.match(await additionOutcome, /gated-fail exited/, "Expected the failed readiness handshake to reject the addition.");

		const listed = await host.execute("team_list", { includeDormantTeams: true });
		assert.deepEqual(
			(listedTeam(listed, teamId)?.teammates as JsonRecord[] | undefined)?.map((member) => member.name),
			["original"],
			`Expected the manifest to drop every rolled-back addition. Got: ${JSON.stringify(listed.details)}`,
		);
		const resumed = await host.execute("team_resume", { team: teamName, startIdle: true });
		assert.deepEqual(
			(resumed.details?.teammates as JsonRecord[] | undefined)?.map((member) => member.name),
			["original"],
			`Expected team_resume to report only the original teammate. Got: ${JSON.stringify(resumed.details)}`,
		);
	} finally {
		fs.writeFileSync(path.join(temporaryDirectory, "gated-fail.open"), "1");
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team_shutdown during a pending addition stops the team and leaves it dormant", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-shutdown-pending-add-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "shutdown-pending-add-team";
		const teamId = `origin-main-session-id-${teamName}`;
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", {
			teamName,
			startIdle: true, commonPrompt: "Stop while the team grows.",
			teammates: [{ name: "original", systemPrompt: "Work.", model: "fake/fake-model", thinking: "low" }],
		});

		const addition = host.execute("team_add_teammates", { team: teamName, startIdle: true, teammates: [{ name: "gated-start", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }] });
		const additionOutcome = addition.then(() => "fulfilled", (error: Error) => error.message);
		await waitForFakePiInvocation(temporaryDirectory, "gated-start");

		const stopped = await host.execute("team_shutdown", { team: teamName });
		assert.equal(stopped.details?.stopped, true, `Expected team_shutdown to report the stopped team. Got: ${JSON.stringify(stopped.details)}`);
		assert.notEqual(await additionOutcome, "fulfilled", "Expected the interrupted addition not to report success.");
		const team = listedTeam(await host.execute("team_list", { includeDormantTeams: true }), teamId);
		assert.deepEqual(
			{ state: team?.state, leaseState: team?.leaseState, teammates: (team?.teammates as JsonRecord[] | undefined)?.map((member) => member.name) },
			{ state: "dormant", leaseState: "unclaimed", teammates: ["original"] },
			`Expected a dormant manifest with only registered teammates. Got: ${JSON.stringify(team)}`,
		);
	} finally {
		fs.writeFileSync(path.join(temporaryDirectory, "gated-start.open"), "1");
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

// Serial launches under CPU contention need a per-child budget, plus one share
// for shutdown, delivery and cleanup. The loaded runs took up to 29 seconds total.
const fakePiLaunchBudgetMilliseconds = 7_500;

test("failed team_add_teammates waits for only its newly started processes to exit", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-add-rollback-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "add-rollback-team";
		const teamId = `origin-main-session-id-${teamName}`;
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", {
			teamName: teamName,
			startIdle: true, commonPrompt: "Rollback only the new teammates.",
			teammates: [{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		});

		await assert.rejects(
			() => host!.execute("team_add_teammates", { startIdle: true,
				team: teamId,
				teammates: [
					{ name: "slow-stop", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
					{ name: "add-fails", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
				],
			}),
			/add-fails exited/,
			"Expected the later teammate's failed readiness handshake to reject team_add.",
		);
		const exitsPath = path.join(temporaryDirectory, "exits.jsonl");
		assert.equal(
			fs.existsSync(exitsPath),
			true,
			"Expected team_add_teammates rollback to return only after the newly started slow process exited.",
		);
		const listed = await host.execute("team_list", { includeDormantTeams: true });
		assert.deepEqual(
			(listedTeam(listed, teamId)?.teammates as JsonRecord[] | undefined)?.map((member) => member.name),
			["persisted"],
			`Expected rollback to remove only the requested additions. Got: ${JSON.stringify(listed.details)}`,
		);
		await host.execute("team_send_message", { targets: ["persisted"], message: "Confirm that you remained live." });
		const turns = await waitForFakePiTurns(temporaryDirectory, 1);
		assert.equal(turns[0]?.member, "persisted", `Expected the existing teammate to remain reachable. Got: ${JSON.stringify(turns)}`);
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
}, (3 + 1) * fakePiLaunchBudgetMilliseconds);

test("a later same-project session resumes selected and all stopped teammates without losing session identity", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-resume-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);

	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	const hosts: ExtensionHost[] = [];

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "resume-team";
		const teamId = `origin-main-session-id-${teamName}`;
		const originHost = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		hosts.push(originHost);
		await originHost.start();
		await originHost.execute("team_spawn", {
			teamName: teamName,
			startIdle: true, commonPrompt: "Resume public-interface test.",
			teammates: [
				{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low", canManageOwnTeams: true },
				{ name: "untouched", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
			],
		});
		await originHost.execute("team_shutdown", { team: teamName });

		const resumingHost = new ExtensionHost(teamExtension, makeContext("resuming-main-session-id", projectDirectory));
		hosts.push(resumingHost);
		await resumingHost.start();
		const dormantList = await resumingHost.execute("team_list", { includeDormantTeams: true });
		const persistedBeforeResume = listedMember(dormantList, teamId, "persisted");
		const untouchedBeforeResume = listedMember(dormantList, teamId, "untouched");
		assert.equal(
			persistedBeforeResume?.sessionFile,
			path.join(temporaryDirectory, "sessions", "persisted-1.jsonl"),
			`Expected team_list to expose the persisted member session file. Got: ${JSON.stringify(dormantList.details)}`,
		);
		assert.equal(
			untouchedBeforeResume?.sessionFile,
			path.join(temporaryDirectory, "sessions", "untouched-1.jsonl"),
			`Expected team_list to expose the untouched member provisional session file. Got: ${JSON.stringify(dormantList.details)}`,
		);

		const selectedResume = await resumingHost.execute("team_resume", { startIdle: true, team: teamName, teammates: [String(persistedBeforeResume?.teammateId)] });
		assert.deepEqual(
			(selectedResume.details?.teammates as JsonRecord[] | undefined)?.map(({ name, live, active, contextRestored }) => ({ name, live, active, contextRestored })),
			[{ name: "persisted", live: true, active: false, contextRestored: true }, { name: "untouched", live: false, active: false, contextRestored: undefined }],
			`Expected selective resume by Pi session ID to return the complete roster and restore only persisted. Got: ${JSON.stringify(selectedResume.details)}`,
		);
		const persistedResumeInvocation = readFakePiInvocations(temporaryDirectory).filter((invocation) => invocation.member === "persisted").at(-1);
		assert.deepEqual(
			persistedResumeInvocation?.args.slice(0, 3),
			["--mode", "rpc", "--session"],
			`Expected resumed teammates to use RPC with their session file. Got: ${JSON.stringify(persistedResumeInvocation)}`,
		);
		assert.equal(
			persistedResumeInvocation?.args[3],
			persistedBeforeResume?.sessionFile,
			`Expected resume to pass the exact reported session file. Got: ${JSON.stringify(persistedResumeInvocation)}`,
		);
		assert.equal(
			persistedResumeInvocation?.args.includes("--model"),
			false,
			`Expected persisted session state to choose its restored model. Got: ${JSON.stringify(persistedResumeInvocation)}`,
		);
		assert.equal(
			persistedResumeInvocation?.canManageOwnTeams,
			true,
			`Expected resume to restore recursive-team oversight. Got: ${JSON.stringify(persistedResumeInvocation)}`,
		);

		const competingHost = new ExtensionHost(teamExtension, makeContext("competing-main-session-id", projectDirectory));
		hosts.push(competingHost);
		await competingHost.start();
		await assert.rejects(
			() => competingHost.execute("team_resume", { startIdle: true, team: teamId }),
			/already owned/i,
			"Expected the live team lease to reject concurrent ownership.",
		);

		const defaultResume = await resumingHost.execute("team_resume", { startIdle: true, team: teamId });
		assert.deepEqual(
			(defaultResume.details?.teammates as JsonRecord[] | undefined)?.map(({ name, live, active, contextRestored }) => ({ name, live, active, contextRestored })),
			[{ name: "persisted", live: true, active: false, contextRestored: undefined }, { name: "untouched", live: true, active: false, contextRestored: false }],
			`Expected default resume to preserve the full roster and report the empty restart. Got: ${JSON.stringify(defaultResume.details)}`,
		);
		const untouchedEmptyRestart = readFakePiInvocations(temporaryDirectory).filter((invocation) => invocation.member === "untouched").at(-1);
		assert.equal(
			untouchedEmptyRestart?.args.includes("--session"),
			false,
			`Expected a never-materialized teammate to restart empty. Got: ${JSON.stringify(untouchedEmptyRestart)}`,
		);
		const activeList = await resumingHost.execute("team_list", { includeDormantTeams: true });
		const untouchedAfterResume = listedMember(activeList, teamId, "untouched");
		assert.equal(
			untouchedAfterResume?.sessionFile,
			path.join(temporaryDirectory, "sessions", "untouched-2.jsonl"),
			`Expected empty restart to replace the provisional identity. Got: ${JSON.stringify(activeList.details)}`,
		);
		await resumingHost.execute("team_shutdown", { team: teamName });

		const verificationHost = new ExtensionHost(teamExtension, makeContext("verification-main-session-id", projectDirectory));
		hosts.push(verificationHost);
		await verificationHost.start();
		await verificationHost.execute("team_resume", { startIdle: true, team: teamId, teammates: ["untouched"] });
		const untouchedPersistedResume = readFakePiInvocations(temporaryDirectory).filter((invocation) => invocation.member === "untouched").at(-1);
		assert.equal(
			untouchedPersistedResume?.args[untouchedPersistedResume.args.indexOf("--session") + 1],
			untouchedAfterResume?.sessionFile,
			`Expected later resume to use the replacement session identity. Got: ${JSON.stringify(untouchedPersistedResume)}`,
		);
		await verificationHost.execute("team_shutdown", { team: teamName });

		fs.rmSync(String(persistedBeforeResume?.sessionFile));
		const missingHistoryHost = new ExtensionHost(teamExtension, makeContext("missing-history-main-session-id", projectDirectory));
		hosts.push(missingHistoryHost);
		await missingHistoryHost.start();
		await assert.rejects(
			() => missingHistoryHost.execute("team_resume", { startIdle: true, team: teamId, teammates: ["persisted"] }),
			/materialized session file.*missing/i,
			"Expected resume to fail instead of replacing known conversation history.",
		);
	} finally {
		for (const host of hosts.reverse()) await host.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
}, (5 + 1) * fakePiLaunchBudgetMilliseconds);

test("a failed selective resume leaves members that were already running alive", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-selective-resume-rollback-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	const hosts: ExtensionHost[] = [];

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "selective-resume-rollback-team";
		const teamId = `origin-main-session-id-${teamName}`;
		const originHost = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		hosts.push(originHost);
		await originHost.start();
		await originHost.execute("team_spawn", {
			teamName: teamName,
			startIdle: true, commonPrompt: "Keep existing runtimes alive after a failed selective resume.",
			teammates: [
				{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
				{ name: "resume-fails", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
			],
		});
		await originHost.execute("team_shutdown", { team: teamId });

		const resumingHost = new ExtensionHost(teamExtension, makeContext("resuming-main-session-id", projectDirectory));
		hosts.push(resumingHost);
		await resumingHost.start();
		await resumingHost.execute("team_resume", { startIdle: true, team: teamId, teammates: ["persisted"] });
		await assert.rejects(
			() => resumingHost.execute("team_resume", { startIdle: true, team: teamId, teammates: ["resume-fails"] }),
			/resume-fails exited/,
			"Expected the selected teammate's failed readiness handshake to reject resume.",
		);

		await resumingHost.execute("team_send_message", { targets: ["persisted"],
			message: "Confirm that your existing runtime survived.",
		});
		const turns = await waitForFakePiTurns(temporaryDirectory, 1);
		assert.equal(
			turns[0]?.member,
			"persisted",
			`Expected the already-running teammate to remain reachable. Got: ${JSON.stringify(turns)}`,
		);
	} finally {
		for (const host of hosts.reverse()) await host.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
}, (4 + 1) * fakePiLaunchBudgetMilliseconds);

test("team_list reports the live lease and exact dormant expiry", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-list-lifecycle-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const initialTime = new Date("2026-01-01T00:00:00.000Z");
	setSystemTime(initialTime);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "listed-lifecycle-team";
		const teamId = `origin-main-session-id-${teamName}`;
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", { teamName: teamName, startIdle: true, commonPrompt: "List lifecycle.", teammates: [] });
		const activeTeam = listedTeam(await host.execute("team_list", { includeDormantTeams: true }), teamId);
		assert.deepEqual(
			{ state: activeTeam?.state, leaseState: activeTeam?.leaseState, expiresAt: activeTeam?.expiresAt },
			{ state: "active", leaseState: "claimed", expiresAt: undefined },
			`Expected team_list to expose active ownership without an expiry. Got: ${JSON.stringify(activeTeam)}`,
		);

		await host.execute("team_shutdown", { team: teamName });
		const dormantTeam = listedTeam(await host.execute("team_list", { includeDormantTeams: true }), teamId);
		assert.deepEqual(
			{ state: dormantTeam?.state, leaseState: dormantTeam?.leaseState, expiresAt: dormantTeam?.expiresAt },
			{ state: "dormant", leaseState: "unclaimed", expiresAt: "2026-01-31T00:00:00.000Z" },
			`Expected team_list to expose released ownership and the 30-day expiry. Got: ${JSON.stringify(dormantTeam)}`,
		);
	} finally {
		setSystemTime();
		await host?.shutdown();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team_list reports each member's live runtime state", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-list-member-state-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	const hosts: ExtensionHost[] = [];

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "listed-member-state-team";
		const teamId = `origin-main-session-id-${teamName}`;
		const originHost = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		hosts.push(originHost);
		await originHost.start();
		await originHost.execute("team_spawn", {
			teamName: teamName,
			startIdle: true, commonPrompt: "Expose live runtime state.",
			teammates: [
				{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
				{ name: "untouched", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
			],
		});
		const activeList = await originHost.execute("team_list", { includeDormantTeams: true });
		assert.deepEqual(
			["persisted", "untouched"].map((name) => ({ name, live: listedMember(activeList, teamId, name)?.live })),
			[{ name: "persisted", live: true }, { name: "untouched", live: true }],
			`Expected spawned members to report live runtimes. Got: ${JSON.stringify(activeList.details)}`,
		);
		await originHost.execute("team_shutdown", { team: teamId });
		const dormantList = await originHost.execute("team_list", { includeDormantTeams: true });
		assert.deepEqual(
			["persisted", "untouched"].map((name) => ({ name, live: listedMember(dormantList, teamId, name)?.live })),
			[{ name: "persisted", live: false }, { name: "untouched", live: false }],
			`Expected shut-down members to report no live runtime. Got: ${JSON.stringify(dormantList.details)}`,
		);

		const resumingHost = new ExtensionHost(teamExtension, makeContext("resuming-main-session-id", projectDirectory));
		hosts.push(resumingHost);
		await resumingHost.start();
		await resumingHost.execute("team_resume", { startIdle: true, team: teamId, teammates: ["persisted"] });
		const selectiveList = await resumingHost.execute("team_list", { includeDormantTeams: true });
		assert.deepEqual(
			["persisted", "untouched"].map((name) => ({ name, live: listedMember(selectiveList, teamId, name)?.live })),
			[{ name: "persisted", live: true }, { name: "untouched", live: false }],
			`Expected selective resume to report only its running member as live. Got: ${JSON.stringify(selectiveList.details)}`,
		);
	} finally {
		for (const host of hosts.reverse()) await host.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
}, (3 + 1) * fakePiLaunchBudgetMilliseconds);

/** Main runs team "durable" with an idle teammate and a working one, and has stopped team "parked" on purpose. Both durable teammates have saved conversations. */
async function startDurableTeams(host: ExtensionHost, root: string): Promise<{ idlerFile: string; workerFile: string }> {
	await host.execute("team_spawn", { teamName: "durable", startIdle: true, commonPrompt: "Work.", teammates: [{ name: "idler", systemPrompt: "Wait.", model: "fake/fake-model" }, { name: "worker", systemPrompt: "Work.", model: "fake/fake-model" }] });
	await host.execute("team_spawn", { teamName: "parked", startIdle: true, commonPrompt: "Wait.", teammates: [{ name: "parker", systemPrompt: "Wait.", model: "fake/fake-model" }] });
	await host.execute("team_shutdown", { team: "parked" });
	const sessionFile = (member: string) => readFakePiInvocations(root).find((invocation) => invocation.member === member)!.sessionFile;
	for (const member of ["idler", "worker"]) fs.writeFileSync(sessionFile(member), `${JSON.stringify({ type: "session" })}\n`);
	await host.execute("team_send_message", { targets: ["worker"], message: "Work." });
	await waitForFakePiTurns(root, 1);
	const deadline = Date.now() + 3_000;
	while (listedMember(await host.execute("team_list", {}), "main-restart-durable", "worker")?.active !== true) {
		if (Date.now() > deadline) throw new Error("Expected main to see the worker's run start.");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return { idlerFile: sessionFile("idler"), workerFile: sessionFile("worker") };
}

/** A temporary registry and fake Pi, and the hosts a test starts, all removed afterwards. */
async function withDurableRegistry(body: (root: string, projectDirectory: string, teamExtension: TeamExtension, hosts: ExtensionHost[]) => Promise<void>): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-durable-"));
	const agentDirectory = path.join(root, "agent");
	const projectDirectory = path.join(root, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(root);
	const hosts: ExtensionHost[] = [];
	try {
		const { default: teamExtension } = await import("../index.ts");
		await body(root, projectDirectory, teamExtension, hosts);
	} finally {
		for (const host of hosts.reverse()) await host.shutdown("new");
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(root, { recursive: true, force: true });
	}
}

const reattachedIntroduction = "Simple Team reattached the teammates that were running when your session last stopped. They resumed idle, and nothing was sent to them.";

for (const [shutdownReason, startReason] of [["quit", "startup"], ["reload", "reload"]] as const) {
	test(`after main's ${shutdownReason}, its ${startReason} reattaches the teammates it ran idle, sends them nothing, and tells main once`, async () => {
		await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
			const first = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
			await first.start();
			const { idlerFile, workerFile } = await startDurableTeams(first, root);
			await first.shutdown(shutdownReason);
			const invocationsBefore = readFakePiInvocations(root).length;

			const second = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
			hosts.push(second);
			await second.start(startReason);
			assert.deepEqual(readFakePiInvocations(root).slice(invocationsBefore).map((invocation) => [invocation.member, invocation.args.slice(0, 4)]), [
				["idler", ["--mode", "rpc", "--session", idlerFile]],
				["worker", ["--mode", "rpc", "--session", workerFile]],
			], "Only the teammates that were running restart, in their own conversations; the team stopped on purpose stays stopped.");
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.equal(readFakePiTurns(root).length, 1, "Reattaching starts no turn.");
			assert.equal((await second.execute("team_log", { kind: ["send"] })).details?.returned, 0, "Reattaching delivers no startup prompt.");
			const listed = await second.execute("team_list", { includeDormantTeams: true });
			assert.deepEqual((listedTeam(listed, "main-restart-durable")?.teammates as JsonRecord[]).map(({ name, live, active }) => ({ name, live, active })), [
				{ name: "idler", live: true, active: false },
				{ name: "worker", live: true, active: false },
			]);
			assert.equal(listedTeam(listed, "main-restart-parked")?.state, "dormant");
			assert.deepEqual(second.mainMessageRecords, [{
				customType: "pi-simple-team-reattached",
				display: true,
				options: { deliverAs: "nextTurn" },
				content: `${reattachedIntroduction}\nTeam "durable" (team ID: main-restart-durable): idler, worker.\n\nThese were working when your session stopped: worker (team "durable"). Message each one to continue.`,
			}]);
		});
	}, (5 + 1) * fakePiLaunchBudgetMilliseconds);
}

test("main resumes a team of another project, which runs there and comes back when main restarts, unless main stopped it on purpose", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const origin = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		await origin.start();
		await startDurableTeams(origin, root);
		await origin.shutdown("new");
		const elsewhere = path.join(root, "elsewhere");
		fs.mkdirSync(elsewhere);
		const successor = new ExtensionHost(teamExtension, makeContext("successor", elsewhere));
		await successor.start();
		await assert.rejects(successor.execute("team_resume", { team: "durable", startIdle: true }), { message: `Unknown team "durable" in project ${JSON.stringify(fs.realpathSync(elsewhere))}. Call team_list with the same projectDirectory and includeDormantTeams: true, then pass a listed teamId or unique teamName in the team parameter.` });
		const resumed = await successor.execute("team_resume", { team: "durable", projectDirectory, startIdle: true });
		assert.deepEqual((resumed.details?.teammates as JsonRecord[]).map(({ name, live }) => ({ name, live })), [{ name: "idler", live: true }, { name: "worker", live: true }]);
		await successor.shutdown("quit");

		const restarted = new ExtensionHost(teamExtension, makeContext("successor", elsewhere));
		hosts.push(restarted);
		await restarted.start();
		assert.deepEqual(restarted.mainMessages, [`${reattachedIntroduction}\nTeam "durable" (team ID: main-restart-durable): idler, worker.`]);
		assert.deepEqual(readFakePiInvocations(root).slice(-4).map(({ cwd }) => cwd), Array(4).fill(fs.realpathSync(projectDirectory)), "Its teammates keep working in their own project.");
		await restarted.execute("team_shutdown", { team: "durable" });
		await restarted.shutdown("quit");
		const invocationsBefore = readFakePiInvocations(root).length;

		const last = new ExtensionHost(teamExtension, makeContext("successor", elsewhere));
		hosts.push(last);
		await last.start();
		assert.deepEqual([readFakePiInvocations(root).length, last.mainMessages], [invocationsBefore, []]);
	});
}, (7 + 1) * fakePiLaunchBudgetMilliseconds);

test("main starts and says why when the project folder of a team it ran is gone, and still brings back its other team", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const origin = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		await origin.start();
		await startDurableTeams(origin, root);
		await origin.shutdown("new");
		const elsewhere = path.join(root, "elsewhere");
		fs.mkdirSync(elsewhere);
		const successor = new ExtensionHost(teamExtension, makeContext("successor", elsewhere));
		await successor.start();
		await successor.execute("team_resume", { team: "durable", projectDirectory, startIdle: true });
		await successor.execute("team_spawn", { teamName: "local", startIdle: true, commonPrompt: "Wait.", teammates: [{ name: "neighbour", systemPrompt: "Wait.", model: "fake/fake-model" }] });
		await successor.shutdown("quit");
		const gone = fs.realpathSync(projectDirectory);
		fs.rmSync(projectDirectory, { recursive: true });

		const restarted = new ExtensionHost(teamExtension, makeContext("successor", elsewhere));
		hosts.push(restarted);
		await restarted.start();
		assert.deepEqual(restarted.mainMessages, [`${reattachedIntroduction}\nTeam "local" (team ID: successor-local): neighbour.\n\nCould not reattach team "durable" (team ID: main-restart-durable): ENOENT: no such file or directory, access '${gone}'. Inspect the blocking state before resuming.`]);
	});
}, (7 + 1) * fakePiLaunchBudgetMilliseconds);

test("after main's process dies without shutting down, its next start reattaches the teammates that were running, except Herdr pane teammates", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const first = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		hosts.push(first);
		await first.start();
		const { workerFile } = await startDurableTeams(first, root);
		const registryPrefix = path.join(root, "agent", "pi-simple-team", "teams-v2", encodeURIComponent("main-restart-durable"));
		const liveManifest = JSON.parse(fs.readFileSync(`${registryPrefix}.json`, "utf8")) as { members: JsonRecord[] };
		const liveLease = JSON.parse(fs.readFileSync(`${registryPrefix}.lease`, "utf8")) as JsonRecord;
		// The teammates' processes end with main's; the registry keeps what main last recorded, under a lease of a dead process.
		await first.execute("team_shutdown", { team: "durable" });
		const inPane = { ...liveManifest, members: liveManifest.members.map((member) => member.name === "idler" ? { ...member, showOnHerdrPane: true } : member) };
		fs.writeFileSync(`${registryPrefix}.json`, JSON.stringify(inPane));
		fs.writeFileSync(`${registryPrefix}.lease`, JSON.stringify({ ...liveLease, processId: 2_147_483_647 }));
		const invocationsBefore = readFakePiInvocations(root).length;

		const second = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		hosts.push(second);
		await second.start();
		assert.deepEqual(readFakePiInvocations(root).slice(invocationsBefore).map((invocation) => [invocation.member, invocation.args.slice(0, 4)]), [["worker", ["--mode", "rpc", "--session", workerFile]]]);
		assert.equal(readFakePiTurns(root).length, 1, "Reattaching starts no turn.");
		const listed = await second.execute("team_list", {});
		assert.deepEqual((listedTeam(listed, "main-restart-durable")?.teammates as JsonRecord[]).map(({ name, live }) => ({ name, live })), [{ name: "idler", live: false }, { name: "worker", live: true }]);
		assert.deepEqual(second.mainMessages, [
			`${reattachedIntroduction}\nTeam "durable" (team ID: main-restart-durable): worker.\n\nThese were working when your session stopped: worker (team "durable"). Message each one to continue.\n\nNot reattached, because a Herdr pane teammate may still be running in its pane: idler (team "durable"). Check its pane before you use team_resume.`,
		]);
	});
}, (4 + 1) * fakePiLaunchBudgetMilliseconds);

test("team_list calls no teammate live once the process that ran its team is gone", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const owner = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		hosts.push(owner);
		await owner.start();
		await startDurableTeams(owner, root);
		const observer = new ExtensionHost(teamExtension, makeContext("main-observer", projectDirectory));
		hosts.push(observer);
		await observer.start();
		const registryPrefix = path.join(root, "agent", "pi-simple-team", "teams-v2", encodeURIComponent("main-restart-durable"));
		const liveManifest = fs.readFileSync(`${registryPrefix}.json`, "utf8");
		const liveLease = JSON.parse(fs.readFileSync(`${registryPrefix}.lease`, "utf8")) as JsonRecord;
		assert.ok((JSON.parse(liveManifest) as { members: JsonRecord[] }).members.every((member) => member.live), "The saved file must call both teammates live.");
		await owner.execute("team_shutdown", { team: "durable" });
		fs.writeFileSync(`${registryPrefix}.json`, liveManifest);
		fs.writeFileSync(`${registryPrefix}.lease`, JSON.stringify({ ...liveLease, processId: 2_147_483_647 }));
		const listed = await observer.execute("team_list", {});
		assert.deepEqual((listedTeam(listed, "main-restart-durable")?.teammates as JsonRecord[]).map(({ name, live, active }) => ({ name, live, active })), [
			{ name: "idler", live: false, active: false },
			{ name: "worker", live: false, active: false },
		]);
	});
}, (3 + 1) * fakePiLaunchBudgetMilliseconds);

for (const ending of ["quit", "crash"] as const) {
	test(`after a ${ending}, the main that was running a team reattaches it, not the main that created it and stopped it`, async () => {
		await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
			const creator = new ExtensionHost(teamExtension, makeContext("main-creator", projectDirectory));
			hosts.push(creator);
			await creator.start();
			await creator.execute("team_spawn", { teamName: "handed", startIdle: true, commonPrompt: "Wait.", teammates: [{ name: "keeper", systemPrompt: "Wait.", model: "fake/fake-model" }] });
			await creator.execute("team_shutdown", { team: "handed" });
			await creator.shutdown();
			const successor = new ExtensionHost(teamExtension, makeContext("main-successor", projectDirectory));
			await successor.start();
			await successor.execute("team_resume", { team: "handed", startIdle: true });
			const registryPrefix = path.join(root, "agent", "pi-simple-team", "teams-v2", encodeURIComponent("main-creator-handed"));
			if (ending === "quit") await successor.shutdown();
			else {
				const liveManifest = fs.readFileSync(`${registryPrefix}.json`, "utf8");
				const liveLease = JSON.parse(fs.readFileSync(`${registryPrefix}.lease`, "utf8")) as JsonRecord;
				await successor.execute("team_shutdown", { team: "handed" });
				fs.writeFileSync(`${registryPrefix}.json`, liveManifest);
				fs.writeFileSync(`${registryPrefix}.lease`, JSON.stringify({ ...liveLease, processId: 2_147_483_647 }));
			}
			const invocationsBefore = readFakePiInvocations(root).length;

			const creatorAgain = new ExtensionHost(teamExtension, makeContext("main-creator", projectDirectory));
			hosts.push(creatorAgain);
			await creatorAgain.start();
			assert.equal(readFakePiInvocations(root).length, invocationsBefore, "The creator stopped the team on purpose, so its restart revives nothing.");
			assert.deepEqual(creatorAgain.mainMessages, []);

			const successorAgain = new ExtensionHost(teamExtension, makeContext("main-successor", projectDirectory));
			hosts.push(successorAgain);
			await successorAgain.start();
			assert.deepEqual(readFakePiInvocations(root).slice(invocationsBefore).map((invocation) => invocation.member), ["keeper"], "The main that was running the team gets its teammate back.");
			assert.deepEqual(successorAgain.mainMessages, [`${reattachedIntroduction}\nTeam "handed" (team ID: main-creator-handed): keeper.`]);
		});
	});
}

/** Main runs "recursive-slow-stop", which manages its own team of "recursive-descendant". Both have saved conversations. */
async function startManagedTeam(host: ExtensionHost, root: string): Promise<{ managerFile: string; descendantFile: string }> {
	await host.execute("team_spawn", { teamName: "managed", startIdle: true, commonPrompt: "Manage.", teammates: [{ name: "recursive-slow-stop", systemPrompt: "Manage.", model: "fake/fake-model", canManageOwnTeams: true }] });
	await waitForFile(path.join(root, "descendant-ready"), 1);
	const sessionFile = (member: string) => readFakePiInvocations(root).find((invocation) => invocation.member === member)!.sessionFile;
	for (const member of ["recursive-slow-stop", "recursive-descendant"]) fs.writeFileSync(sessionFile(member), `${JSON.stringify({ type: "session" })}\n`);
	return { managerFile: sessionFile("recursive-slow-stop"), descendantFile: sessionFile("recursive-descendant") };
}

async function waitForFile(file: string, lineCount: number): Promise<string[]> {
	const deadline = Date.now() + 10_000;
	while (true) {
		// A last line without its newline is an append still being written. A file that was only just created is empty.
		const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").slice(0, -1) : [];
		if (lines.length >= lineCount) return lines;
		if (Date.now() > deadline) throw new Error(`Expected ${lineCount} lines in ${path.basename(file)}. Got: ${JSON.stringify(lines)}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

for (const [ending, cutOff] of [["stops in order", false], ["is cut off before it can stop its team", true]] as const) {
	test(`when main restarts and a managing teammate ${ending}, it gets its own team back, and is told as main is (issue 110)`, async () => {
		await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
			const first = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
			await first.start();
			const { managerFile, descendantFile } = await startManagedTeam(first, root);
			const invocationsBefore = readFakePiInvocations(root).length;
			if (cutOff) fs.writeFileSync(path.join(root, "cut-off"), "");
			await first.shutdown("quit");
			fs.rmSync(path.join(root, "cut-off"), { force: true });

			const second = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
			hosts.push(second);
			await second.start();
			const [notice, ...more] = (await waitForFile(path.join(root, "notices.jsonl"), 1)).map((line) => JSON.parse(line) as FakePiTurn);
			assert.deepEqual(readFakePiInvocations(root).slice(invocationsBefore).map((invocation) => [invocation.member, invocation.args.slice(0, 4)]), [
				["recursive-slow-stop", ["--mode", "rpc", "--session", managerFile]],
				["recursive-descendant", ["--mode", "rpc", "--session", descendantFile]],
			], "The managing teammate and its own teammate each continue in their own conversations.");
			assert.deepEqual(notice, { member: "recursive-slow-stop", options: { triggerTurn: false }, message: `${reattachedIntroduction}\nTeam "descendant-team" (team ID: recursive-slow-stop-1-descendant-team): recursive-descendant.` });
			assert.deepEqual(more, [], "The managing teammate is told once.");
			assert.deepEqual(second.mainMessages, [`${reattachedIntroduction}\nTeam "managed" (team ID: main-restart-managed): recursive-slow-stop.`], "Main hears about its own team, as before.");
			assert.equal(listedMember(await second.execute("team_list", {}), "recursive-slow-stop-1-descendant-team", "recursive-descendant")?.live, true);
			assert.equal(readFakePiTurns(root).length, 0, "Reattaching starts no turn.");
		});
	}, (4 + 1) * fakePiLaunchBudgetMilliseconds);
}

test("a team_resume that comes while a restart is still reattaching the team is refused, and the team still comes back", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const gate = path.join(root, "gated-worker.open");
		fs.writeFileSync(gate, "");
		const first = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		await first.start();
		await first.execute("team_spawn", { teamName: "gated", startIdle: true, commonPrompt: "Wait.", teammates: [{ name: "gated-worker", systemPrompt: "Wait.", model: "fake/fake-model" }] });
		await first.shutdown("quit");
		fs.rmSync(gate);
		fs.rmSync(path.join(root, "invocations.jsonl"));

		const second = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		hosts.push(second);
		const started = second.start();
		await waitForFakePiInvocation(root, "gated-worker");
		await assert.rejects(second.execute("team_resume", { team: "gated", startIdle: true }), /Teammate "gated-worker" has a resume in progress\. Retry after it finishes\./);
		fs.writeFileSync(gate, "");
		await started;
		assert.equal(listedMember(await second.execute("team_list", {}), "main-restart-gated", "gated-worker")?.live, true);
		assert.equal(readFakePiInvocations(root).length, 1, "One process per conversation.");
	});
}, (2 + 1) * fakePiLaunchBudgetMilliseconds);

for (const stop of ["main's team_shutdown", "main's quit"] as const) {
	test(`opening a managing teammate's conversation on its own after ${stop} starts none of its teams`, async () => {
		await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
			const first = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
			await first.start();
			await startManagedTeam(first, root);
			if (stop === "main's team_shutdown") await first.execute("team_shutdown", { team: "managed" });
			await first.shutdown("quit");
			const invocationsBefore = readFakePiInvocations(root).length;

			for (const reason of ["startup", "reload"]) {
				const alone = new ExtensionHost(teamExtension, makeContext("recursive-slow-stop-1", projectDirectory));
				await alone.start(reason);
				assert.equal(readFakePiInvocations(root).length, invocationsBefore, `Nobody starts when the conversation is opened (${reason}).`);
				assert.deepEqual(alone.mainMessages, []);
				await alone.shutdown("quit");
			}

			const second = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
			hosts.push(second);
			await second.start();
			if (stop === "main's quit") await waitForFile(path.join(root, "notices.jsonl"), 1);
			assert.deepEqual(readFakePiInvocations(root).slice(invocationsBefore).map((invocation) => invocation.member), stop === "main's quit" ? ["recursive-slow-stop", "recursive-descendant"] : [], "Main's restart still brings back exactly what its own quit stopped.");
		});
	}, (4 + 1) * fakePiLaunchBudgetMilliseconds);
}

test("a team that is resumed by hand while an earlier one is still coming back is not reported as failed", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const gate = path.join(root, "gated-worker.open");
		fs.writeFileSync(gate, "");
		const first = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		await first.start();
		for (const [teamName, name] of [["a-first", "gated-worker"], ["b-second", "idler"]]) await first.execute("team_spawn", { teamName, startIdle: true, commonPrompt: "Wait.", teammates: [{ name, systemPrompt: "Wait.", model: "fake/fake-model" }] });
		await first.shutdown("quit");
		fs.rmSync(gate);
		fs.rmSync(path.join(root, "invocations.jsonl"));

		const second = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		hosts.push(second);
		const started = second.start();
		await waitForFakePiInvocation(root, "gated-worker");
		await second.execute("team_resume", { team: "b-second", startIdle: true });
		fs.writeFileSync(gate, "");
		await started;
		assert.deepEqual(second.mainMessages, [`${reattachedIntroduction}\nTeam "a-first" (team ID: main-restart-a-first): gated-worker.`]);
		assert.deepEqual(readFakePiInvocations(root).map((invocation) => invocation.member), ["gated-worker", "idler"], "One process per conversation.");
	});
}, (4 + 1) * fakePiLaunchBudgetMilliseconds);

for (const cutOff of [false, true]) {
	test(`stopping and resuming a managing teammate on purpose leaves its own team stopped, also after a later restart of main${cutOff ? ", when the stop cut it off" : ""}`, async () => {
		await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
			const first = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
			await first.start();
			await startManagedTeam(first, root);
			if (cutOff) fs.writeFileSync(path.join(root, "cut-off"), "");
			await first.execute("team_shutdown", { team: "managed" });
			fs.rmSync(path.join(root, "cut-off"), { force: true });
			await first.execute("team_resume", { team: "managed", startIdle: true });
			await waitForFile(path.join(root, "started.jsonl"), 3);
			await first.shutdown("quit");
			const second = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
			hosts.push(second);
			await second.start();
			await waitForFile(path.join(root, "started.jsonl"), 4);
			assert.deepEqual(readFakePiInvocations(root).map((invocation) => invocation.member), ["recursive-slow-stop", "recursive-descendant", "recursive-slow-stop", "recursive-slow-stop"], "Only the managing teammate starts again.");
			assert.equal(fs.existsSync(path.join(root, "notices.jsonl")), false, "It is told nothing.");
			assert.equal(listedTeam(await second.execute("team_list", { includeDormantTeams: true }), "recursive-slow-stop-1-descendant-team")?.state, "dormant");
		});
	}, (4 + 1) * fakePiLaunchBudgetMilliseconds);
}

test("switching main's process to another session releases its teams, so a later start reattaches nothing", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const first = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		await first.start();
		await startDurableTeams(first, root);
		await first.shutdown("new");
		const invocationsBefore = readFakePiInvocations(root).length;
		const second = new ExtensionHost(teamExtension, makeContext("main-restart", projectDirectory));
		hosts.push(second);
		await second.start();
		assert.equal(readFakePiInvocations(root).length, invocationsBefore);
		assert.deepEqual(second.mainMessages, []);
		assert.equal(listedTeam(await second.execute("team_list", { includeDormantTeams: true }), "main-restart-durable")?.state, "dormant");
	});
});

test("Team Send and Team Shutdown results carry each involved teammate's last reported context use for their renderers (issue 16)", async () => {
	await withDurableRegistry(async (_root, projectDirectory, teamExtension, hosts) => {
		const host = new ExtensionHost(teamExtension, makeContext("main-context", projectDirectory));
		hosts.push(host);
		await host.start();
		await host.execute("team_spawn", { teamName: "gauged", startIdle: true, commonPrompt: "Wait.", teammates: [{ name: "builder", systemPrompt: "Wait.", model: "fake/fake-model" }, { name: "scout", systemPrompt: "Wait.", model: "fake/fake-model" }] });
		const sent = await host.execute("team_send_message", { targets: ["gauged"], message: "Hello." });
		assert.deepEqual(sent.details?.agentContext, [{ name: "builder", contextPercent: 31.985 }, { name: "scout", contextPercent: 31.985 }]);
		assert.equal(JSON.parse(sent.content[0]!.text).agentContext, undefined, "The readings are for the renderer, not the model.");
		const stopped = await host.execute("team_shutdown", { team: "gauged" });
		assert.deepEqual(stopped.details?.agentContext, [{ name: "builder", contextPercent: 31.985 }, { name: "scout", contextPercent: 31.985 }]);
	});
});

test("main tells every teammate it starts which main session started it, for the teammate's breadcrumb (issue 35)", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const creator = new ExtensionHost(teamExtension, makeContext("main-crumb", projectDirectory));
		hosts.push(creator);
		await creator.start();
		await creator.execute("team_spawn", { teamName: "crumbs", startIdle: true, commonPrompt: "Wait.", teammates: [{ name: "first", systemPrompt: "Wait.", model: "fake/fake-model" }] });
		await creator.execute("team_shutdown", { team: "crumbs" });
		const successor = new ExtensionHost(teamExtension, makeContext("main-successor", projectDirectory));
		hosts.push(successor);
		await successor.start();
		await successor.execute("team_resume", { team: "crumbs", startIdle: true });
		await successor.execute("team_add_teammates", { team: "crumbs", startIdle: true, teammates: [{ name: "second", systemPrompt: "Wait.", model: "fake/fake-model" }] });
		assert.deepEqual(readFakePiInvocations(root).map((invocation) => [invocation.member, ...invocation.parentSession]), [
			["first", "main-crumb", path.join(projectDirectory, "main-crumb.jsonl")],
			["first", "main-successor", path.join(projectDirectory, "main-successor.jsonl")],
			["second", "main-successor", path.join(projectDirectory, "main-successor.jsonl")],
		]);
	});
});

test("recovering a stale lease marks the abandoned active manifest dormant", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-stale-lease-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const initialTime = new Date("2026-01-01T00:00:00.000Z");
	const recoveryTime = new Date("2026-01-02T00:00:00.000Z");
	setSystemTime(initialTime);
	let host: ExtensionHost | undefined;
	let recoveredLease: TeamLease | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "abandoned-team";
		const teamId = `origin-main-session-id-${teamName}`;
		const registryPrefix = path.join(agentDirectory, "pi-simple-team", "teams-v2", encodeURIComponent(teamId));
		const manifestPath = `${registryPrefix}.json`;
		const leasePath = `${registryPrefix}.lease`;
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();
		await host.execute("team_spawn", { teamName: teamName, startIdle: true, commonPrompt: "Recover abandoned ownership.", teammates: [] });
		const activeManifest = fs.readFileSync(manifestPath, "utf8");
		const staleLease = JSON.parse(fs.readFileSync(leasePath, "utf8")) as JsonRecord;
		await host.execute("team_shutdown", { team: teamName });
		fs.writeFileSync(manifestPath, activeManifest);
		fs.writeFileSync(leasePath, `${JSON.stringify({ ...staleLease, processId: 2_147_483_647 }, null, 2)}\n`);

		setSystemTime(recoveryTime);
		recoveredLease = claimTeamLease(teamId, "recovering-main-session-id");
		const recoveredManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as JsonRecord;
		assert.deepEqual(
			{
				state: recoveredManifest.state,
				shutdownAt: recoveredManifest.shutdownAt,
				expiresAt: recoveredManifest.expiresAt,
			},
			{
				state: "dormant",
				shutdownAt: "2026-01-02T00:00:00.000Z",
				expiresAt: "2026-02-01T00:00:00.000Z",
			},
			`Expected stale lease recovery to start the abandoned team's dormant TTL. Got: ${JSON.stringify(recoveredManifest)}`,
		);
	} finally {
		if (recoveredLease) releaseTeamLease(recoveredLease);
		setSystemTime();
		await host?.shutdown();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("stale lease reclamation cannot unlink a concurrent live lease", () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-lease-race-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const registryDirectory = path.join(agentDirectory, "pi-simple-team", "teams-v2");
	fs.mkdirSync(registryDirectory, { recursive: true });
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const teamId = "origin-main-session-id-raced-team";
	const leasePath = path.join(registryDirectory, `${encodeURIComponent(teamId)}.lease`);
	const staleProcessId = 2_147_483_647;
	const staleLease: TeamLease = {
		version: 1,
		teamId,
		mainSessionId: "abandoned-main-session-id",
		processId: staleProcessId,
		token: "abandoned-token",
		claimedAt: "2026-01-01T00:00:00.000Z",
	};
	const winningLease: TeamLease = {
		...staleLease,
		mainSessionId: "winning-main-session-id",
		processId: process.pid,
		token: "winning-token",
	};
	fs.writeFileSync(leasePath, `${JSON.stringify(staleLease, null, 2)}\n`);
	const originalProcessKill = process.kill;
	let injectedConcurrentLease = false;
	let unexpectedLease: TeamLease | undefined;
	process.kill = ((processId: number, signal?: NodeJS.Signals | number): true => {
		if (processId !== staleProcessId || injectedConcurrentLease) return originalProcessKill(processId, signal);
		injectedConcurrentLease = true;
		fs.writeFileSync(leasePath, `${JSON.stringify(winningLease, null, 2)}\n`);
		throw Object.assign(new Error("No such process"), { code: "ESRCH" });
	}) as typeof process.kill;

	try {
		assert.throws(
			() => {
				unexpectedLease = claimTeamLease(teamId, "losing-main-session-id");
			},
			/already owned.*winning-main-session-id/i,
			"Expected stale reclamation to preserve a live lease installed by a concurrent claimant.",
		);
		assert.deepEqual(
			JSON.parse(fs.readFileSync(leasePath, "utf8")),
			winningLease,
			"Expected the losing claimant to leave the concurrent live lease unchanged.",
		);
	} finally {
		process.kill = originalProcessKill;
		if (unexpectedLease) releaseTeamLease(unexpectedLease);
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("an expired dormant team removes only registry files while an equally old active team remains", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-expiry-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);

	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	const initialTime = new Date("2026-01-01T00:00:00.000Z");
	const expirationMilliseconds = 30 * 24 * 60 * 60 * 1_000;
	setSystemTime(initialTime);
	let host: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await host.start();

		const dormantTeamName = "expiring-team";
		const dormantTeamId = `origin-main-session-id-${dormantTeamName}`;
		await host.execute("team_spawn", {
			teamName: dormantTeamName,
			startIdle: true, commonPrompt: "Expiry public-interface test.",
			teammates: [{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
		});
		const spawnedTeams = await host.execute("team_list", { includeDormantTeams: true });
		const reportedSessionFile = listedMember(spawnedTeams, dormantTeamId, "persisted")?.sessionFile;
		assert.equal(
			typeof reportedSessionFile,
			"string",
			`Expected team_list to expose the teammate Pi session file. Got: ${JSON.stringify(spawnedTeams.details)}`,
		);
		const sessionFile = reportedSessionFile as string;
		const sessionBeforeExpiry = {
			content: fs.readFileSync(sessionFile, "utf8"),
			modifiedAt: fs.statSync(sessionFile).mtimeMs,
		};

		const registryDirectory = path.join(agentDirectory, "pi-simple-team", "teams-v2");
		const dormantRegistryPrefix = path.join(registryDirectory, encodeURIComponent(dormantTeamId));
		const dormantManifestPath = `${dormantRegistryPrefix}.json`;
		const dormantLeasePath = `${dormantRegistryPrefix}.lease`;
		const dormantLease = fs.readFileSync(dormantLeasePath, "utf8");
		await host.execute("team_shutdown", { team: dormantTeamName });
		fs.writeFileSync(dormantLeasePath, dormantLease);

		const activeTeamName = "active-team";
		const activeTeamId = `origin-main-session-id-${activeTeamName}`;
		const activeRegistryPrefix = path.join(registryDirectory, encodeURIComponent(activeTeamId));
		const activeManifestPath = `${activeRegistryPrefix}.json`;
		const activeLeasePath = `${activeRegistryPrefix}.lease`;
		await host.execute("team_spawn", {
			teamName: activeTeamName,
			startIdle: true, commonPrompt: "Active manifest retention test.",
			teammates: [],
		});

		setSystemTime(new Date(initialTime.getTime() + expirationMilliseconds - 1));
		const beforeExpiration = await host.execute("team_list", { includeDormantTeams: true });
		assert.equal(
			listedTeam(beforeExpiration, dormantTeamId)?.state,
			"dormant",
			`Expected the dormant manifest to remain before 30 days. Got: ${JSON.stringify(beforeExpiration.details)}`,
		);
		assert.equal(fs.existsSync(dormantLeasePath), true, "Expected registry access before expiry to keep the dormant team lease.");

		setSystemTime(new Date(initialTime.getTime() + expirationMilliseconds));
		const atExpiration = await host.execute("team_list", { includeDormantTeams: true });
		assert.equal(
			listedTeam(atExpiration, dormantTeamId),
			undefined,
			`Expected the next registry access at 30 days to remove the dormant team. Got: ${JSON.stringify(atExpiration.details)}`,
		);
		assert.deepEqual(
			listedTeam(atExpiration, activeTeamId) && {
				id: listedTeam(atExpiration, activeTeamId)?.teamId,
				state: listedTeam(atExpiration, activeTeamId)?.state,
			},
			{ id: activeTeamId, state: "active" },
			`Expected an equally old active manifest to remain. Got: ${JSON.stringify(atExpiration.details)}`,
		);
		assert.equal(fs.existsSync(dormantManifestPath), false, "Expected expiry to delete the dormant team manifest.");
		assert.equal(fs.existsSync(dormantLeasePath), false, "Expected expiry to delete the dormant team lease.");
		assert.equal(fs.existsSync(activeManifestPath), true, "Expected expiry to keep the active team manifest.");
		assert.equal(fs.existsSync(activeLeasePath), true, "Expected expiry to keep the active team lease.");
		assert.equal(fs.existsSync(sessionFile), true, "Expected expiry to keep the teammate Pi session file.");
		assert.deepEqual(
			{
				content: fs.readFileSync(sessionFile, "utf8"),
				modifiedAt: fs.statSync(sessionFile).mtimeMs,
			},
			sessionBeforeExpiry,
			"Expected expiry to leave the teammate Pi session file unchanged.",
		);
	} finally {
		setSystemTime();
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("team discovery treats a symlink as the same project directory", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-project-path-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	const projectSymlink = path.join(temporaryDirectory, "project-link");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	fs.symlinkSync(projectDirectory, projectSymlink, "dir");
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	let originHost: ExtensionHost | undefined;
	let discoveringHost: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "canonical-project-team";
		const teamId = `origin-main-session-id-${teamName}`;
		originHost = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await originHost.start();
		await originHost.execute("team_spawn", { teamName: teamName, startIdle: true, commonPrompt: "Canonical project test.", teammates: [] });
		await originHost.execute("team_shutdown", { team: teamName });

		discoveringHost = new ExtensionHost(teamExtension, makeContext("new-main-session-id", projectSymlink));
		await discoveringHost.start();
		const result = await discoveringHost.execute("team_list", { includeDormantTeams: true });
		assert.equal(
			listedTeam(result, teamId)?.teamId,
			teamId,
			`Expected the symlinked project path to discover the same team. Got: ${JSON.stringify(result.details)}`,
		);
	} finally {
		await discoveringHost?.shutdown();
		await originHost?.shutdown();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("a new extension session discovers a shut-down team in the same project", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-registry-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);

	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	let originHost: ExtensionHost | undefined;
	let discoveringHost: ExtensionHost | undefined;

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "dormant-discovery-team";
		const teamId = `origin-main-session-id-${teamName}`;
		originHost = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		await originHost.start();
		await originHost.execute("team_spawn", { teamName: teamName, startIdle: true, commonPrompt: "Registry tracer test.", teammates: [] });
		await originHost.execute("team_shutdown", { team: teamName });

		discoveringHost = new ExtensionHost(teamExtension, makeContext("new-main-session-id", projectDirectory));
		await discoveringHost.start();
		const teamListTool = discoveringHost.tools.get("team_list");
		const result = teamListTool
			? await teamListTool.execute("test-call", { includeDormantTeams: true }, new AbortController().signal, undefined, discoveringHost.context)
			: undefined;
		const rawTeams = result?.details?.teams;
		const listedTeams = Array.isArray(rawTeams)
			? rawTeams.filter((team): team is JsonRecord => typeof team === "object" && team !== null)
			: [];
		const dormantTeam = listedTeams.find((team) => team.teamId === teamId);

		assert.deepEqual(
			dormantTeam && { id: dormantTeam.teamId, state: dormantTeam.state },
			{ id: teamId, state: "dormant" },
			`Expected team_list in a new same-project session to discover the dormant team. Got: ${JSON.stringify(result?.details)}`,
		);
	} finally {
		await discoveringHost?.shutdown();
		await originHost?.shutdown();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
});

test("explicit teammate extensions survive shutdown and resume alongside discovered extensions", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-explicit-extensions-"));
	const agentDirectory = path.join(root, "agent");
	const projectDirectory = path.join(root, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const extensionPath = path.join(root, "replay hook.ts");
	fs.writeFileSync(extensionPath, "export default function () {}\n");
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(root);
	let host: ExtensionHost | undefined;
	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("main-extensions", projectDirectory));
		await host.start();
		await host.execute("team_spawn", { teamName: "replay", commonPrompt: "Wait.", startIdle: true,
			teammates: [{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", extensionPaths: [extensionPath] }] });
		await host.execute("team_shutdown", { team: "replay" });
		assert.deepEqual(listedMember(await host.execute("team_list", { includeDormantTeams: true }), "main-extensions-replay", "persisted")?.extensionPaths, [extensionPath], "The dormant attachment must retain its explicit runtime dependency.");
		await host.execute("team_resume", { team: "replay", startIdle: true });
		for (const invocation of readFakePiInvocations(root)) {
			assert.equal(invocation.args.includes("--no-extensions"), false, "Discovered extensions must load as in a plain pi launch.");
			assert.equal(invocation.args[invocation.args.indexOf(extensionPath) - 1], "-e", "Each runtime must explicitly load the saved replay extension.");
		}
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

/** Team "renamed" is dormant: "current" and "retired" were spawned with an extension whose folder is then renamed, and "healthy" has none. Main last ran only `running`. */
async function stopTeamAndRenameItsExtension(root: string, host: ExtensionHost, running: string[]): Promise<{ oldPath: string; newPath: string }> {
	const [oldPath, newPath] = ["old-name", "new-name"].map((folder) => path.join(root, folder, "index.ts"));
	fs.mkdirSync(path.dirname(oldPath));
	fs.writeFileSync(oldPath, "export default function () {}\n");
	const teammate = { systemPrompt: "Wait.", model: "fake/fake-model" };
	await host.execute("team_spawn", { teamName: "renamed", startIdle: true, commonPrompt: "Wait.", teammates: [{ ...teammate, name: "current", extensionPaths: [oldPath] }, { ...teammate, name: "retired", extensionPaths: [oldPath] }, { ...teammate, name: "healthy" }] });
	await host.execute("team_shutdown", { team: "renamed" });
	await host.execute("team_resume", { team: "renamed", teammates: running, startIdle: true });
	await host.shutdown("quit");
	fs.renameSync(path.dirname(oldPath), path.dirname(newPath));
	return { oldPath, newPath };
}

const missingExtension = (extensionPath: string): string => `Teammate extension must be an existing absolute path: ${extensionPath}`;

async function savedExtensionPaths(host: ExtensionHost, member: string): Promise<unknown> {
	return listedMember(await host.execute("team_list", { includeDormantTeams: true }), "main-renames-renamed", member)?.extensionPaths;
}

test("a stale extension path on a retired teammate blocks neither resuming a repaired teammate nor reattaching it (issue 99)", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const start = async (): Promise<ExtensionHost> => {
			const host = new ExtensionHost(teamExtension, makeContext("main-renames", projectDirectory));
			hosts.push(host);
			await host.start();
			return host;
		};
		const { oldPath, newPath } = await stopTeamAndRenameItsExtension(root, await start(), ["current"]);
		let seen = readFakePiInvocations(root).length;
		const launches = (): FakePiInvocation[] => {
			const added = readFakePiInvocations(root).slice(seen);
			seen += added.length;
			return added;
		};

		const second = await start();
		assert.match(second.mainMessages.join("\n"), new RegExp(`Could not reattach team "renamed" .*${missingExtension(oldPath)}`), "A teammate being reattached must not start without its extension.");
		assert.deepEqual(launches(), []);

		await second.execute("team_resume", { team: "renamed", teammates: ["current"], startIdle: true, teammateUpdates: [{ teammate: "current", extensionPaths: [newPath] }] });
		const [resumed, ...others] = launches();
		assert.deepEqual([resumed?.member, others.length], ["current", 0], "Only the selected teammate starts.");
		assert.ok(resumed!.args.includes(newPath) && !resumed!.args.includes(oldPath), `The replacement path must be the one Pi loads: ${resumed!.args}`);
		assert.deepEqual([await savedExtensionPaths(second, "current"), await savedExtensionPaths(second, "retired")], [[newPath], [oldPath]], "The retired teammate's record stays as saved.");

		await second.shutdown("quit");
		const third = await start();
		assert.deepEqual(third.mainMessages, [`${reattachedIntroduction}\nTeam "renamed" (team ID: main-renames-renamed): current.`]);
		assert.deepEqual(launches().map(({ member }) => member), ["current"]);
	});
}, (6 + 1) * fakePiLaunchBudgetMilliseconds);

for (const teamIs of ["stopped", "running"] as const) {
	test(`resuming a teammate with a stale extension path in a ${teamIs} team is refused before anything starts, unless the update replaces the path`, async () => {
		await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
			const first = new ExtensionHost(teamExtension, makeContext("main-renames", projectDirectory));
			await first.start();
			const { oldPath, newPath } = await stopTeamAndRenameItsExtension(root, first, ["healthy"]);
			const host = new ExtensionHost(teamExtension, makeContext("main-renames", projectDirectory));
			hosts.push(host);
			await host.start();
			assert.match(host.mainMessages.join("\n"), /Team "renamed" .*: healthy\./, "The healthy teammate reattaches beside two stale records.");
			if (teamIs === "stopped") await host.execute("team_shutdown", { team: "renamed" });
			const before = readFakePiInvocations(root).length;

			for (const teammateUpdates of [undefined, [{ teammate: "retired", thinking: "high" }]]) {
				await assert.rejects(host.execute("team_resume", { team: "renamed", teammates: ["healthy", "retired"], startIdle: true, teammateUpdates }), { message: missingExtension(oldPath) });
			}
			assert.equal(readFakePiInvocations(root).length, before, "No teammate of the refused batch may start.");
			const listed = await host.execute("team_list", { includeDormantTeams: true });
			assert.deepEqual((listedTeam(listed, "main-renames-renamed")?.teammates as JsonRecord[]).map(({ name, live, thinking }) => [name, live, thinking]), [["current", false, "xhigh"], ["retired", false, "xhigh"], ["healthy", teamIs === "running", "xhigh"]], "A refused resume must change nothing.");

			await host.execute("team_resume", { team: "renamed", teammates: ["healthy", "retired"], startIdle: true, teammateUpdates: [{ teammate: "retired", extensionPaths: [newPath] }] });
			assert.deepEqual(await savedExtensionPaths(host, "retired"), [newPath]);
		});
	}, (8 + 1) * fakePiLaunchBudgetMilliseconds);
}

test("a plain retry after a failed resume in a running team checks the path that resume brought, not the older stale one", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const host = new ExtensionHost(teamExtension, makeContext("main-renames", projectDirectory));
		hosts.push(host);
		await host.start();
		const [oldPath, newPath] = ["old-name.ts", "new-name.ts"].map((name) => path.join(root, name));
		fs.writeFileSync(oldPath, "export default function () {}\n");
		const teammate = { systemPrompt: "Wait.", model: "fake/fake-model" };
		await host.execute("team_spawn", { teamName: "renamed", startIdle: true, commonPrompt: "Wait.", teammates: [{ ...teammate, name: "healthy" }, { ...teammate, name: "resume-fails", extensionPaths: [oldPath] }] });
		await host.execute("team_shutdown", { team: "renamed" });
		await host.execute("team_resume", { team: "renamed", teammates: ["healthy"], startIdle: true });
		fs.renameSync(oldPath, newPath);
		const resume = (options: JsonRecord): Promise<ToolResult> => host.execute("team_resume", { team: "renamed", teammates: ["resume-fails"], startIdle: true, ...options });
		await assert.rejects(resume({ teammateUpdates: [{ teammate: "resume-fails", extensionPaths: [newPath] }] }), /planned readiness failure/);
		await assert.rejects(resume({}), /planned readiness failure/);
	});
}, (5 + 1) * fakePiLaunchBudgetMilliseconds);

test("spawning or adding a teammate with a missing or relative extension path is refused before anything starts", async () => {
	await withDurableRegistry(async (root, projectDirectory, teamExtension, hosts) => {
		const host = new ExtensionHost(teamExtension, makeContext("main-paths", projectDirectory));
		hosts.push(host);
		await host.start();
		const missing = path.join(root, "missing.ts");
		const teammate = { systemPrompt: "Wait.", model: "fake/fake-model" };
		const spawn = (teammates: JsonRecord[]): Promise<ToolResult> => host.execute("team_spawn", { teamName: "paths", startIdle: true, commonPrompt: "Wait.", teammates });
		await assert.rejects(spawn([{ ...teammate, name: "healthy" }, { ...teammate, name: "broken", extensionPaths: [missing] }]), { message: missingExtension(missing) });
		assert.deepEqual(readFakePiInvocations(root), []);
		await spawn([{ ...teammate, name: "healthy" }]);
		await assert.rejects(host.execute("team_add_teammates", { startIdle: true, teammates: [{ ...teammate, name: "broken", extensionPaths: ["relative.ts"] }] }), { message: missingExtension("relative.ts") });
		assert.deepEqual(readFakePiInvocations(root).map(({ member }) => member), ["healthy"]);
	});
}, (1 + 1) * fakePiLaunchBudgetMilliseconds);

test("resume keeps a teammate's saved thinking level when its session records another level", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-resume-thinking-"));
	const agentDirectory = path.join(root, "agent");
	const projectDirectory = path.join(root, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(root);
	let host: ExtensionHost | undefined;
	try {
		const { default: teamExtension } = await import("../index.ts");
		host = new ExtensionHost(teamExtension, makeContext("main-thinking", projectDirectory));
		await host.start();
		await host.execute("team_spawn", { teamName: "thinking", commonPrompt: "Wait.", startIdle: true,
			teammates: [{ name: "persisted", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "xhigh" }] });
		await host.execute("team_shutdown", { team: "thinking" });
		// A forked Pi session keeps main's recorded level, not the --thinking level the teammate ran at (issue 26).
		const recordedSettings = String(listedMember(await host.execute("team_list", { includeDormantTeams: true }), "main-thinking-thinking", "persisted")?.sessionFile) + ".settings.json";
		fs.writeFileSync(recordedSettings, JSON.stringify({ ...JSON.parse(fs.readFileSync(recordedSettings, "utf8")), thinkingLevel: "high" }));
		const resumed = await host.execute("team_resume", { team: "thinking", startIdle: true });
		await host.execute("team_shutdown", { team: "thinking" });
		const manifest = JSON.parse(fs.readFileSync(path.join(agentDirectory, "pi-simple-team", "teams-v2", "main-thinking-thinking.json"), "utf8")) as { members: JsonRecord[] };
		assert.deepEqual(
			{ reported: (resumed.details?.teammates as JsonRecord[])[0].thinking, saved: manifest.members[0].thinking },
			{ reported: "xhigh", saved: "xhigh" },
			"A resumed teammate must report and save its configured thinking level, not the level its session file records.",
		);
	} finally {
		await host?.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("Team Resume and Team Add results render each teammate's resolved facts", async () => {
	const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-lifecycle-render-test-"));
	const agentDirectory = path.join(temporaryDirectory, "agent");
	const projectDirectory = path.join(temporaryDirectory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const restoreAgentDirectory = useEnvironment({ PI_CODING_AGENT_DIR: agentDirectory });
	const restoreFakePi = installFakePi(temporaryDirectory);
	const hosts: ExtensionHost[] = [];
	const plainTheme = { bold: (text: string) => text, fg: (_token: string, text: string) => text };

	try {
		const { default: teamExtension } = await import("../index.ts");
		const teamName = "lifecycle-render";
		const originHost = new ExtensionHost(teamExtension, makeContext("origin-main-session-id", projectDirectory));
		hosts.push(originHost);
		await originHost.start();
		await originHost.execute("team_spawn", {
			teamName: teamName,
			startIdle: true, commonPrompt: "Wait.",
			teammates: [
				{ name: "resumed", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
				{ name: "sleeper", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
			],
		});
		await originHost.execute("team_shutdown", { team: teamName });
		const host = new ExtensionHost(teamExtension, makeContext("resuming-main-session-id", projectDirectory));
		hosts.push(host);
		await host.start();
		const render = async (toolName: string, args: JsonRecord): Promise<string[]> => {
			const result = await host.execute(toolName, args);
			const tool = host.tools.get(toolName) as RegisteredTool & { renderResult: (...parameters: unknown[]) => { render(width: number): string[] } };
			return tool.renderResult(result, { expanded: false }, plainTheme, { args }).render(120);
		};

		const resumedId = listedMember(await host.execute("team_list", { includeDormantTeams: true }), `origin-main-session-id-${teamName}`, "resumed")?.teammateId;
		const resumeLines = await render("team_resume", { team: teamName, startIdle: true, teammates: [String(resumedId)] });
		const sleeperLine = resumeLines.find((line) => line.includes("sleeper"));
		const resumedLine = resumeLines.find((line) => line.includes("resumed "));
		assert.match(sleeperLine ?? "", /\u001b\[2msleeper/, `Expected the still-stopped teammate's name to be dimmed. Got: ${JSON.stringify(resumeLines)}`);
		assert.doesNotMatch(resumedLine ?? "", /\u001b\[2m/, `Expected the resumed teammate's name to stay bright. Got: ${JSON.stringify(resumeLines)}`);

		const addLines = await render("team_add_teammates", { team: teamName, startIdle: true, teammates: [{ name: "added", systemPrompt: "Help.", model: "fake/fake-model" }] });
		const addedLine = addLines.find((line) => line.includes("added ") && line.includes("fake-model"));
		assert.match(addedLine ?? "", /\bxhigh\b/, `Expected Team Add to show the default thinking level the teammate started with. Got: ${JSON.stringify(addLines)}`);
		assert.match(addedLine ?? "", /32%/, `Expected Team Add to show the context usage the new teammate reported. Got: ${JSON.stringify(addLines)}`);
	} finally {
		for (const host of hosts) await host.shutdown();
		restoreFakePi();
		restoreAgentDirectory();
		fs.rmSync(temporaryDirectory, { recursive: true, force: true });
	}
}, (4 + 1) * fakePiLaunchBudgetMilliseconds);
