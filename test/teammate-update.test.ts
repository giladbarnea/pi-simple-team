import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "bun:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { childToolNames } from "../child-tools.ts";
import teamExtension from "../index.ts";
import { registerReminders } from "@giladbarnea/pi-wake";
import { reminderType, type ReminderRecord } from "@giladbarnea/pi-wake/records";
import { canonicalProjectDirectory, claimTeamLease, listTeamManifests, writeTeamManifest } from "../team-registry.ts";
import { loadAsBunStandalonePi, useEnvironment } from "./pi-launch.ts";

type JsonRecord = Record<string, unknown>;
type ToolResult = { content: Array<{ type: string; text: string }>; details: JsonRecord };
type RegisteredTool = { name: string; execute: (id: string, params: JsonRecord, signal: AbortSignal, update: undefined, context: unknown) => Promise<ToolResult> };
type ModelRequest = { model: string; reasoning_effort?: string; messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function?: { name?: string } }> };
type TeammateRecord = { name: string; teammateId: string; model: string; thinking: string; extensionPaths?: string[]; piCliArgs?: string[]; sessionFile: string; live: boolean; active: boolean; held?: boolean };
type SessionEntry = { type: string; provider?: string; modelId?: string; thinkingLevel?: string };
type Status = { word: string; phrase: string };

const teamName = "update";

/**
 * Main with one real-Pi team: models local/a and local/b answer from a canned local provider that records every request.
 * `holdResponses` keeps each later request open until `release`, so a teammate stays busy. `failNextResponse` fails the next request.
 * Each request's text carries its teammate's name in the briefing, so `requestsFor` separates teammates.
 */
async function startMain(directory: string, herdr = false) {
	const executable = Bun.which("pi");
	assert.ok(executable, "The real-Pi check requires pi on PATH.");
	const agentDirectory = path.join(directory, "agent");
	const projectDirectory = path.join(directory, "project");
	fs.mkdirSync(agentDirectory);
	fs.mkdirSync(projectDirectory);
	const modelRequests: ModelRequest[] = [];
	const notices: string[] = [];
	const held: Array<() => void> = [];
	let holdResponses = false;
	let failNextResponse = false;
	const provider = Bun.serve({
		hostname: "127.0.0.1", port: 0, idleTimeout: 0,
		async fetch(request: Request): Promise<Response> {
			modelRequests.push(await request.json() as ModelRequest);
			if (holdResponses) await new Promise<void>((resolve) => held.push(resolve));
			if (failNextResponse) {
				failNextResponse = false;
				return new Response("canned provider failure", { status: 500 });
			}
			const chunk = (delta: JsonRecord, finishReason: string | null): string => `data: ${JSON.stringify({ id: "update-probe", object: "chat.completion.chunk", created: 1, model: "probe", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
			return new Response(chunk({ role: "assistant", content: "Done." }, null) + chunk({}, "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
		},
	});
	const model = (id: string) => ({ id, name: id, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000 });
	fs.writeFileSync(path.join(agentDirectory, "models.json"), JSON.stringify({ providers: { local: {
		baseUrl: `http://127.0.0.1:${provider.port}/v1`, api: "openai-completions", apiKey: "local-fixture", models: [model("a"), model("b")],
	} } }));
	fs.writeFileSync(path.join(agentDirectory, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false }, defaultProjectTrust: "always" }));
	const commands = path.join(directory, "bin");
	const paneState = path.join(directory, "panes");
	if (herdr) {
		assert.ok(Bun.which("script"), "The Herdr launch test needs util-linux script for a private PTY.");
		fs.mkdirSync(commands);
		fs.mkdirSync(paneState);
		const command = path.join(commands, "herdr");
		fs.copyFileSync(path.join(import.meta.dir, "pty-herdr.cjs"), command);
		fs.chmodSync(command, 0o755);
	}
	const launcher = path.join(directory, "pi-launcher");
	const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
	fs.writeFileSync(launcher, `#!/bin/sh\nif [ -n "$PI_TEST_PANE_PID_FILE" ]; then printf '%s' "$$" > "$PI_TEST_PANE_PID_FILE"; fi\nexec ${quote(executable)} --no-skills --no-context-files "$@"\n`, { mode: 0o755 });
	const restoreAgentEnvironment = useEnvironment({
		PI_CODING_AGENT_DIR: agentDirectory, PI_OFFLINE: "1",
		...(herdr ? { PATH: `${commands}${path.delimiter}${process.env.PATH}`, HERDR_TAB_ID: "test-tab", HERDR_PANE_ID: "main-pane", PI_TEST_PANE_STATE: paneState } : {}),
	});
	const tools = new Map<string, RegisteredTool>();
	const shutdownHandlers: Array<() => Promise<void>> = [];
	let mainSessionId: string | undefined = "update-main";
	const context = {
		cwd: projectDirectory, scopedModels: [], modelRegistry: { getAvailable: () => [{ provider: "local", id: "a" }, { provider: "local", id: "b" }] },
		sessionManager: { getCwd: () => projectDirectory, getSessionId: () => mainSessionId, getSessionFile: () => path.join(directory, "main.jsonl"), getEntries: () => [] },
	};
	const loadMain = async (): Promise<void> => {
		const starts: Array<Promise<void>> = [];
		const api = {
			on: (event: string, handler: (event: JsonRecord, context: unknown) => Promise<void>) => {
				if (event === "session_start") starts.push(handler({ reason: "startup" }, context));
				if (event === "session_shutdown") shutdownHandlers.push(() => handler({ reason: "quit" }, context));
			},
			registerCommand: () => undefined, registerMessageRenderer: () => undefined,
			getCommands: () => [],
			registerToolRenderer: () => undefined,
			sendMessage: (message: { content: string }) => notices.push(message.content),
			events: { on: () => () => undefined, emit: () => undefined },
			registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		} as unknown as ExtensionAPI;
		loadAsBunStandalonePi(launcher, () => teamExtension(api));
		await Promise.all(starts);
	};
	const stopForQuit = async (): Promise<void> => {
		for (const shutdown of shutdownHandlers) await shutdown();
	};
	const quitMain = async (): Promise<void> => {
		await stopForQuit();
		shutdownHandlers.length = 0;
		tools.clear();
	};
	await loadMain();
	const execute = async (name: string, params: JsonRecord): Promise<ToolResult> => {
		const tool = tools.get(name);
		assert.ok(tool, `Expected the ${name} tool. Registered: ${[...tools.keys()]}`);
		return tool.execute(name, params, new AbortController().signal, undefined, context);
	};
	const roster = async (): Promise<TeammateRecord[]> => ((await execute("team_list", { team: teamName })).details.teams as Array<{ teammates: TeammateRecord[] }>)[0]!.teammates;
	const listed = async (name = "x"): Promise<TeammateRecord> => (await roster()).find((teammate) => teammate.name === name)!;
	const statusOf = async (name = "x"): Promise<Status> => ((await execute("team_status", { team: teamName })).details.status as Record<string, Status>)[name]!;
	const waitFor = async (description: string, condition: () => boolean | Promise<boolean>): Promise<void> => {
		for (let attempt = 0; attempt < 1500; attempt += 1) {
			if (await condition()) return;
			await Bun.sleep(10);
		}
		assert.fail(`Timed out waiting for ${description}.`);
	};
	return {
		modelRequests, notices, projectDirectory, agentDirectory, execute, roster, listed, statusOf, waitFor, stopForQuit,
		forgetSessionIdentity: () => { mainSessionId = undefined; },
		restartMain: async () => { await quitMain(); await loadMain(); },
		requestsFor: (name: string): ModelRequest[] => modelRequests.filter((request) => JSON.stringify(request.messages).includes(`You are ${name}, a teammate`)),
		holdResponses: () => { holdResponses = true; },
		failNextResponse: () => { failNextResponse = true; },
		release: () => { holdResponses = false; for (const resolve of held.splice(0)) resolve(); },
		spawn: (startIdle: boolean, teammates: JsonRecord[] = [{ name: "x" }]) => execute("team_spawn", {
			teamName, commonPrompt: "Answer.", startIdle,
			teammates: teammates.map((teammate) => ({ model: "local/a", thinking: "low", systemPrompt: "Answer.", ...teammate })),
		}),
		close: async (): Promise<void> => {
			holdResponses = false;
			for (const resolve of held.splice(0)) resolve();
			await quitMain();
			provider.stop(true);
			restoreAgentEnvironment();
		},
	};
}

type Main = Awaited<ReturnType<typeof startMain>>;

async function withMain(run: (main: Main, directory: string) => Promise<void>, herdr = false): Promise<void> {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-update-"));
	const main = await startMain(directory, herdr);
	try {
		await run(main, directory);
	} finally {
		await main.close();
		fs.rmSync(directory, { recursive: true, force: true });
	}
}

/** Runs the bundled Pi Wake on a stopped teammate's own session, as that teammate's Pi would, so Wake itself writes the records. */
async function withWakeIn(sessionFile: string, use: (execute: (name: string, params: JsonRecord) => Promise<ToolResult>) => Promise<void>): Promise<void> {
	const manager = SessionManager.open(sessionFile);
	const handlers = new Map<string, Array<(event: unknown, context: unknown) => unknown>>();
	const tools = new Map<string, RegisteredTool>();
	const pi = {
		on: (event: string, handler: (event: unknown, context: unknown) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		getCommands: () => [],
		events: { on: () => () => undefined, emit: () => undefined },
		registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		registerToolRenderer: () => undefined,
		registerMessageRenderer: () => undefined,
		appendEntry: (customType: string, data: unknown) => manager.appendCustomEntry(customType, data),
		sendMessage: () => undefined,
	} as unknown as ExtensionAPI;
	registerReminders(pi);
	const context = { sessionManager: manager, mode: "print", hasUI: false };
	const emit = async (type: string) => { for (const handler of handlers.get(type) ?? []) await handler({ type }, context); };
	await emit("session_start");
	try {
		await use((name, params) => tools.get(name)!.execute(`call-${name}`, params, new AbortController().signal, undefined, context));
	} finally {
		await emit("session_shutdown");
	}
}

/** Opens a removed teammate's session in a fresh real Pi with this checkout loaded, as a user would with `pi --session`, and stops it after `use`. */
async function withSessionOpened(main: Main, directory: string, sessionFile: string, use: () => Promise<void>): Promise<void> {
	const child = Bun.spawn([path.join(directory, "pi-launcher"), "--mode", "rpc", "--session", sessionFile, "-e", path.join(import.meta.dir, "..")], { cwd: main.projectDirectory, env: { ...process.env }, stdin: "pipe", stdout: "ignore", stderr: "pipe" });
	const stderr = new Response(child.stderr).text();
	try {
		await use();
	} catch (error) {
		child.kill("SIGKILL");
		throw new Error(`${(error as Error).message} Opened Pi stderr: ${(await stderr).slice(-2000)}`);
	} finally {
		child.kill("SIGTERM");
		await Promise.race([child.exited, Bun.sleep(5_000).then(() => child.kill("SIGKILL"))]);
		await child.exited;
	}
}

/** A tiny extension file that registers one named tool. */
function writeToolExtension(directory: string, toolName: string): string {
	const file = path.join(directory, `${toolName}.ts`);
	fs.writeFileSync(file, `export default function (pi) { pi.registerTool({ name: ${JSON.stringify(toolName)}, label: "Probe", description: "Probe tool.", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }] }; } }); }\n`);
	return file;
}

/** A tiny extension file that records its Pi process's ID at session start, so a test can signal exactly the teammate it started. */
function writeProcessIdRecorder(directory: string): { extensionPath: string; processIdFile: string } {
	const extensionPath = path.join(directory, "process-id-recorder.ts");
	const processIdFile = path.join(directory, "teammate.pid");
	fs.writeFileSync(extensionPath, `import * as fs from "node:fs";\nexport default function (pi) { pi.on("session_start", () => { fs.writeFileSync(${JSON.stringify(processIdFile)}, String(process.pid)); }); }\n`);
	return { extensionPath, processIdFile };
}

/** SIGKILLs the recorded teammate process after checking that it is still a child of this test process. */
function killOwnTeammate(processIdFile: string): void {
	const processId = Number(fs.readFileSync(processIdFile, "utf8"));
	const parentId = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(processId)], { encoding: "utf8" }));
	assert.equal(parentId, process.pid, `Process ${processId} must be this test's own teammate.`);
	process.kill(processId, "SIGKILL");
}

/**
 * A team the managing teammate's own session created, with one teammate, as its manifest and lease record it.
 * It belongs to another project than the manager's team, as when the manager joined from there.
 * `lease: "live"` holds the lease for a living process of the manager; `"stale"` leaves it to a process that died, as an abrupt manager death does;
 * `"another main"` gives it to a living process of another session, as when another main resumed the team.
 */
function storeManagedTeam(main: Main, managerSessionId: string, teammateActive: boolean, lease: "live" | "stale" | "another main"): void {
	const now = new Date().toISOString();
	const teamId = `${managerSessionId}-sub`;
	writeTeamManifest({
		version: 2, id: teamId, name: "sub", originMainSessionId: managerSessionId,
		projectDirectory: canonicalProjectDirectory(main.agentDirectory), teamPrompt: "Work.", showOnHerdrPanes: false,
		members: [{ name: "w", systemPrompt: "Work.", model: "local/a", thinking: "low", forkContext: false, canManageOwnTeams: false, showOnHerdrPane: false, live: true, active: teammateActive, teammateId: "w-session", sessionFile: path.join(main.projectDirectory, "w.jsonl"), sessionMaterialized: false }],
		state: "active", createdAt: now, updatedAt: now,
	});
	const leaseFile = path.join(process.env.PI_CODING_AGENT_DIR!, "pi-simple-team", "teams-v2", `${encodeURIComponent(teamId)}.lease`);
	if (!fs.existsSync(leaseFile)) claimTeamLease(teamId, managerSessionId);
	const record = JSON.parse(fs.readFileSync(leaseFile, "utf8")) as { processId: number; mainSessionId: string };
	fs.writeFileSync(leaseFile, JSON.stringify({ ...record, processId: lease === "stale" ? 2_147_483_000 : process.pid, mainSessionId: lease === "another main" ? "another-main-session" : managerSessionId }));
}

const savedTeam = (main: Main) => listTeamManifests(canonicalProjectDirectory(main.projectDirectory)).manifests.find((manifest) => manifest.name === teamName)!;

const sessionEntries = (sessionFile: string): SessionEntry[] => fs.readFileSync(sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SessionEntry);
const declaredTools = (request: ModelRequest): string[] => (request.tools ?? []).map((tool) => String(tool.function?.name));
const conversationText = (request: ModelRequest): string => request.messages.map((message) => typeof message.content === "string" ? message.content : (message.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("")).join("\n");

/** Waits for each teammate's first turn and returns its saved session bytes once it is idle. */
async function finishFirstTurns(main: Main, names: string[] = ["x"]): Promise<Map<string, { teammate: TeammateRecord; sessionBytes: Buffer }>> {
	await main.waitFor("the first turns", () => names.every((name) => main.requestsFor(name).length === 1));
	await main.waitFor("idle teammates with saved sessions", async () => (await main.roster()).every((teammate) => !teammate.active && fs.existsSync(teammate.sessionFile)));
	const records = await main.roster();
	return new Map(names.map((name) => {
		const teammate = records.find((record) => record.name === name)!;
		return [name, { teammate, sessionBytes: fs.readFileSync(teammate.sessionFile) }];
	}));
}

/** Starts a run on the teammate and keeps it open, so the teammate is busy until `main.release()`. */
async function holdBusyRun(main: Main, name = "x"): Promise<void> {
	const before = main.requestsFor(name).length;
	main.holdResponses();
	await main.execute("team_send_message", { targets: [name], message: "Long task." });
	await main.waitFor("the busy run's request", () => main.requestsFor(name).length === before + 1);
}

const realPi = describe.skipIf(process.env.PI_SIMPLE_TEAM_TEST_REAL_PI !== "1");

function holdPiShutdown(directory: string, timeout: number): { extensionPath: string; started: string; release: () => void } {
	const started = path.join(directory, "shutdown-started");
	const allowExit = path.join(directory, "allow-exit");
	const extensionPath = path.join(directory, "hold-shutdown.ts");
	fs.writeFileSync(extensionPath, `import * as fs from "node:fs";
export default function (pi) {
	pi.on("session_shutdown", async () => {
		fs.writeFileSync(${JSON.stringify(started)}, "");
		const deadline = Date.now() + ${timeout};
		while (!fs.existsSync(${JSON.stringify(allowExit)}) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
	});
}`);
	return { extensionPath, started, release: () => fs.writeFileSync(allowExit, "") };
}

realPi("team_remove_teammates", () => {
	test("return: refuses to remove a later settings target while an earlier Pi restarts", async () => {
		await withMain(async (main, directory) => {
			const shutdown = holdPiShutdown(directory, 5000);
			const restartMarker = path.join(directory, "replacement-started");
			const replacementExtension = path.join(directory, "mark-replacement.ts");
			fs.writeFileSync(replacementExtension, `import { writeFileSync } from "node:fs";\nexport default () => writeFileSync(${JSON.stringify(restartMarker)}, "");\n`);
			await main.spawn(false, [{ name: "x", canManageOwnTeams: true, extensionPaths: [shutdown.extensionPath] }, { name: "y" }, { name: "z" }]);
			const before = await finishFirstTurns(main, ["x", "y", "z"]);
			const member = before.get("y")!;
			const update = main.execute("team_update_teammates", { teammates: [{ teammate: "x", thinking: "high" }, { teammate: "y", thinking: "high", extensionPaths: [replacementExtension] }] }).then(() => "updated", (error: Error) => error.message);
			let retirement: string;
			try {
				await main.waitFor("the first settings target's held shutdown", () => fs.existsSync(shutdown.started));
				retirement = await main.execute("team_remove_teammates", { teammates: ["y"] }).then(() => "removed", (error: Error) => error.message);
				assert.equal(fs.existsSync(restartMarker), false, "The later target cannot have restarted yet.");
				assert.deepEqual(fs.readFileSync(member.teammate.sessionFile), member.sessionBytes);
			} finally {
				shutdown.release();
			}
			const updated = await update;
			assert.deepEqual(await main.listed("z"), before.get("z")!.teammate);
			assert.deepEqual(fs.readFileSync(before.get("z")!.teammate.sessionFile), before.get("z")!.sessionBytes);
			assert.deepEqual({ retirement, updated }, {
				retirement: 'Teammate "y" is still starting. Remove it once it is ready. Nothing was removed.', updated: "updated",
			}, `Replacement launched: ${fs.existsSync(restartMarker)}; retired status: ${JSON.stringify(await main.statusOf("y"))}; selected history changed: ${!fs.readFileSync(member.teammate.sessionFile).equals(member.sessionBytes)}`);
			assert.equal((await main.listed("y")).thinking, "high");
			const updatedHistory = fs.readFileSync(member.teammate.sessionFile);
			await main.execute("team_remove_teammates", { teammates: ["y"] });
			assert.equal(await main.statusOf("y"), undefined);
			assert.deepEqual(fs.readFileSync(member.teammate.sessionFile), updatedHistory);
		});
	}, 45_000);

	test.skipIf(process.platform !== "linux")("return: automatic reattachment does not start a member removed before acquisition", async () => {
		await withMain(async (main, directory) => {
			const retired = writeProcessIdRecorder(directory);
			await main.spawn(false, [{ name: "x", showOnHerdrPane: true }, { name: "y", extensionPaths: [retired.extensionPath] }]);
			const before = await finishFirstTurns(main, ["x", "y"]);
			const member = before.get("y")!;
			const originalProcessId = fs.readFileSync(retired.processIdFile, "utf8");
			await main.stopForQuit();
			const saved = savedTeam(main);
			assert.deepEqual(saved.interrupted?.teammates, ["x", "y"]);

			const command = path.join(directory, "bin", "herdr");
			const availabilityStarted = path.join(directory, "availability-started");
			const releaseAvailability = path.join(directory, "release-availability");
			fs.renameSync(command, `${command}-fixture`);
			fs.writeFileSync(command, `#!/bin/sh\nif [ "$1" = status ]; then\n  : > '${availabilityStarted}'\n  until [ -f '${releaseAvailability}' ]; do sleep 0.01; done\nfi\nexec "${command}-fixture" "$@"\n`, { mode: 0o755 });
			const start = main.restartMain();
			void start.catch(() => undefined);
			try {
				await main.waitFor("startup to reach Herdr before claiming the team", () => fs.existsSync(availabilityStarted));
				await main.execute("team_remove_teammates", { team: saved.id, teammates: ["y"] });
				assert.deepEqual(savedTeam(main).interrupted?.teammates, ["x"]);
			} finally {
				fs.writeFileSync(releaseAvailability, "");
				await start;
			}
			assert.deepEqual((await main.roster()).map(({ name, live, active }) => [name, live, active]), [["x", true, false]]);
			assert.equal((await main.listed()).teammateId, before.get("x")!.teammate.teammateId);
			assert.equal(fs.readFileSync(retired.processIdFile, "utf8"), originalProcessId, "The retired Pi must not be launched.");
			assert.deepEqual(fs.readFileSync(member.teammate.sessionFile), member.sessionBytes);
			assert.equal(await main.statusOf("y"), undefined);
			assert.deepEqual(savedTeam(main).members.map(({ name }) => name), ["x"]);
		}, true);
	}, 25_000);

	test("waits for an idle background Pi to exit before removing its membership", async () => {
		await withMain(async (main, directory) => {
			const selected = writeProcessIdRecorder(directory);
			const siblingDirectory = path.join(directory, "sibling");
			fs.mkdirSync(siblingDirectory);
			const sibling = writeProcessIdRecorder(siblingDirectory);
			const shutdown = holdPiShutdown(directory, 5000);
			await main.spawn(false, [
				{ name: "x", canManageOwnTeams: true, extensionPaths: [selected.extensionPath, shutdown.extensionPath] },
				{ name: "y", extensionPaths: [sibling.extensionPath] },
			]);
			const before = (await finishFirstTurns(main, ["x", "y"])).get("x")!;
			await main.execute("team_spawn", { teamName: "unrelated", commonPrompt: "Answer.", startIdle: true, teammates: [{ name: "z", model: "local/a", thinking: "low", systemPrompt: "Answer." }] });
			await holdBusyRun(main, "y");
			const selectedProcess = Number(fs.readFileSync(selected.processIdFile, "utf8"));
			const siblingProcess = Number(fs.readFileSync(sibling.processIdFile, "utf8"));
			const manifestDirectory = path.join(main.agentDirectory, "pi-simple-team", "teams-v2");
			const unrelated = listTeamManifests(canonicalProjectDirectory(main.projectDirectory)).manifests.find(({ name }) => name === "unrelated")!;
			const unrelatedFile = path.join(manifestDirectory, `${encodeURIComponent(unrelated.id)}.json`);
			const unrelatedBefore = fs.readFileSync(unrelatedFile);
			const siblingBefore = savedTeam(main).members.find((member) => member.name === "y");
			assert.ok(siblingBefore);
			assert.deepEqual((await main.roster()).map(({ name, live, active }) => [name, live, active]), [["x", true, false], ["y", true, true]]);
			process.kill(selectedProcess, 0);
			process.kill(siblingProcess, 0);

			let settled = false;
			const lifecycleRefusals: Promise<void>[] = [];
			const removal = main.execute("team_remove_teammates", { team: teamName, teammates: ["x"] });
			void removal.then(() => { settled = true; }, () => { settled = true; });
			try {
				await main.waitFor("the selected Pi to enter its real shutdown", () => settled || fs.existsSync(shutdown.started));
				if (settled) await removal;
				assert.equal(settled, false, "Removal must not finish while the selected Pi's shutdown is held.");
				process.kill(selectedProcess, 0);
				assert.deepEqual((await main.roster()).map(({ name }) => name), ["x", "y"]);
				assert.deepEqual(savedTeam(main).members.map(({ name }) => name), ["x", "y"]);
				const send = await main.execute("team_send_message", { targets: ["x"], message: "Late message." });
				assert.equal(send.details.published, true);
				lifecycleRefusals.push(
					assert.rejects(main.execute("team_resume", { team: teamName, teammates: ["x"] }), /Unknown target "x"/),
					assert.rejects(main.execute("team_update_teammates", { team: teamName, teammates: [{ teammate: "x", thinking: "high" }] }), /Unknown target "x"/),
				);
				for (const refusal of lifecycleRefusals) void refusal.catch(() => undefined);
			} finally {
				shutdown.release();
			}

			const result = JSON.parse((await removal).content[0]!.text);
			await Promise.all(lifecycleRefusals);
			assert.throws(() => process.kill(selectedProcess, 0), /ESRCH/, "The selected Pi must be gone before success.");
			assert.deepEqual(result.removed, [{ name: "x", teammateId: before.teammate.teammateId, sessionFile: before.teammate.sessionFile }]);
			assert.equal(result.instruction, "Each removed teammate's conversation stays in its sessionFile. Remaining teammates are not told; message them if they relied on it.");
			assert.deepEqual(result.teammates, [{ name: "y", teammateId: siblingBefore.teammateId, live: true, active: true }]);
			assert.deepEqual(savedTeam(main).members, [siblingBefore], "Only the selected saved membership changes.");
			assert.deepEqual(fs.readFileSync(unrelatedFile), unrelatedBefore, "Do not change another team's manifest.");
			assert.deepEqual(fs.readFileSync(before.teammate.sessionFile), before.sessionBytes, "The removed conversation must be byte-identical.");
			await main.waitFor("the sender's late delivery failure", () => main.notices.some((notice) => notice.includes('Message delivery failed for teammate "x"') && notice.includes("Teammate x is not ready")));
			assert.equal(await main.statusOf("x"), undefined, "A late delivery error must not resurrect the removed status.");
			await assert.rejects(main.execute("team_send_message", { targets: ["x"], message: "Gone?" }), /Unknown target "x"/);
			assert.equal(Number(fs.readFileSync(sibling.processIdFile, "utf8")), siblingProcess);
			process.kill(siblingProcess, 0);
			main.release();
			await main.waitFor("the same sibling to finish its work", async () => !(await main.listed("y")).active);
			await main.execute("team_send_message", { targets: ["y"], message: "Still there?" });
			await main.waitFor("the same sibling to answer again", () => main.requestsFor("y").length === 3);
		});
	}, 35_000);

	test("removes confirmed-stopped members by session ID or name without changing saved conversations or siblings", async () => {
		await withMain(async (main) => {
			await main.spawn(false, [{ name: "x" }, { name: "y" }, { name: "z" }]);
			const settled = await finishFirstTurns(main, ["x", "y", "z"]);
			await holdBusyRun(main);
			const stop = main.stopForQuit();
			main.release();
			await stop;
			const dormant = savedTeam(main);
			const interrupted = { mainSessionId: "update-main", teammates: ["x", "y", "z"], working: ["x"] };
			assert.deepEqual(dormant.interrupted, interrupted);
			const first = settled.get("x")!.teammate;
			const last = settled.get("z")!.teammate;
			const firstHistory = fs.readFileSync(first.sessionFile);
			const lastHistory = fs.readFileSync(last.sessionFile);
			const result = await main.execute("team_remove_teammates", { team: dormant.id, teammates: [first.teammateId, "z", "x"] });
			assert.deepEqual(result.details, {
				teamName, teamId: dormant.id,
				removed: [
					{ name: "x", teammateId: first.teammateId, sessionFile: first.sessionFile },
					{ name: "z", teammateId: last.teammateId, sessionFile: last.sessionFile },
				],
				teammates: [{ name: "y", teammateId: settled.get("y")!.teammate.teammateId, live: false, active: false }],
				instruction: "Each removed teammate's conversation stays in its sessionFile. Remaining teammates are not told; message them if they relied on it.",
			});
			const saved = savedTeam(main);
			assert.deepEqual(saved.members, dormant.members.filter(({ name }) => name === "y"));
			assert.deepEqual(saved.interrupted, { ...interrupted, teammates: ["y"], working: [] });
			assert.deepEqual(fs.readFileSync(first.sessionFile), firstHistory);
			assert.deepEqual(fs.readFileSync(last.sessionFile), lastHistory);
			const resumed = await main.execute("team_resume", { team: dormant.id, startIdle: true });
			assert.deepEqual((resumed.details.teammates as TeammateRecord[]).map(({ name }) => name), ["y"]);
		});
	});

	test("retains membership if an idle manager's Pi has not exited by the stop deadline", async () => {
		await withMain(async (main, directory) => {
			const selected = writeProcessIdRecorder(directory);
			const shutdown = holdPiShutdown(directory, 20_000);
			await main.spawn(false, [{ name: "x", canManageOwnTeams: true, extensionPaths: [selected.extensionPath, shutdown.extensionPath] }]);
			const { teammate, sessionBytes } = (await finishFirstTurns(main)).get("x")!;
			const childProcessId = Number(fs.readFileSync(selected.processIdFile, "utf8"));
			try {
				await assert.rejects(main.execute("team_remove_teammates", { teammates: ["x"] }), {
					message: 'Could not confirm that teammate "x" stopped. Nothing was removed.',
				});
				assert.equal(fs.existsSync(shutdown.started), true);
				process.kill(childProcessId, 0);
				assert.equal((await main.listed()).teammateId, teammate.teammateId);
				assert.deepEqual(savedTeam(main).members.map(({ name }) => name), ["x"]);
				assert.deepEqual(fs.readFileSync(teammate.sessionFile), sessionBytes);
			} finally {
				shutdown.release();
			}
		});
	}, 30_000);

	for (const pending of ["working", "queued"] as const) {
		test(`refuses a ${pending === "working" ? "working teammate" : "teammate with a queued message"} before stopping any member of a batch`, async () => {
			await withMain(async (main) => {
				await main.spawn(false, [{ name: "x" }, { name: "y" }]);
				await finishFirstTurns(main, ["x", "y"]);
				main.holdResponses();
				const send = main.execute("team_send_message", { targets: ["x"], message: "Keep working." });
				if (pending === "working") await main.waitFor("a real busy run", () => main.requestsFor("x").length === 2);
				await assert.rejects(main.execute("team_remove_teammates", { teammates: ["y", "x"] }), {
					message: 'Teammate "x" is working or has queued messages. Wait until it is idle, then remove it. Nothing was removed.',
				});
				await send;
				assert.deepEqual((await main.roster()).map(({ name, live }) => [name, live]), [["x", true], ["y", true]]);
				assert.deepEqual(savedTeam(main).members.map(({ name }) => name), ["x", "y"]);
			});
		});
	}

	test("refuses an idle manager that still owns a running subteam", async () => {
		await withMain(async (main) => {
			await main.spawn(false, [{ name: "x", canManageOwnTeams: true }]);
			const { teammate } = (await finishFirstTurns(main)).get("x")!;
			storeManagedTeam(main, teammate.teammateId, false, "live");
			await assert.rejects(main.execute("team_remove_teammates", { teammates: ["x"] }), {
				message: `Teammate "x" manages running teams: "sub" (team ID: ${teammate.teammateId}-sub). Ask it to shut them down, then remove it. Nothing was removed.`,
			});
			assert.equal((await main.listed()).live, true);
		});
	});

	test("removes a running teammate with pending wakes, says so, and its wakes fire when its session is opened again", async () => {
		await withMain(async (main, directory) => {
			await main.spawn(false);
			const { teammate } = (await finishFirstTurns(main)).get("x")!;
			const now = Date.now();
			const manager = SessionManager.open(teammate.sessionFile);
			for (const [index, message] of ["Check the build.", "Check the deploy."].entries()) {
				manager.appendCustomEntry(reminderType, { sessionId: teammate.teammateId, id: `reminder-${index + 1}`, slug: `calm-otter-${index + 1}`, message, armedAt: new Date(now).toISOString(), wakeAt: new Date(now + 1_000).toISOString(), state: "pending" } satisfies ReminderRecord);
			}
			const history = fs.readFileSync(teammate.sessionFile);
			const result = await main.execute("team_remove_teammates", { teammates: ["x"] });
			assert.deepEqual(Object.keys(JSON.parse(result.content[0]!.text)), ["teamName", "teamId", "removed", "teammates", "status", "pendingWakes", "instruction"]);
			assert.deepEqual(result.details.pendingWakes, ["Removed x. 2 pending wakes stay with its session and fire when the session is opened again."]);
			assert.deepEqual(JSON.parse(result.content[0]!.text).pendingWakes, result.details.pendingWakes);
			assert.equal(result.details.instruction, "Each removed teammate's conversation stays in its sessionFile. Remaining teammates are not told; message them if they relied on it.");
			assert.deepEqual(await main.roster(), []);
			assert.deepEqual(fs.readFileSync(teammate.sessionFile), history);
			await withSessionOpened(main, directory, teammate.sessionFile, async () => {
				for (const message of ["Check the build.", "Check the deploy."]) await main.waitFor(`the wake "${message}" to start a turn`, () => main.modelRequests.some((request) => conversationText(request).includes(message)));
			});
		});
	}, 45_000);

	test("removes a stopped teammate with a wake its own Pi Wake armed, says so, and the wake fires when its session is opened again", async () => {
		await withMain(async (main, directory) => {
			await main.spawn(false, [{ name: "x" }, { name: "y" }]);
			const { teammate } = (await finishFirstTurns(main, ["x", "y"])).get("x")!;
			await main.execute("team_shutdown", { team: teamName });
			let wakeAt = "";
			await withWakeIn(teammate.sessionFile, async (execute) => {
				wakeAt = String((await execute("schedule_wake", { delayMinutes: 0.02, message: "Check the build." })).details.scheduledAt);
			});
			const history = fs.readFileSync(teammate.sessionFile);
			const result = await main.execute("team_remove_teammates", { team: teamName, teammates: ["x"] });
			assert.deepEqual(Object.keys(JSON.parse(result.content[0]!.text)), ["teamName", "teamId", "removed", "teammates", "pendingWakes", "instruction"]);
			assert.deepEqual(result.details.pendingWakes, ["Removed x. 1 pending wake stays with its session and fires when the session is opened again."]);
			assert.deepEqual((result.details.removed as Array<{ name: string }>).map(({ name }) => name), ["x"]);
			assert.deepEqual(savedTeam(main).members.map(({ name }) => name), ["y"]);
			assert.deepEqual(fs.readFileSync(teammate.sessionFile), history);
			await Bun.sleep(Math.max(0, Date.parse(wakeAt) - Date.now() + 50));
			await withSessionOpened(main, directory, teammate.sessionFile, async () => {
				await main.waitFor("the overdue wake to start a turn", () => main.modelRequests.some((request) => /Scheduled wake [a-z]+-[a-z]+: .* late: [\s\S]*Check the build\./.test(conversationText(request))));
			});
		});
	}, 45_000);

	test("counts an unfinished wake_when check of a stopped teammate, and adds nothing when no wake is pending", async () => {
		await withMain(async (main) => {
			await main.spawn(false, [{ name: "x" }, { name: "y" }]);
			const records = await finishFirstTurns(main, ["x", "y"]);
			await main.execute("team_shutdown", { team: teamName });
			const { teammate } = records.get("x")!;
			// Pi Wake's wake_when ledger record ("pi-wake-check"); its outcome wake was never requested.
			SessionManager.open(teammate.sessionFile).appendCustomEntry("pi-wake-check", { sessionId: teammate.teammateId, id: "check-0000000a", slug: "quiet-heron", directory: path.join(main.agentDirectory, "pi-wake", "checks", teammate.teammateId, "check-0000000a"), command: "sleep 60", cwd: main.projectDirectory, timeoutMs: 60_000, launch: { bootId: "test-boot", elapsedMs: 0, wallMs: Date.now() } });
			const removedX = await main.execute("team_remove_teammates", { team: teamName, teammates: ["x"] });
			assert.deepEqual(removedX.details.pendingWakes, ["Removed x. 1 pending wake stays with its session and fires when the session is opened again."]);
			const removedY = await main.execute("team_remove_teammates", { team: teamName, teammates: ["y"] });
			assert.equal("pendingWakes" in removedY.details, false);
			assert.equal("pendingWakes" in JSON.parse(removedY.content[0]!.text), false);
		});
	});

	test("completes a removal whose session file has a torn last line, counting the wakes Pi will load", async () => {
		await withMain(async (main) => {
			await main.spawn(false, [{ name: "x" }, { name: "y" }]);
			const { teammate } = (await finishFirstTurns(main, ["x", "y"])).get("x")!;
			await main.execute("team_shutdown", { team: teamName });
			const now = Date.now();
			SessionManager.open(teammate.sessionFile).appendCustomEntry(reminderType, { sessionId: teammate.teammateId, id: "reminder-1", slug: "calm-otter", message: "Check the build.", armedAt: new Date(now).toISOString(), wakeAt: new Date(now + 3_600_000).toISOString(), state: "pending" } satisfies ReminderRecord);
			fs.appendFileSync(teammate.sessionFile, `{"type":"custom","customType":"${reminderType}","data":{"sessionId":"${teammate.teammateId}","id":"rem`);
			const result = await main.execute("team_remove_teammates", { team: teamName, teammates: ["x"] });
			assert.deepEqual(result.details.pendingWakes, ["Removed x. 1 pending wake stays with its session and fires when the session is opened again."]);
			assert.deepEqual(savedTeam(main).members.map(({ name }) => name), ["y"]);
		});
	});

	test("refuses an unresolved import in a dormant team and cannot remove another session's dormant membership", async () => {
		await withMain(async (main) => {
			await main.spawn(false);
			await finishFirstTurns(main);
			await main.execute("team_shutdown", { team: teamName });
			const dormant = savedTeam(main);
			const [teammate] = dormant.members;
			writeTeamManifest({ ...dormant, members: [{ ...teammate, importPending: true }] });
			await assert.rejects(main.execute("team_remove_teammates", { team: dormant.id, teammates: ["x"] }), {
				message: `Session(s) ${teammate.teammateId} at ${teammate.sessionFile}: import pending in team ${dormant.id}, main ${dormant.originMainSessionId}, project ${dormant.projectDirectory}. Previous child startup is unresolved; not removed. Nothing was removed.`,
			});
			assert.equal(savedTeam(main).members[0]!.importPending, true);
			writeTeamManifest({ ...dormant, originMainSessionId: "another-main-session" });
			await assert.rejects(main.execute("team_remove_teammates", { team: dormant.id, teammates: ["x"] }), /Unknown team:/);
			assert.deepEqual(savedTeam(main).members, dormant.members);
			writeTeamManifest(dormant);
			main.forgetSessionIdentity();
			await assert.rejects(main.execute("team_remove_teammates", { team: dormant.id, teammates: ["x"] }), {
				message: "team_remove_teammates requires a persistent main session to change a stopped team",
			});
			assert.deepEqual(savedTeam(main), dormant);
		});
	});

	test("refuses an unresolved startup without interrupting registration", async () => {
		await withMain(async (main, directory) => {
			await main.spawn(false);
			await finishFirstTurns(main);
			const extensionPath = path.join(directory, "held-startup.ts");
			const loading = path.join(directory, "loading");
			const continueStartup = path.join(directory, "continue-startup");
			fs.writeFileSync(extensionPath, `import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(loading)}, "");
const deadline = Date.now() + 5000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(${JSON.stringify(continueStartup)}) && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 10);
export default function () {}`);
			const start = main.execute("team_add_teammates", { team: teamName, teammates: [{ name: "y", systemPrompt: "Answer.", model: "local/a", thinking: "low", extensionPaths: [extensionPath] }], startIdle: true });
			void start.catch(() => undefined);
			try {
				await main.waitFor("the new Pi to load its extension before registering", () => fs.existsSync(loading));
				await assert.rejects(main.execute("team_remove_teammates", { teammates: ["y"] }), {
					message: 'Teammate "y" is still starting. Remove it once it is ready. Nothing was removed.',
				});
			} finally {
				fs.writeFileSync(continueStartup, "");
				await start;
			}
			assert.deepEqual((await main.roster()).map(({ name, live }) => [name, live]), [["x", true], ["y", true]]);
		});
	});

	test.skipIf(process.platform !== "linux")("refuses a live Herdr Pi and does not infer exit from the dormant flag", async () => {
		await withMain(async (main) => {
			await main.spawn(false, [{ name: "x", showOnHerdrPane: true }]);
			await finishFirstTurns(main);
			const current = savedTeam(main);
			await assert.rejects(main.execute("team_remove_teammates", { teammates: ["x"] }), {
				message: 'Teammate "x" runs in a Herdr pane, where main cannot confirm that its Pi stops. Remove it after its Pi exits. Nothing was removed.',
			});
			assert.equal((await main.listed()).live, true);
			await main.execute("team_shutdown", { team: teamName });
			await assert.rejects(main.execute("team_remove_teammates", { team: current.id, teammates: ["x"] }), {
				message: 'Could not confirm that teammate "x" stopped. Nothing was removed.',
			});
			assert.deepEqual(savedTeam(main).members.map(({ name }) => name), ["x"]);
		}, true);
	});
});

test.skipIf(process.env.PI_SIMPLE_TEAM_TEST_REAL_PI !== "1")("startup error tail: RPC exits promptly while a descendant keeps stderr open", async () => {
	await withMain(async (main, directory) => {
		const extension = path.join(directory, "stderr-holder.ts");
		const recordFile = path.join(directory, "holder.json");
		fs.writeFileSync(extension, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
export default () => {
	const holder = spawn("sleep", ["40"], { stdio: ["ignore", "ignore", "inherit"] });
	holder.unref();
	writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ pid: holder.pid, started: Date.now() }));
	process.stderr.write("Error: STDERR_BEFORE_EXIT\\n");
	throw new Error("SYNTHETIC_STDERR_HELD_OPEN");
};`);
		try {
			await assert.rejects(main.spawn(true, [{ name: "x", extensionPaths: [extension] }]), (error: Error) => {
				const { pid, started } = JSON.parse(fs.readFileSync(recordFile, "utf8")) as { pid: number; started: number };
				const elapsed = Date.now() - started;
				assert.match(error.message, /^x exited \(code=1, signal=null\)/);
				assert.match(error.message, /Pi startup output:[\s\S]*Error: STDERR_BEFORE_EXIT[\s\S]*Failed to load extension[^\n]*SYNTHETIC_STDERR_HELD_OPEN/);
				assert.ok(elapsed < 1_500, `Exit should reach main in about one second even with inherited stderr; took ${elapsed} ms since the extension threw.`);
				process.kill(pid, 0);
				return true;
			});
		} finally {
			if (fs.existsSync(recordFile)) {
				const { pid } = JSON.parse(fs.readFileSync(recordFile, "utf8")) as { pid: number };
				process.kill(pid, "SIGTERM");
			}
		}
	});
}, 40_000);

for (const transport of ["RPC", "Herdr"] as const) {
	const herdr = transport === "Herdr";
	for (const loadPhase of ["module", "factory"] as const) {
		for (const option of ["extensionPaths", "piCliArgs"] as const) {
			test.skipIf(process.env.PI_SIMPLE_TEAM_TEST_REAL_PI !== "1" || (herdr && process.platform !== "linux"))(`startup error tail: ${transport} ${loadPhase} via ${option}`, async () => {
				await withMain(async (main, directory) => {
					const marker = `SYNTHETIC_${loadPhase.toUpperCase()}_FAILURE`;
					const write = `process.stderr.write("STALE_STARTUP_LINE\\n" + ("Error: " + "x".repeat(80) + "\\n").repeat(35));\nwriteSync(1, "TEE_STDOUT_NOT_STARTUP_ERROR\\n");\n`;
					const failure = `${write}throw new Error(${JSON.stringify(marker)});`;
					const extension = path.join(directory, "throw-at-load.ts");
					const body = loadPhase === "module" ? `${failure}\nexport default () => {};` : `export default () => { ${failure} };`;
					fs.writeFileSync(extension, `import { writeSync } from "node:fs";\n${body}`);
					const options = option === "extensionPaths" ? { extensionPaths: [extension] } : { piCliArgs: ["-e", extension] };
					await assert.rejects(main.spawn(true, [{ name: "x", showOnHerdrPane: herdr, ...options }]), (error: Error) => {
						assert.match(error.message, herdr ? /Timed out waiting for teammate x to register/ : /x exited \(code=1, signal=null\)/);
						assert.match(error.message, new RegExp(`Failed to load extension[^\\n]*${marker}`), "The tool error needs Pi's own diagnostic, not just exit or timeout.");
						const tail = error.message.split("\n\nPi startup output:\n")[1]!;
						assert.ok(Buffer.byteLength(tail) <= 2048 && tail.split("\n").length <= 20, "The diagnostic must be bounded by both size and line count.");
						assert.doesNotMatch(tail, /STALE_STARTUP_LINE|TEE_STDOUT_NOT_STARTUP_ERROR/);
						if (!herdr) assert.match(tail, /Hint: Start without extensions using "pi -ne"\.$/, "Capture Pi's last diagnostic, not only the first stderr chunk.");
						return true;
					});
					assert.deepEqual((await main.execute("team_list", { includeDormantTeams: true })).details.teams, [], "Failed starts must still roll back the team.");
				}, herdr);
			}, 45_000);
		}
	}
}

for (const transport of ["RPC", "Herdr"] as const) {
	const herdr = transport === "Herdr";
	test.skipIf(process.env.PI_SIMPLE_TEAM_TEST_REAL_PI !== "1" || (herdr && process.platform !== "linux"))(`piCliArgs: ${transport} preserves each teammate's loadout through explicit and automatic restarts`, async () => {
		await withMain(async (main, directory) => {
			const inbox = "plannotator_inbox";
			const extensionDirectory = path.join(main.agentDirectory, "extensions");
			fs.mkdirSync(extensionDirectory);
			writeToolExtension(extensionDirectory, inbox);
			const keeperDirectory = path.join(directory, "an extension's files");
			fs.mkdirSync(keeperDirectory);
			const keeper = writeToolExtension(keeperDirectory, "explicit_keeper");
			const args = ["--exclude-tools", inbox, "--thinking", "high", "--provider", "local", "--model", "a", "--models", "local/b"];
			await main.spawn(false, [{ name: "x", model: undefined, thinking: undefined, piCliArgs: args }, { name: "y" }].map((member) => ({ ...member, showOnHerdrPane: herdr })));
			await finishFirstTurns(main, ["x", "y"]);
			const original = await main.listed();
			assert.deepEqual(original.piCliArgs, args);
			assert.equal((await main.listed("y")).piCliArgs, undefined);
			const defaults = declaredTools(main.requestsFor("y")[0]!).sort();
			assert.ok(defaults.includes(inbox), "The default discovery control must include Inbox.");
			assert.ok(childToolNames.every((tool) => defaults.includes(tool)), `Default tools: ${defaults}`);
			assert.equal(main.requestsFor("y")[0]!.reasoning_effort, "low");
			const filtered = defaults.filter((tool) => tool !== inbox);
			const assertFiltered = (): void => {
				const current = main.requestsFor("x").at(-1)!;
				assert.deepEqual(declaredTools(current).sort(), filtered, "Only the selected teammate's Inbox tool must be removed.");
				assert.equal(current.reasoning_effort, "high", "The CLI thinking option must reach Pi.");
				assert.equal(current.model, "a", "The resolved --model wins over the --models cycling list.");
			};
			assertFiltered();
			const send = async (target = "x"): Promise<ModelRequest> => {
				const prior = main.requestsFor(target).length;
				await main.execute("team_send_message", { targets: [target], message: `Continue ${prior + 1}.` });
				await main.waitFor("the teammate to send its request and settle", async () => main.requestsFor(target).length === prior + 1 && !(await main.listed(target)).active);
				return main.requestsFor(target).at(-1)!;
			};
			const spawnCount = async (): Promise<number> => ((await main.execute("team_log", { targets: [teamName] })).details.entries as Array<{ kind: string }>).filter((entry) => entry.kind === "spawn").length;
			const launches = await spawnCount();
			await assert.rejects(main.execute("team_spawn", { teamName: "refused", commonPrompt: "Answer.", showOnHerdrPanes: herdr, teammates: [
				{ name: "normal", model: "local/a", systemPrompt: "Answer." },
				{ name: "bad", model: "local/a", systemPrompt: "Answer.", piCliArgs: ["--tools", "-team_status"] },
			] }), /Teammate "bad".*required team tool team_status/);
			const teams = (await main.execute("team_list", { includeDormantTeams: true })).details.teams as Array<{ teamName: string }>;
			assert.deepEqual(teams.map(({ teamName }) => teamName), [teamName], "An invalid spawn must leave no new team or reservation.");
			await assert.rejects(main.execute("team_update_teammates", { teammates: [{ teammate: "x", piCliArgs: [] }, { teammate: "y", thinking: "low", piCliArgs: ["--thinking", "high"] }] }), /Teammate "y": Use thinking or --thinking, not both/);
			await assert.rejects(main.execute("team_update_teammates", { teammates: [{ teammate: "x", piCliArgs: ["--tools", "-team_status"] }] }), /Teammate "x".*required team tool team_status/);
			await assert.rejects(main.execute("team_add_teammates", { team: teamName, teammates: [{ name: "z", model: "local/a", systemPrompt: "Answer.", piCliArgs: ["--tools", "-team_status"] }] }), /Teammate "z".*required team tool team_status/);
			assert.equal(await spawnCount(), launches, "Invalid calls must not launch any teammate in the batch.");
			assert.deepEqual((await main.roster()).map(({ name, live }) => ({ name, live })), [{ name: "x", live: true }, { name: "y", live: true }]);
			assert.deepEqual((await main.listed()).piCliArgs, args);

			const stop = async (): Promise<void> => { await main.execute("team_shutdown", { team: teamName }); };
			const resume = async (updates?: JsonRecord[]): Promise<void> => {
				await main.execute("team_resume", { team: teamName, showOnHerdrPanes: herdr, startIdle: true, ...(updates ? { teammateUpdates: updates } : {}) });
				assert.equal((await main.listed()).teammateId, original.teammateId, "Keep the same Pi conversation.");
			};
			await stop();
			await resume();
			await send();
			assertFiltered();
			await main.restartMain();
			assert.match(main.notices.at(-1) ?? "", /reattached/i);
			assert.deepEqual((await main.listed()).piCliArgs, args, "Automatic reattachment loads the saved argv.");
			assert.equal((await main.listed()).teammateId, original.teammateId);
			await send();
			assertFiltered();

			await stop();
			await resume([{ teammate: "x", piCliArgs: [] }]);
			assert.equal((await main.listed()).piCliArgs, undefined);
			assert.deepEqual(declaredTools(await send()).sort(), defaults, "[] restores default discovery on the next process.");
			await main.execute("team_update_teammates", { teammates: [{ teammate: "x", piCliArgs: ["--no-extensions", "--extension", keeper] }] });
			const request = await send();
			assert.ok(declaredTools(request).includes("explicit_keeper"), "An explicit extension path with a space and apostrophe must reach Pi as one argument.");
			assert.ok(childToolNames.every((tool) => declaredTools(request).includes(tool)), "Explicit Simple Team runtime survives --no-extensions.");
			assert.ok(!declaredTools(request).includes(inbox), "The default-discovered extension must not load.");
			assert.match(conversationText(request), /Pi CLI options changed/);
			assert.doesNotMatch(conversationText(request), /--no-extensions|explicit_keeper\.ts/);
			assert.deepEqual(declaredTools(await send("y")).sort(), defaults);

			const sessionId = "cli-selected-session";
			await main.execute("team_add_teammates", { team: teamName, startIdle: true, teammates: [{
				name: "z", systemPrompt: "Answer.", showOnHerdrPane: herdr, piCliArgs: ["--session-id", sessionId, "--model", "local/b"],
			}] });
			assert.equal((await main.listed("z")).teammateId, sessionId, "A CLI session selector takes the normal attachment path.");
			assert.equal((await send("z")).model, "b");
		}, herdr);
	}, 90_000);
}

const rollbackRemedy = "Previous settings restored. The teammate is stopped. Use team_resume without teammateUpdates to restart it.";
const rollbackStatus = { word: "stopped", phrase: "Settings update failed to start" };
const fatalUpdateMarker = "SYNTHETIC_FATAL_UPDATE";

function writeFatalUpdate(directory: string): { extensionPath: string; processIdFile: string } {
	const extensionPath = path.join(directory, "fatal-update.ts");
	const processIdFile = path.join(directory, "failed-update.pid");
	fs.writeFileSync(extensionPath, `import { writeFileSync } from "node:fs";
export default () => {
	writeFileSync(${JSON.stringify(processIdFile)}, String(process.pid));
	throw new Error(${JSON.stringify(fatalUpdateMarker)});
};\n`);
	return { extensionPath, processIdFile };
}

function assertRollbackMessage(message: string, herdr: boolean, held = false): void {
	const theUpdate = held ? "The held settings update" : "The settings update";
	const [header, cause] = message.split("\n");
	assert.equal(header, `${theUpdate} for teammate "x" on team "update" (team ID: update-main-update) failed before the new Pi registered.`);
	assert.equal(cause, herdr ? "Cause: Timed out waiting for teammate x to register" : "Cause: x exited (code=1, signal=null)");
	assert.match(message, new RegExp(`\\n\\nPi startup output:\\nError: Failed to load extension[^\\n]*${fatalUpdateMarker}`));
	assert.equal(message.split("\n").at(-1), rollbackRemedy);
}

async function plainResume(main: Main, prompt: string, herdr: boolean): Promise<ModelRequest> {
	const before = main.requestsFor("x").length;
	await main.execute("team_resume", { team: teamName, teammates: ["x"], resumptionPrompt: prompt, ...(herdr ? { showOnHerdrPanes: true } : {}) }).catch((error: Error) => {
		assert.fail(`Plain team_resume must not repeat the failed update settings: ${error.message}`);
	});
	await main.waitFor("the resumed turn and settlement", async () => main.requestsFor("x").length === before + 1 && !(await main.listed()).active);
	const request = main.requestsFor("x").at(-1)!;
	assert.deepEqual([request.model, request.reasoning_effort], ["a", "low"], "The resumed request must run on the previous model and thinking level.");
	assert.match(conversationText(request), /Answer\.[\s\S]*Done\./, "Plain resume must continue the saved conversation.");
	assert.ok(conversationText(request).includes(prompt));
	assert.doesNotMatch(conversationText(request), /Main changed your configuration/);
	return request;
}

for (const transport of ["RPC", "Herdr"] as const) {
	const herdr = transport === "Herdr";
	test.skipIf(process.env.PI_SIMPLE_TEAM_TEST_REAL_PI !== "1" || (herdr && process.platform !== "linux"))(`settings rollback: plain ${transport} resume after a fatal update`, async () => {
		await withMain(async (main, directory) => {
			const oldTool = writeToolExtension(directory, "old_loadout");
			const excluded = writeToolExtension(directory, "unused_loadout");
			const newTool = writeToolExtension(directory, "new_loadout");
			const oldSettings = { model: "local/a", thinking: "low", extensionPaths: [oldTool, excluded], piCliArgs: ["--exclude-tools", "unused_loadout"] };
			const fatal = writeFatalUpdate(directory);
			await main.spawn(false, [{ name: "x", showOnHerdrPane: herdr, ...oldSettings }]);
			const { sessionBytes, teammate: original } = (await finishFirstTurns(main)).get("x")!;
			const initialTools = declaredTools(main.requestsFor("x")[0]!).sort();
			assert.ok(initialTools.includes("old_loadout") && !initialTools.includes("unused_loadout"));
			const updateError = await main.execute("team_update_teammates", { teammates: [{
				teammate: "x", model: "local/b", thinking: "high",
				extensionPaths: herdr ? [newTool] : [newTool, fatal.extensionPath],
				piCliArgs: herdr ? ["-e", fatal.extensionPath] : ["--no-builtin-tools"],
			}] }).then(() => assert.fail("The fatal extension must stop the new Pi before it registers."), (error: Error) => error.message);
			assert.match(updateError, new RegExp(fatalUpdateMarker), "The failure must come from loading the extension, not Simple Team preflight.");
			const failedProcessId = Number(fs.readFileSync(fatal.processIdFile, "utf8"));
			assert.throws(() => process.kill(failedProcessId, 0), { code: "ESRCH" }, "The replacement Pi must not survive the failed start.");
			const stopped = await main.listed();
			const status = await main.statusOf();
			const manifest = listTeamManifests(main.projectDirectory).manifests.find(({ name }) => name === teamName)!;
			const afterRollback = fs.readFileSync(original.sessionFile);
			const projection = SessionManager.open(original.sessionFile).buildSessionContext();
			const paneClosed = !herdr || fs.readdirSync(path.join(directory, "panes")).some((pane) => {
				const paneDirectory = path.join(directory, "panes", pane);
				return fs.existsSync(path.join(paneDirectory, "pane-closed")) && Number(fs.readFileSync(path.join(paneDirectory, "pi.pid"), "utf8")) === failedProcessId;
			});

			const resumed = await plainResume(main, "Plain resume in the same owner.", herdr);
			assert.deepEqual(declaredTools(resumed).sort(), initialTools, "Plain resume must use the old extensions and CLI tool exclusions.");
			assertRollbackMessage(updateError, herdr);
			assert.ok(paneClosed, "The failed Herdr pane must already be closed when the update rejects.");
			assert.ok(!main.notices.some((notice) => notice.includes("settings update")), "No separate notice for an immediate failure.");
			const { word, phrase } = status;
			assert.deepEqual({ word, phrase }, rollbackStatus);
			assert.equal(manifest.version, 2);
			assert.equal(manifest.state, "active");
			for (const member of [stopped, manifest.members[0]!]) {
				const { model, thinking, extensionPaths, piCliArgs, teammateId, sessionFile, live, active } = member;
				assert.deepEqual({ model, thinking, extensionPaths, piCliArgs, teammateId, sessionFile, live, active }, {
					...oldSettings, teammateId: original.teammateId, sessionFile: original.sessionFile, live: false, active: false,
				}, "The stopped member must already be saved with old settings and the same session.");
			}
			assert.deepEqual(afterRollback.subarray(0, sessionBytes.length), sessionBytes, "The original session bytes are immutable.");
			const appendedSettings = afterRollback.subarray(sessionBytes.length).toString().trim().split("\n").map((line) => JSON.parse(line) as SessionEntry)
				.filter(({ type }) => type === "model_change" || type === "thinking_level_change");
			assert.deepEqual(appendedSettings.map(({ modelId, thinkingLevel }) => modelId ?? thinkingLevel), ["b", "high", "a", "low"]);
			assert.deepEqual([projection.model?.provider, projection.model?.modelId, projection.thinkingLevel], ["local", "a", "low"]);
			assert.equal((await main.listed()).teammateId, original.teammateId);

			await main.execute("team_shutdown", { team: teamName });
			await main.restartMain();
			const restored = await plainResume(main, "Plain resume by a fresh owner.", herdr);
			assert.deepEqual(declaredTools(restored).sort(), initialTools);
			assert.equal((await main.listed()).teammateId, original.teammateId);
		}, herdr);
	}, 90_000);
}

realPi("held settings rollback", () => {
	test("a failed held update sends one notice and only the unaffected peer reattaches", async () => {
		await withMain(async (main, directory) => {
			const fatal = writeFatalUpdate(directory);
			await main.spawn(false, [{ name: "x" }, { name: "y" }]);
			const { teammate: original } = (await finishFirstTurns(main, ["x", "y"])).get("x")!;
			await holdBusyRun(main);
			const result = await main.execute("team_update_teammates", { teammates: [{
				teammate: "x", piCliArgs: ["--model", "local/b", "--thinking", "high", "-e", fatal.extensionPath],
			}] });
			assert.equal((result.details.teammates as TeammateRecord[])[0]!.held, true);
			assert.equal((await main.listed()).model, "local/a");
			assert.ok(!fs.existsSync(fatal.processIdFile), "The held change must wait for the active turn.");
			main.release();
			const notices = () => main.notices.filter((notice) => notice.startsWith("The held settings update"));
			await main.waitFor("the held failure notice", () => notices().length > 0);
			assertRollbackMessage(notices()[0]!, false, true);
			const { word, phrase } = await main.statusOf();
			assert.deepEqual({ word, phrase }, rollbackStatus);
			assert.equal((await main.listed()).live, false);
			assert.equal((await main.listed("y")).live, true);
			await main.restartMain();
			assert.match(main.notices.at(-1) ?? "", /reattached/i);
			assert.deepEqual((await main.roster()).map(({ name, live }) => [name, live]), [["x", false], ["y", true]]);
			const request = await plainResume(main, "Explicit resume after peer reattached.", false);
			assert.match(conversationText(request), /Long task\.[\s\S]*Done\./, "The held update let the busy turn finish.");
			assert.equal((await main.listed()).teammateId, original.teammateId);
			assert.equal(notices().length, 1);
		});
	}, 25_000);
});

realPi("team_update_teammates changes a live teammate in its own conversation", () => {
	test("an idle teammate's next run uses the new model, thinking level and extension after its saved history, and its teammate keeps everything", async () => {
		await withMain(async (main, directory) => {
			await main.spawn(false, [{ name: "x" }, { name: "y" }]);
			const before = await finishFirstTurns(main, ["x", "y"]);
			const extensionPath = writeToolExtension(directory, "updated_probe");
			const result = await main.execute("team_update_teammates", { teammates: [{ teammate: "x", model: "local/b", thinking: "high", extensionPaths: [extensionPath] }] });
			const updated = (result.details.teammates as TeammateRecord[])[0]!;
			assert.deepEqual([updated.name, updated.model, updated.thinking, updated.extensionPaths, updated.held], ["x", "local/b", "high", [extensionPath], false]);
			await main.execute("team_send_message", { targets: ["x", "y"], message: "Second question." });
			await main.waitFor("both second turns", () => main.requestsFor("x").length === 2 && main.requestsFor("y").length === 2);
			const second = main.requestsFor("x")[1]!;
			assert.equal(second.model, "b", "The next run must use the new model.");
			assert.equal(second.reasoning_effort, "high", "The next run must use the new thinking level.");
			assert.ok(declaredTools(second).includes("updated_probe"), `The new extension's tool must load. Declared: ${declaredTools(second)}`);
			assert.match(conversationText(second), /Answer\.[\s\S]*Done\.[\s\S]*Second question\./, "The conversation must continue after the first exchange.");
			assert.match(conversationText(second), /Main changed your configuration: model: local\/b, thinking: high, extensions: \[[^\]]*updated_probe\.ts[^\]]*\]\. You continue in this conversation with these settings\./, "The restarted teammate must learn its new settings.");
			const other = main.requestsFor("y")[1]!;
			assert.deepEqual([other.model, other.reasoning_effort, declaredTools(other).includes("updated_probe")], ["a", "low", false], "The other teammate must keep its settings.");
			assert.match(conversationText(other), /Answer\.[\s\S]*Done\.[\s\S]*Second question\./, "The other teammate must keep its conversation.");
			const after = await main.listed("x");
			assert.equal(after.teammateId, before.get("x")!.teammate.teammateId, "The teammate must keep its session identity.");
			assert.deepEqual(fs.readFileSync(after.sessionFile).subarray(0, before.get("x")!.sessionBytes.length), before.get("x")!.sessionBytes, "The saved history must stay byte-identical.");
			assert.deepEqual([after.model, after.thinking, after.extensionPaths], ["local/b", "high", [extensionPath]], "The saved settings must change.");
			const changes = sessionEntries(after.sessionFile).slice(before.get("x")!.sessionBytes.toString().trim().split("\n").length).filter((entry) => entry.type === "model_change" || entry.type === "thinking_level_change");
			assert.deepEqual(changes.map((entry) => entry.modelId ?? entry.thinkingLevel), ["b", "high"], "The session must record the switch as Pi records one.");
			const otherAfter = await main.listed("y");
			assert.deepEqual([otherAfter.teammateId, otherAfter.model, otherAfter.thinking, otherAfter.extensionPaths], [before.get("y")!.teammate.teammateId, "local/a", "low", undefined]);
			assert.equal(sessionEntries(otherAfter.sessionFile).some((entry) => entry.type === "model_change" && entry.modelId === "b"), false, "The other teammate's session must not change settings.");
		});
	});

	test("a busy teammate finishes its run before the update applies, interrupt: false never aborts it, and main hears when it applies", async () => {
		await withMain(async (main) => {
			await main.spawn(false);
			await finishFirstTurns(main);
			await holdBusyRun(main);
			const result = await main.execute("team_update_teammates", { teammates: [{ teammate: "x", model: "local/b" }] });
			assert.equal((result.details.teammates as TeammateRecord[])[0]!.held, true, "A busy teammate's update must wait.");
			await Bun.sleep(500);
			assert.equal((await main.listed()).model, "local/a", "The update must not apply while the teammate works.");
			main.release();
			await main.waitFor("the update after the run settles", async () => (await main.listed()).model === "local/b" && (await main.listed()).live);
			const stopReasons = fs.readFileSync((await main.listed()).sessionFile, "utf8").match(/"stopReason":"(\w+)"/g);
			assert.deepEqual(stopReasons, ['"stopReason":"stop"', '"stopReason":"stop"'], "The busy run must complete, not abort.");
			await main.waitFor("main's notice", () => main.notices.some((notice) => /held settings update is applied \(model: local\/b\)/.test(notice)));
			await main.execute("team_send_message", { targets: ["x"], message: "After the update." });
			await main.waitFor("the next turn", () => main.modelRequests.length === 3);
			assert.equal(main.modelRequests[2]!.model, "b");
		});
	});

	test("interrupt: true stops the busy run, then applies the update", async () => {
		await withMain(async (main) => {
			await main.spawn(false);
			await finishFirstTurns(main);
			await holdBusyRun(main);
			const result = await main.execute("team_update_teammates", { teammates: [{ teammate: "x", thinking: "high" }], interrupt: true });
			const updated = (result.details.teammates as TeammateRecord[])[0]!;
			assert.deepEqual([updated.held, updated.thinking, updated.live], [false, "high", true]);
			main.release();
			await main.execute("team_send_message", { targets: ["x"], message: "After the update." });
			await main.waitFor("the next turn", () => main.modelRequests.length === 3);
			assert.equal(main.modelRequests[2]!.reasoning_effort, "high");
			assert.match(conversationText(main.modelRequests[2]!), /interrupted your run to update your configuration/, "The teammate must learn why its run stopped.");
		});
	});

	test("a held update keeps a failed run's error status visible after it applies", async () => {
		await withMain(async (main) => {
			await main.spawn(false);
			await finishFirstTurns(main);
			await holdBusyRun(main);
			await main.execute("team_update_teammates", { teammates: [{ teammate: "x", thinking: "high" }] });
			main.failNextResponse();
			main.release();
			await main.waitFor("main's notice that the held update applied", () => main.notices.some((notice) => /held settings update is applied/.test(notice)));
			assert.equal((await main.listed()).thinking, "high");
			const status = await main.statusOf();
			assert.equal(status.word, "error", `The failed run must stay visible after the restart. Got: ${JSON.stringify(status)}`);
		});
	});

	test("rejects unknown teammates, unavailable models and empty updates before changing anything", async () => {
		await withMain(async (main) => {
			await main.spawn(true);
			await main.waitFor("a registered teammate", async () => (await main.listed()).live);
			await assert.rejects(main.execute("team_update_teammates", { teammates: [{ teammate: "nobody", model: "local/b" }] }), /Unknown target "nobody"/);
			await assert.rejects(main.execute("team_update_teammates", { teammates: [{ teammate: "x", model: "local/missing" }] }), /Model "local\/missing" for teammate "x" is not available/);
			await assert.rejects(main.execute("team_update_teammates", { teammates: [{ teammate: "x" }] }), /Teammate "x" has no settings to change/);
			assert.equal((await main.listed()).model, "local/a");
		});
	});
});

realPi("a held update never outlives its teammate's process or its team", () => {
	test("team_shutdown reports a held update it drops, and the next resume keeps the saved settings", async () => {
		await withMain(async (main) => {
			await main.spawn(false);
			await finishFirstTurns(main);
			await holdBusyRun(main);
			await main.execute("team_update_teammates", { teammates: [{ teammate: "x", model: "local/b" }] });
			const shutdown = await main.execute("team_shutdown", { team: teamName });
			assert.deepEqual(shutdown.details.droppedUpdates, [{ name: "x", teammateId: (await main.listed()).teammateId, settings: "model: local/b" }]);
			main.release();
			await main.execute("team_resume", { team: teamName, resumptionPrompt: "Back." });
			await main.waitFor("the resumed turn", () => main.modelRequests.at(-1)?.messages.some((message) => JSON.stringify(message.content).includes("Back.")) ?? false);
			assert.equal(main.modelRequests.at(-1)!.model, "a", "A dropped update must not apply later.");
		});
	});

	test("a teammate that dies with a held update reports it, and a resume with newer settings is not overridden", async () => {
		await withMain(async (main, directory) => {
			const recorder = writeProcessIdRecorder(directory);
			await main.spawn(false, [{ name: "x", extensionPaths: [recorder.extensionPath] }]);
			await finishFirstTurns(main);
			await holdBusyRun(main);
			await main.execute("team_update_teammates", { teammates: [{ teammate: "x", model: "local/b" }] });
			killOwnTeammate(recorder.processIdFile);
			await main.waitFor("the end notice", () => main.notices.some((notice) => /held settings update \(model: local\/b\) was not applied/.test(notice)));
			main.release();
			await main.execute("team_resume", { team: teamName, teammateUpdates: [{ teammate: "x", thinking: "high" }], resumptionPrompt: "Back." });
			await main.waitFor("the resumed turn", () => main.modelRequests.at(-1)?.messages.some((message) => JSON.stringify(message.content).includes("Back.")) ?? false);
			await main.waitFor("an idle resumed teammate", async () => !(await main.listed()).active);
			await Bun.sleep(300);
			const after = await main.listed();
			assert.deepEqual([main.modelRequests.at(-1)!.model, main.modelRequests.at(-1)!.reasoning_effort, after.model, after.thinking], ["a", "high", "local/a", "high"], "The stale held model must not apply.");
		});
	});
});

realPi("a managing teammate is updated only while its own teammates are idle", () => {
	test("the update fails early while one of its teammates works, then succeeds once they are idle and tells it to resume its teams", async () => {
		await withMain(async (main) => {
			await main.spawn(false, [{ name: "x", canManageOwnTeams: true }]);
			const { teammate } = (await finishFirstTurns(main)).get("x")!;
			storeManagedTeam(main, teammate.teammateId, true, "live");
			await assert.rejects(
				main.execute("team_update_teammates", { teammates: [{ teammate: "x", model: "local/b" }] }),
				/Teammate "x" has active teammates: "w" on team "sub"\. Ask it to soft-pause them, because you want to reload its process without cutting them off\. Once it reports them all idle, call team_update_teammates again\./,
			);
			await assert.rejects(main.execute("team_update_teammates", { teammates: [{ teammate: "x", model: "local/b" }], interrupt: true }), /has active teammates/);
			await main.execute("team_send_message", { targets: ["x"], message: "Report." });
			await main.waitFor("the manager settling", async () => main.modelRequests.length === 2 && !(await main.listed()).active);
			await Bun.sleep(300);
			assert.equal((await main.listed()).model, "local/a", "A refused update must not be held for later.");
			await holdBusyRun(main);
			storeManagedTeam(main, teammate.teammateId, false, "live");
			await assert.rejects(main.execute("team_update_teammates", { teammates: [{ teammate: "x", model: "local/b" }] }), /Teammate "x" manages teams and is working, so its update is not held/);
			main.release();
			await main.waitFor("the manager settling again", async () => !(await main.listed()).active);
			const result = await main.execute("team_update_teammates", { teammates: [{ teammate: "x", model: "local/b" }] });
			assert.deepEqual([(result.details.teammates as TeammateRecord[])[0]!.held, (result.details.teammates as TeammateRecord[])[0]!.model], [false, "local/b"]);
			await main.execute("team_send_message", { targets: ["x"], message: "Continue." });
			await main.waitFor("the manager's next turn", () => main.modelRequests.length === 4);
			assert.equal(main.modelRequests[3]!.model, "b");
			assert.match(conversationText(main.modelRequests[3]!), /Main changed your configuration: model: local\/b\.[\s\S]*Your restart stopped the teams you manage: "sub" \(team ID: [^)]+-sub\)\.[\s\S]*Resume them with team_resume when you continue\./, "The restarted manager must learn its settings and which teams to resume.");
		});
	});

	test("a team another main resumed counts as that main's, not the manager's", async () => {
		await withMain(async (main) => {
			await main.spawn(false, [{ name: "x", canManageOwnTeams: true }]);
			const { teammate } = (await finishFirstTurns(main)).get("x")!;
			storeManagedTeam(main, teammate.teammateId, true, "another main");
			const result = await main.execute("team_update_teammates", { teammates: [{ teammate: "x", thinking: "high" }] });
			assert.deepEqual([(result.details.teammates as TeammateRecord[])[0]!.held, (result.details.teammates as TeammateRecord[])[0]!.thinking], [false, "high"]);
		});
	});

	test("teams left active behind a stale lease, as a dead manager leaves them, do not block its update", async () => {
		await withMain(async (main) => {
			await main.spawn(false, [{ name: "x", canManageOwnTeams: true }]);
			const { teammate } = (await finishFirstTurns(main)).get("x")!;
			storeManagedTeam(main, teammate.teammateId, true, "stale");
			const result = await main.execute("team_update_teammates", { teammates: [{ teammate: "x", thinking: "high" }] });
			assert.deepEqual([(result.details.teammates as TeammateRecord[])[0]!.held, (result.details.teammates as TeammateRecord[])[0]!.thinking], [false, "high"]);
		});
	});
});

realPi("team_resume changes stopped teammates as they resume", () => {
	test("a resumed teammate runs on the new settings in its saved conversation, and keeps them on a later resume", async () => {
		await withMain(async (main) => {
			await main.spawn(false);
			const before = (await finishFirstTurns(main)).get("x")!;
			await main.execute("team_shutdown", { team: teamName });
			await assert.rejects(main.execute("team_update_teammates", { team: teamName, teammates: [{ teammate: "x", model: "local/b" }] }), /team_resume/);
			await main.execute("team_resume", { team: teamName, teammateUpdates: [{ teammate: "x", model: "local/b", thinking: "high" }], resumptionPrompt: "You now run on model b." });
			await main.waitFor("the resumed turn", () => main.modelRequests.length === 2);
			assert.deepEqual([main.modelRequests[1]!.model, main.modelRequests[1]!.reasoning_effort], ["b", "high"]);
			assert.match(conversationText(main.modelRequests[1]!), /Answer\.[\s\S]*Done\.[\s\S]*You now run on model b\.[\s\S]*Main changed your configuration: model: local\/b, thinking: high\./, "The resumed teammate must learn its new settings after the resumption prompt.");
			await main.waitFor("an idle resumed teammate", async () => !(await main.listed()).active);
			const after = await main.listed();
			assert.equal(after.teammateId, before.teammate.teammateId);
			assert.deepEqual(fs.readFileSync(after.sessionFile).subarray(0, before.sessionBytes.length), before.sessionBytes);
			assert.deepEqual([after.model, after.thinking], ["local/b", "high"]);
			await main.execute("team_shutdown", { team: teamName });
			await main.execute("team_resume", { team: teamName, resumptionPrompt: "Again." });
			await main.waitFor("the plain resumed turn", () => main.modelRequests.length === 3);
			assert.deepEqual([main.modelRequests[2]!.model, main.modelRequests[2]!.reasoning_effort], ["b", "high"], "A later resume must keep the new settings.");
		});
	});

	test("rejects updates for teammates the call does not resume", async () => {
		await withMain(async (main) => {
			await main.spawn(true);
			await main.waitFor("a registered teammate", async () => (await main.listed()).live);
			await assert.rejects(main.execute("team_resume", { team: teamName, teammateUpdates: [{ teammate: "x", model: "local/b" }] }), /Teammate "x" is running\. Use team_update_teammates/);
		});
	});
});

realPi("team_reload_teammates restarts live teammates with their settings unchanged", () => {
	const idleInstruction = "Reloaded teammates are idle, in their own conversations with their settings unchanged. Use team_send_message to start work.";

	test("an idle teammate reloads into a new Pi on its own session, with its settings and history kept, and comes back idle", async () => {
		await withMain(async (main, directory) => {
			const recorder = writeProcessIdRecorder(directory);
			await main.spawn(false, [{ name: "x", extensionPaths: [recorder.extensionPath] }, { name: "y" }]);
			const before = await finishFirstTurns(main, ["x", "y"]);
			const original = before.get("x")!;
			const oldProcessId = Number(fs.readFileSync(recorder.processIdFile, "utf8"));
			const result = await main.execute("team_reload_teammates", { teammates: ["x"] });
			assert.deepEqual(JSON.parse(result.content[0]!.text).teammates, [{ name: "x", teammateId: original.teammate.teammateId, live: true, active: false, interrupted: false, contextRestored: true }]);
			assert.equal(result.details.instruction, idleInstruction);
			assert.notEqual(Number(fs.readFileSync(recorder.processIdFile, "utf8")), oldProcessId, "The reload must start a new Pi process.");
			assert.throws(() => process.kill(oldProcessId, 0), { code: "ESRCH" }, "The old Pi process must be gone.");
			await Bun.sleep(300);
			assert.equal(main.requestsFor("x").length, 1, "Without resumptionPrompt the reloaded teammate must stay idle.");
			const after = await main.listed();
			assert.deepEqual([after.teammateId, after.model, after.thinking, after.extensionPaths, after.live, after.active], [original.teammate.teammateId, "local/a", "low", [recorder.extensionPath], true, false]);
			assert.deepEqual(fs.readFileSync(after.sessionFile).subarray(0, original.sessionBytes.length), original.sessionBytes, "The saved history must stay byte-identical.");
			assert.equal(sessionEntries(after.sessionFile).slice(original.sessionBytes.toString().trim().split("\n").length).some((entry) => entry.type === "model_change" || entry.type === "thinking_level_change"), false, "A reload must not record a settings change.");
			await main.execute("team_send_message", { targets: ["x"], message: "After the reload." });
			await main.waitFor("the reloaded teammate's next turn", () => main.requestsFor("x").length === 2);
			const next = main.requestsFor("x")[1]!;
			assert.deepEqual([next.model, next.reasoning_effort], ["a", "low"]);
			assert.match(conversationText(next), /Answer\.[\s\S]*Done\.[\s\S]*You are teammate "x" on team "update"\. This session has resumed\.[\s\S]*After the reload\./, "The reloaded teammate continues its conversation after the dated grounding.");
			assert.doesNotMatch(conversationText(next), /Main changed your configuration/);
			assert.equal(main.requestsFor("y").length, 1, "The other teammate is untouched.");
			assert.equal((await main.listed("y")).teammateId, before.get("y")!.teammate.teammateId);
		});
	});

	test("resumptionPrompt arrives after the dated grounding and starts the reloaded teammate's turn", async () => {
		await withMain(async (main) => {
			await main.spawn(false);
			await finishFirstTurns(main);
			const result = await main.execute("team_reload_teammates", { teammates: ["x"], resumptionPrompt: "Check the new extension." });
			assert.equal(result.details.instruction, "Reloaded teammates started work on resumptionPrompt, in their own conversations with their settings unchanged.");
			await main.waitFor("the prompted turn", () => main.requestsFor("x").length === 2);
			assert.match(conversationText(main.requestsFor("x")[1]!), /Done\.[\s\S]*This session has resumed\.[\s\S]*Current time: [\s\S]*Check the new extension\./);
		});
	});

	test("a busy teammate refuses the call and nothing is reloaded; interrupt: true stops its run and reloads it", async () => {
		await withMain(async (main, directory) => {
			const recorder = writeProcessIdRecorder(directory);
			await main.spawn(false, [{ name: "x", extensionPaths: [recorder.extensionPath] }, { name: "y" }]);
			await finishFirstTurns(main, ["x", "y"]);
			const yBefore = await main.listed("y");
			await holdBusyRun(main);
			const processId = fs.readFileSync(recorder.processIdFile, "utf8");
			await assert.rejects(main.execute("team_reload_teammates", { teammates: ["y", "x"] }), {
				message: 'Teammate "x" is working or has messages waiting. Nothing was reloaded. Wait until it is idle, or pass interrupt: true to stop its run and reload it now.',
			});
			assert.equal(fs.readFileSync(recorder.processIdFile, "utf8"), processId, "A refused call must not restart the busy teammate.");
			assert.deepEqual(await main.listed("y"), yBefore, "A refused call must not reload any other selected teammate.");
			const result = await main.execute("team_reload_teammates", { teammates: ["x"], interrupt: true });
			const [row] = result.details.teammates as Array<{ interrupted: boolean; active: boolean }>;
			assert.deepEqual([row!.interrupted, row!.active], [true, false]);
			assert.equal(result.details.instruction, `${idleInstruction} Interrupted teammates were told their run was stopped; tell each one what to continue.`);
			assert.notEqual(fs.readFileSync(recorder.processIdFile, "utf8"), processId);
			main.release();
			await main.execute("team_send_message", { targets: ["x"], message: "Continue." });
			await main.waitFor("the next turn", () => main.requestsFor("x").length === 3);
			assert.match(conversationText(main.requestsFor("x")[2]!), /Main interrupted your run to reload your Pi process\. Your conversation continues after the restart\.[\s\S]*This session has resumed\./);
		});
	});

	test("a later target that gets work while an earlier target restarts is not interrupted without interrupt: true, and gets the work on its new Pi", async () => {
		await withMain(async (main, directory) => {
			const shutdown = holdPiShutdown(directory, 15_000);
			await main.spawn(false, [{ name: "y", extensionPaths: [shutdown.extensionPath] }, { name: "x" }]);
			await finishFirstTurns(main, ["y", "x"]);
			const reload = main.execute("team_reload_teammates", { teammates: ["y", "x"] });
			void reload.catch(() => undefined);
			try {
				await main.waitFor("y's held shutdown", () => fs.existsSync(shutdown.started));
				await holdBusyRun(main, "x");
			} finally {
				shutdown.release();
			}
			const rows = (await reload).details.teammates as Array<{ name: string; interrupted: boolean }>;
			assert.deepEqual(rows.map(({ name, interrupted }) => [name, interrupted]), [["y", false], ["x", false]], "x was interrupted although interrupt was not set.");
			main.release();
			await main.execute("team_send_message", { targets: ["x"], message: "Next." });
			await main.waitFor("x's next turn", () => main.requestsFor("x").length >= 3);
			const next = conversationText(main.requestsFor("x").at(-1)!);
			assert.doesNotMatch(next, /Main interrupted your run to reload your Pi process\./, "x must not be told its run was interrupted.");
			for (const part of ["This session has resumed.", "Long task.", "Next."]) assert.ok(next.includes(part), `x's new Pi must hold "${part}" in its conversation.`);
			assert.match(next, /Long task\.[\s\S]*Done\.[\s\S]*Next\./, "x's run on the message sent during the reload must finish, not be cut by the restart.");
		});
	}, 60_000);

	test.skipIf(process.platform !== "linux")("reloads background and Herdr pane teammates together, each into a new Pi on its own session, with new panes for the pane teammates", async () => {
		await withMain(async (main, directory) => {
			const names = ["a", "b", "p", "q"];
			await main.spawn(false, names.map((name) => ({ name, showOnHerdrPane: name === "p" || name === "q" })));
			const before = await finishFirstTurns(main, names);
			const panes = (): Array<{ id: string; closed: boolean }> => fs.readdirSync(path.join(directory, "panes")).map((id) => ({ id, closed: fs.existsSync(path.join(directory, "panes", id, "pane-closed")) }));
			const panesBefore = panes();
			assert.deepEqual(panesBefore.map(({ closed }) => closed), [false, false]);
			const result = await main.execute("team_reload_teammates", { teammates: names });
			assert.deepEqual((result.details.teammates as Array<{ name: string; teammateId: string; live: boolean; interrupted: boolean; contextRestored: boolean }>).map(({ name, teammateId, live, interrupted, contextRestored }) => [name, teammateId, live, interrupted, contextRestored]),
				names.map((name) => [name, before.get(name)!.teammate.teammateId, true, false, true]));
			const panesAfter = panes();
			assert.ok(panesBefore.every(({ id }) => panesAfter.some((pane) => pane.id === id && pane.closed)), "Each old pane is closed.");
			assert.equal(panesAfter.filter(({ closed }) => !closed).length, 2, "Each pane teammate has one new open pane.");
			await main.execute("team_send_message", { targets: names, message: "After the reload." });
			await main.waitFor("every reloaded teammate's next turn", () => names.every((name) => main.requestsFor(name).length === 2));
			for (const name of names) {
				const text = conversationText(main.requestsFor(name)[1]!);
				assert.match(text, new RegExp(`Done\\.[\\s\\S]*You are teammate "${name}" on team "update"\\. This session has resumed\\.[\\s\\S]*After the reload\\.`), `${name} continues its own conversation after its own grounding.`);
				assert.deepEqual(fs.readFileSync(before.get(name)!.teammate.sessionFile).subarray(0, before.get(name)!.sessionBytes.length), before.get(name)!.sessionBytes);
			}
		}, true);
	}, 60_000);

	test("a held settings update refuses an interrupting reload and points to team_update_teammates", async () => {
		await withMain(async (main) => {
			await main.spawn(false);
			await finishFirstTurns(main);
			await holdBusyRun(main);
			await main.execute("team_update_teammates", { teammates: [{ teammate: "x", thinking: "high" }] });
			await assert.rejects(main.execute("team_reload_teammates", { teammates: ["x"], interrupt: true }), {
				message: 'Teammate "x" has a held settings update (thinking: high). Nothing was reloaded. A reload keeps settings unchanged, so call team_update_teammates with interrupt: true to apply the update now, or wait for its run to settle.',
			});
			assert.equal((await main.listed()).thinking, "low");
		});
	});

	test("a managing teammate's working teammates refuse the call even with interrupt: true", async () => {
		await withMain(async (main) => {
			await main.spawn(false, [{ name: "x", canManageOwnTeams: true }]);
			const { teammate } = (await finishFirstTurns(main)).get("x")!;
			storeManagedTeam(main, teammate.teammateId, true, "live");
			const refusal = `Teammate "x" has active teammates: "w" on team "sub". Nothing was reloaded. Ask it to soft-pause them, because you want to reload its process without cutting them off. interrupt: true does not override this. Once it reports them all idle, call team_reload_teammates again.`;
			await assert.rejects(main.execute("team_reload_teammates", { teammates: ["x"] }), { message: refusal });
			await assert.rejects(main.execute("team_reload_teammates", { teammates: ["x"], interrupt: true }), { message: refusal });
			storeManagedTeam(main, teammate.teammateId, false, "live");
			await main.execute("team_reload_teammates", { teammates: ["x"] });
			await main.execute("team_send_message", { targets: ["x"], message: "Continue." });
			await main.waitFor("the manager's next turn", () => main.requestsFor("x").length === 2);
			assert.match(conversationText(main.requestsFor("x")[1]!), /This session has resumed\.[\s\S]*Your restart stopped the teams you manage: "sub" \(team ID: [^)]+-sub\)\./);
		});
	});

	test("an extension that now fails to load stops the teammate and tells main to resume it", async () => {
		await withMain(async (main, directory) => {
			const extensionPath = path.join(directory, "fatal-update.ts");
			fs.writeFileSync(extensionPath, "export default () => {};\n");
			await main.spawn(false, [{ name: "x", extensionPaths: [extensionPath] }]);
			const { teammate } = (await finishFirstTurns(main)).get("x")!;
			writeFatalUpdate(directory);
			const message = await main.execute("team_reload_teammates", { teammates: ["x"] }).then(() => assert.fail("The broken extension must stop the new Pi before it registers."), (error: Error) => error.message);
			const [header, cause] = message.split("\n");
			assert.equal(header, 'The reload of teammate "x" on team "update" (team ID: update-main-update) failed before the new Pi registered.');
			assert.equal(cause, "Cause: x exited (code=1, signal=null)");
			assert.match(message, new RegExp(`Pi startup output:\\nError: Failed to load extension[^\\n]*${fatalUpdateMarker}`));
			assert.equal(message.split("\n").at(-1), "The teammate is stopped. Use team_resume to restart it.");
			const { word, phrase } = await main.statusOf();
			assert.deepEqual({ word, phrase }, { word: "stopped", phrase: "Reload failed to start" });
			const after = await main.listed();
			assert.deepEqual([after.live, after.teammateId, after.extensionPaths], [false, teammate.teammateId, [extensionPath]]);
		});
	});

	test("a stopped teammate or team refuses the call and points to team_resume", async () => {
		await withMain(async (main, directory) => {
			const recorder = writeProcessIdRecorder(directory);
			await main.spawn(false, [{ name: "x", extensionPaths: [recorder.extensionPath] }, { name: "y" }]);
			await finishFirstTurns(main, ["x", "y"]);
			const yBefore = await main.listed("y");
			killOwnTeammate(recorder.processIdFile);
			await main.waitFor("the killed teammate to stop", async () => !(await main.listed()).live);
			await assert.rejects(main.execute("team_reload_teammates", { teammates: ["y", "x"] }), {
				message: 'Teammate "x" is stopped. Nothing was reloaded. Use team_resume to restart it.',
			});
			assert.deepEqual(await main.listed("y"), yBefore);
			const teamId = savedTeam(main).id;
			await main.execute("team_shutdown", { team: teamName });
			await assert.rejects(main.execute("team_reload_teammates", { team: teamName, teammates: ["x"] }), {
				message: `Team "${teamName}" (team ID: ${teamId}) is stopped. Use team_resume to restart its teammates.`,
			});
		});
	});
});

realPi("a message sent while a teammate restarts arrives after the restart's own messages", () => {
	const restarts = [
		{ name: "reload", startIdle: false, tool: "team_reload_teammates", params: { teammates: ["x"] }, order: /This session has resumed\.[\s\S]*Long task\./ },
		{ name: "settings update", startIdle: false, tool: "team_update_teammates", params: { teammates: [{ teammate: "x", thinking: "high" }] }, order: /Main changed your configuration[\s\S]*Long task\./ },
		{ name: "reload of a teammate that never ran", startIdle: true, tool: "team_reload_teammates", params: { teammates: ["x"] }, order: /You are x, a teammate on team update\.[\s\S]*This session has resumed\.[\s\S]*Long task\./ },
	];
	for (const { name, startIdle, tool, params, order } of restarts) test(name, async () => {
		await withMain(async (main, directory) => {
			const shutdown = holdPiShutdown(directory, 5_000);
			await main.spawn(startIdle, [{ name: "x", extensionPaths: [shutdown.extensionPath] }]);
			if (!startIdle) await finishFirstTurns(main);
			const restart = main.execute(tool, params);
			void restart.catch(() => undefined);
			try {
				await main.waitFor("x's held shutdown", () => fs.existsSync(shutdown.started));
				await main.execute("team_send_message", { targets: ["x"], message: "Long task." });
			} finally {
				shutdown.release();
			}
			await restart;
			const withTask = (): ModelRequest | undefined => main.modelRequests.find((request) => conversationText(request).includes("Long task."));
			await main.waitFor("x's turn on the message", () => withTask() !== undefined);
			assert.match(conversationText(withTask()!), order);
		});
	});
});

realPi("team_resume refuses a resumptionPrompt for a named running teammate (#96)", () => {
	test("nothing is resumed and the running teammate gets nothing; a stopped teammate named alone still resumes with the prompt", async () => {
		await withMain(async (main, directory) => {
			const recorder = writeProcessIdRecorder(directory);
			await main.spawn(false, [{ name: "x" }, { name: "y", extensionPaths: [recorder.extensionPath] }]);
			await finishFirstTurns(main, ["x", "y"]);
			killOwnTeammate(recorder.processIdFile);
			await main.waitFor("the killed teammate to stop", async () => !(await main.listed("y")).live);
			await assert.rejects(main.execute("team_resume", { team: teamName, teammates: ["y", "x"], resumptionPrompt: "Go." }), {
				message: 'Teammate "x" is running, so it would not receive resumptionPrompt. Nothing was resumed. Send it the instructions with team_send_message, and leave it out of teammates.',
			});
			await Bun.sleep(300);
			assert.equal((await main.listed("y")).live, false, "The stopped teammate in the refused call must not resume.");
			assert.deepEqual([main.requestsFor("x").length, main.requestsFor("y").length], [1, 1]);
			await main.execute("team_resume", { team: teamName, teammates: ["y"], resumptionPrompt: "Go." });
			await main.waitFor("the resumed teammate's prompted turn", () => main.requestsFor("y").length === 2);
			assert.match(conversationText(main.requestsFor("y")[1]!), /This session has resumed\.[\s\S]*Go\./);
			assert.equal(main.requestsFor("x").length, 1);
		});
	});

	test("with teammates omitted, a running teammate is left as it is and the stopped one resumes with the prompt", async () => {
		await withMain(async (main, directory) => {
			const recorder = writeProcessIdRecorder(directory);
			await main.spawn(false, [{ name: "x" }, { name: "y", extensionPaths: [recorder.extensionPath] }]);
			await finishFirstTurns(main, ["x", "y"]);
			killOwnTeammate(recorder.processIdFile);
			await main.waitFor("the killed teammate to stop", async () => !(await main.listed("y")).live);
			await main.execute("team_resume", { team: teamName, resumptionPrompt: "Go." });
			await main.waitFor("the resumed teammate's prompted turn", () => main.requestsFor("y").length === 2);
			assert.match(conversationText(main.requestsFor("y")[1]!), /Go\./);
			await Bun.sleep(300);
			assert.equal(main.requestsFor("x").length, 1, "The running teammate is left as it is.");
		});
	});
});
