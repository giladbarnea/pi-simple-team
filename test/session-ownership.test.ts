import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { describe, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";

import { registerChildTools } from "../child-tools.ts";
import { visibleLength } from "../render-support/ansi.ts";
import teamExtension from "../index.ts";
import { useEnvironment, useFakePiPackage } from "./pi-launch.ts";
import type { TeamLogEntry } from "../teamlog.ts";

type JsonRecord = Record<string, unknown>;

type ToolResult = {
	content: Array<{ type: string; text: string }>;
	details?: JsonRecord;
};

type RenderedToolResult = {
	render: (width: number) => string[];
};

type RegisteredTool = {
	name: string;
	description: string;
	promptSnippet?: string;
	parameters: TSchema;
	renderShell?: "self";
	renderCall?: (
		args: JsonRecord,
		theme: { bold: (text: string) => string; fg: (token: string, text: string) => string },
		context: { executionStarted?: boolean; isPartial?: boolean },
	) => RenderedToolResult;
	renderResult?: (
		result: ToolResult,
		options: { expanded: boolean },
		theme: { bold: (text: string) => string; fg: (token: string, text: string) => string },
		context: { args: JsonRecord; isError?: boolean },
	) => RenderedToolResult;
	execute: (
		toolCallId: string,
		params: JsonRecord,
		signal: AbortSignal,
		onUpdate: undefined,
		context: unknown,
	) => Promise<ToolResult>;
};

describe("teammate creation schemas", () => {
	test("rejects obsolete optional teammate fields instead of silently starting with defaults", async () => {
		const host = new ExtensionHost();
		try {
			const schema = host.tools.get("team_spawn")?.parameters.properties.teammates.items;
			assert.ok(schema, "Spawn must expose the teammate input schema.");
			assert.equal(Value.Check(schema, { name: "copier", systemPrompt: "Use inherited context.", model: "fake/fake-model", inheritContext: true }), false, "An obsolete inheritContext flag must not be silently ignored and create a fresh teammate.");
		} finally {
			await host.shutdown();
		}
	});

	test("accept opt-in team oversight and default it to false", async () => {
		const host = new ExtensionHost();
		const spawnSchema = host.tools.get("team_spawn")?.parameters;
		const addSchema = host.tools.get("team_add_teammates")?.parameters;
		assert.ok(spawnSchema, "Expected the extension to register the team_spawn input schema.");
		assert.ok(addSchema, "Expected the extension to register the team_add_teammates input schema.");

		for (const [toolName, schema] of [["team_spawn", spawnSchema], ["team_add_teammates", addSchema]] as const) {
			const teammateSchema = schema.properties.teammates.items;
			const capabilitySchema = teammateSchema.properties.canManageOwnTeams;
			assert.equal(
				capabilitySchema?.default,
				false,
				`Expected ${toolName} to default canManageOwnTeams to false.`,
			);
			assert.equal(
				Value.Check(teammateSchema, { name: "lead", systemPrompt: "Lead.", model: "fake/fake-model", canManageOwnTeams: true }),
				true,
				`Expected ${toolName} to accept canManageOwnTeams=true.`,
			);
			assert.equal(
				Value.Check(teammateSchema, { name: "lead", systemPrompt: "Lead.", model: "fake/fake-model", canManageOwnTeams: "yes" }),
				false,
				`Expected ${toolName} to reject non-boolean canManageOwnTeams values.`,
			);
		}

		await host.shutdown();
	});
});

describe("recursive team oversight", () => {
	test("an opted-in teammate receives parent-team tools and manager tools", async () => {
		const environment = {
			PI_SIMPLE_TEAM_CHILD: "1",
			PI_SIMPLE_TEAM_CALLBACK_URL: "http://127.0.0.1:1/callback",
			PI_SIMPLE_TEAM_CALLBACK_TOKEN: "unused",
			PI_SIMPLE_TEAM_TEAM: "parent-team-id",
			PI_SIMPLE_TEAM_TEAM_NAME: "parent-team",
			PI_SIMPLE_TEAM_MEMBER: "lead", PI_SIMPLE_TEAM_PROCESS: "test-process",
			PI_SIMPLE_TEAM_PARTICIPANTS: JSON.stringify(["lead", "peer"]),
			PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS: "1",
		};
		const restoreEnvironment = useEnvironment(environment);

		let host: ExtensionHost | undefined;
		try {
			host = new ExtensionHost();
			assert.deepEqual(
				[...host.tools.keys()].sort(),
				[
					"get_context_window_usage",
					"schedule_wake",
					"wake_when",
					"list_wakes",
					"cancel_wakes",
					"team_add_teammates",
					"team_list",
					"team_resume",
					"team_remove_teammates",
					"team_shutdown",
					"team_spawn",
					"team_update_teammates",
					"team_reload_teammates",
					"team_log",
					"team_send_message",
					"team_status",
				].sort(),
				"Expected an opted-in teammate to remain a parent-team member and gain the complete manager tool set.",
			);
		} finally {
			restoreEnvironment();
			await host?.shutdown();
		}
	});

	test("a normal teammate receives the wake tools and no team-management tools", async () => {
		const environment = {
			PI_SIMPLE_TEAM_CHILD: "1",
			PI_SIMPLE_TEAM_CALLBACK_URL: "http://127.0.0.1:1/callback",
			PI_SIMPLE_TEAM_CALLBACK_TOKEN: "unused",
			PI_SIMPLE_TEAM_TEAM: "parent-team-id",
			PI_SIMPLE_TEAM_TEAM_NAME: "parent-team",
			PI_SIMPLE_TEAM_MEMBER: "worker", PI_SIMPLE_TEAM_PROCESS: "test-process",
			PI_SIMPLE_TEAM_PARTICIPANTS: JSON.stringify(["worker"]),
			PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS: "0",
		};
		const restoreEnvironment = useEnvironment(environment);
		let host: ExtensionHost | undefined;

		try {
			host = new ExtensionHost();
			assert.deepEqual(
				[...host.tools.keys()].sort(),
				[
					"get_context_window_usage",
					"team_send_message",
					"team_status",
					"schedule_wake",
					"wake_when",
					"list_wakes",
					"cancel_wakes",
				].sort(),
				"Expected a normal teammate to receive its parent-team member tools and the wake tools.",
			);
		} finally {
			restoreEnvironment();
			await host?.shutdown();
		}
	});

	test("an overseeing teammate keeps its communication tools connected to its parent team", async () => {
		const receivedBodies: JsonRecord[] = [];
		const server = http.createServer((request, response) => {
			void (async () => {
				const chunks: Buffer[] = [];
				for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonRecord;
				receivedBodies.push(body);
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify(body.tool === "team_context"
					? { teamName: "parent-team", teamId: "parent-team-id", teammates: [{ name: "lead", teammateId: "lead-id" }, { name: "peer", teammateId: "peer-id" }] }
					: body.tool === "team_status"
					? { teamName: "parent-team", status: {}, view: { working: 2, teammates: { peer: { name: "peer", crashed: true } } } }
					: { published: true, teams: [{ teamName: "parent-team", teamId: "parent-team-id", status: {} }] }));
			})();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string", "Expected the parent-team callback server to listen on a TCP port.");

		const environment = {
			PI_SIMPLE_TEAM_CHILD: "1",
			PI_SIMPLE_TEAM_CALLBACK_URL: `http://127.0.0.1:${address.port}/callback`,
			PI_SIMPLE_TEAM_CALLBACK_TOKEN: "parent-token",
			PI_SIMPLE_TEAM_TEAM: "parent-team-id",
			PI_SIMPLE_TEAM_TEAM_NAME: "parent-team",
			PI_SIMPLE_TEAM_MEMBER: "lead", PI_SIMPLE_TEAM_PROCESS: "test-process",
			PI_SIMPLE_TEAM_PARTICIPANTS: JSON.stringify(["lead", "peer"]),
			PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS: "1",
		};
		const restoreEnvironment = useEnvironment(environment);
		let host: ExtensionHost | undefined;

		try {
			host = new ExtensionHost();
			await host.execute("team_send_message", { targets: ["peer"], message: "Update the parent team." });
			const status = await host.executeResult("team_status", { gerund: "coordinating", phrase: "Managing a child team." });
			assert.deepEqual([status.details, JSON.parse(status.content[0]!.text)], [{ teamName: "parent-team", status: {}, working: 2, teammates: { peer: { name: "peer", crashed: true } } }, { teamName: "parent-team", status: {} }], "How many teammates work and which one crashed is for the terminal row, not for the agent.");
			assert.deepEqual(
				receivedBodies,
				[
					{ token: "parent-token", team: "parent-team-id", from: "lead", process: "test-process", tool: "team_context", args: {} },
					{
						token: "parent-token",
						team: "parent-team-id",
						from: "lead",
						process: "test-process",
						tool: "team_send_message",
						args: { targets: ["peer-id"], message: "Update the parent team.", interrupt: [] },
					},
					{
						token: "parent-token",
						team: "parent-team-id",
						from: "lead",
						process: "test-process",
						tool: "team_status",
						args: { gerund: "coordinating", phrase: "Managing a child team." },
					},
				],
				"Expected communication tools without a team selector to use the parent-team callback.",
			);
		} finally {
			restoreEnvironment();
			await host?.shutdown();
			await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		}
	});

	/** Loads a teammate whose main runs 2.0.64 or older: that main never offers main as a target and refuses it in team_send_message, but answers send_main_message. */
	async function withOlderMain(canManageOwnTeams: boolean, run: (send: (params: JsonRecord) => Promise<JsonRecord>, calls: Array<[tool: string, args: JsonRecord]>) => Promise<void>): Promise<void> {
		const calls: Array<[string, JsonRecord]> = [];
		const status = { main: { word: "available", phrase: "Main agent", updated: "now" } };
		const team = { teamName: "parent-team", teamId: "parent-team-id" };
		const answers: Record<string, JsonRecord> = {
			team_context: { ...team, teammates: [{ name: "lead", teammateId: "lead-id" }, { name: "peer", teammateId: "peer-id" }, { name: "gone", teammateId: "gone-id" }, { name: "starting" }] },
			team_send_message: { published: true, teams: [{ ...team, status }], instruction: "Do not wait for replies. Teammates will message you back." },
			send_main_message: { ...team, published: true, status, instruction: "Do not wait for a reply. Continue your work or set your status to explain what you need from main." },
		};
		const server = http.createServer((request, response) => {
			void (async () => {
				const chunks: Buffer[] = [];
				for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				const { tool, args } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tool: string; args: { targets?: string[] } & JsonRecord };
				if (tool !== "team_context") calls.push([tool, args]);
				const refused = args.targets?.some((target) => !["parent-team-id", "lead-id", "peer-id", "starting"].includes(target));
				response.writeHead(refused ? 500 : 200, { "content-type": "application/json" });
				response.end(JSON.stringify(refused ? { error: "Unknown target" } : answers[tool]));
			})();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const restoreEnvironment = useEnvironment({
			PI_SIMPLE_TEAM_CHILD: "1", PI_SIMPLE_TEAM_CALLBACK_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/callback`, PI_SIMPLE_TEAM_CALLBACK_TOKEN: "parent-token",
			PI_SIMPLE_TEAM_TEAM: "parent-team-id", PI_SIMPLE_TEAM_TEAM_NAME: "parent-team", PI_SIMPLE_TEAM_MEMBER: "lead", PI_SIMPLE_TEAM_PROCESS: "test-process", PI_SIMPLE_TEAM_PARTICIPANTS: '["lead","peer","gone"]', PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS: canManageOwnTeams ? "1" : "0",
		});
		const host = new ExtensionHost();
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-older-main-"));
		const context = { cwd: directory, sessionManager: { getCwd: () => directory, getSessionId: () => "lead-id" } } as unknown as ExtensionContext;
		try {
			await run(async (params) => (await host.executeResult("team_send_message", params, context)).details as JsonRecord, calls);
		} finally {
			restoreEnvironment();
			await host.shutdown();
			fs.rmSync(directory, { recursive: true, force: true });
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}

	for (const canManageOwnTeams of [false, true]) {
		const teammate = canManageOwnTeams ? "a managing teammate" : "an ordinary teammate";

		test(`${teammate} reaches a main that still runs an older version, alone or beside a peer`, async () => {
			await withOlderMain(canManageOwnTeams, async (send, calls) => {
				const alone = await send({ targets: ["main"], message: "Report.", interrupt: true });
				const both = await send({ targets: ["main", "peer", "gone"], message: "All of you.", interrupt: ["peer"] }).catch((error: Error) => error.message);
				assert.match(String(both), /Unknown target/, "The fixture's main refuses the peer that is gone.");
				const beside = await send({ targets: ["peer", "main"], message: "Both of you.", interrupt: true });
				assert.deepEqual(calls, [
					["send_main_message", { message: "Report." }],
					["team_send_message", { targets: ["peer-id", "gone-id"], message: "All of you.", interrupt: ["peer-id"] }],
					["team_send_message", { targets: ["peer-id"], message: "Both of you.", interrupt: ["peer-id"] }],
					["send_main_message", { message: "Both of you." }],
				], "Main gets each message once through its own callback, and nothing when the send to the peers is refused.");
				assert.deepEqual([alone, beside].map(({ published, teams }) => ({ published, teams: (teams as JsonRecord[]).map(({ teamName, teamId }) => ({ teamName, teamId })) })), [1, 2].map(() => ({ published: true, teams: [{ teamName: "parent-team", teamId: "parent-team-id" }] })));
				assert.equal(alone.instruction, "Do not wait for a reply. Continue your work or set your status to explain what you need from main.");
				assert.equal(beside.instruction, "Do not wait for replies. Teammates will message you back.");
			});
		});

		test(`${teammate} sends to its team as one target, and to a teammate without an ID yet by name`, async () => {
			await withOlderMain(canManageOwnTeams, async (send, calls) => {
				await send({ targets: ["parent-team"], message: "Everyone." });
				await send({ targets: ["starting"], message: "Welcome.", interrupt: true });
				assert.deepEqual(calls, [
					["team_send_message", { targets: ["parent-team-id"], message: "Everyone.", interrupt: [] }],
					["team_send_message", { targets: ["starting"], message: "Welcome.", interrupt: ["starting"] }],
				]);
			});
		});

		test(`${teammate} sends nothing when a name beside main is unknown or only itself is selected, and the refusal names main`, async () => {
			await withOlderMain(canManageOwnTeams, async (send, calls) => {
				await assert.rejects(send({ targets: ["main", "peer", "coordinator"], message: "All of you." }), /^Error: Unknown target "coordinator"\. Available choices: \[.*\{"name":"main","id":"main"\}\]\./);
				await assert.rejects(send({ targets: ["lead"], message: "Me." }), /Target main to message main\.$/);
				assert.deepEqual(calls, []);
			});
		});
	}

	test("a team cannot be named main, because its teammates could then not reach main", async () => {
		const host = new ExtensionHost();
		try {
			await assert.rejects(host.execute("team_spawn", { teamName: "main", commonPrompt: "Wait.", startIdle: true, teammates: [{ name: "scout", systemPrompt: "Wait.", model: "fake/fake-model" }] }), /"main" is reserved/);
		} finally {
			await host.shutdown();
		}
	});

	test("spawned teammates receive explicit capability values", async () => {
		const fakePi = installFakePi();
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-capability-test-"));
		const logPath = path.join(directory, "capabilities.log");
		const restoreLogPath = useEnvironment({ PI_SIMPLE_TEAM_TEST_CAPABILITY_LOG: logPath });
		const receipt = messageReceipt(2);
		const host = new ExtensionHost(receipt.record);

		try {
			await host.execute("team_spawn", {
				teamName: "recursive-capability-team",
				startIdle: true, commonPrompt: "Capability propagation test.",
				teammates: [
					{ name: "lead", systemPrompt: "Lead.", model: "fake/fake-model", canManageOwnTeams: true },
					{ name: "worker", systemPrompt: "Work.", model: "fake/fake-model" },
				],
			});
			await receipt.wait();

			assert.deepEqual(
				fs.readFileSync(logPath, "utf8").trim().split("\n").sort(),
				["lead=1", "worker=0"],
				"Expected each child runtime to receive its explicit recursive-team capability.",
			);
		} finally {
			await host.shutdown();
			fakePi.restore();
			fs.rmSync(directory, { recursive: true, force: true });
			restoreLogPath();
		}
	});
});

describe("team_log input schema", () => {
	test("accepts only a non-empty kind list containing non-empty strings", async () => {
		const host = new ExtensionHost();
		const schema = host.tools.get("team_log")?.parameters;
		assert.ok(schema, "Expected the extension to register the team_log input schema.");

		assert.equal(Value.Check(schema, { kind: ["send", "error"] }), true, "Expected team_log to accept multiple kinds.");
		assert.equal(Value.Check(schema, { kind: [] }), false, "Expected team_log to reject an empty kind list.");
		assert.equal(Value.Check(schema, { kind: [""] }), false, "Expected team_log to reject an empty kind value.");
		assert.equal(Value.Check(schema, { kind: "send" }), false, "Expected team_log to reject the old string kind value.");

		await host.shutdown();
	});

	test("places scoped model guidance only on the model parameter", async () => {
		const host = new ExtensionHost(() => undefined, [
			{ model: { provider: "openai-codex", id: "gpt-5.6-sol" } },
			{ model: { provider: "anthropic", id: "claude-sonnet-4-6" } },
		]);
		const tool = host.tools.get("team_spawn");
		assert.ok(tool);
		const guidance = "You should probably use one of these user-scoped models: openai-codex/gpt-5.6-sol, anthropic/claude-sonnet-4-6.";
		assert.equal(tool.parameters.properties.teammates.items.properties.model.description.includes(guidance), true, "Model choices belong next to the model parameter.");
		assert.doesNotMatch(`${tool.description} ${tool.promptSnippet ?? ""}`, /gpt-5\.6-sol|claude-sonnet/, "Model choices must not be repeated in tool-level prose.");
		await host.shutdown();
	});

	test("adds environment-based model guidance when the scope is empty", async () => {
		const host = new ExtensionHost();
		const tool = host.tools.get("team_spawn");
		assert.ok(tool);
		const prose = tool.parameters.properties.teammates.items.properties.model.description;
		assert.match(prose, /PI_PROVIDER, PI_MODEL, and PI_REASONING_LEVEL/);
		assert.match(prose, /Confirm with the user before picking any model id/);
		await host.shutdown();
	});

	test("keeps pane configuration guidance on its parameter", async () => {
		const host = new ExtensionHost();
		const tool = host.tools.get("team_spawn");
		assert.ok(tool);
		assert.doesNotMatch(tool.description, /showOnHerdrPanes/);
		assert.doesNotMatch(tool.promptSnippet ?? "", /showOnHerdrPanes/);
		const properties = tool.parameters.properties as Record<string, { description?: string }>;
		assert.match(properties.showOnHerdrPanes?.description ?? "", /Overrides individual teammate Herdr settings/);
		await host.shutdown();
	});
});

type ExtensionEventHandler = (event: JsonRecord, context: unknown) => Promise<unknown> | unknown;

type ScopedModel = {
	model: {
		provider: string;
		id: string;
	};
};

const fakeAvailableModels = [{ provider: "fake", id: "fake-model" }];

type RecordedMessage = {
	customType?: string;
	content?: string;
	display?: boolean;
	details?: {
		team?: string;
		from?: string;
	};
	options?: {
		deliverAs?: "steer" | "followUp" | "nextTurn";
		triggerTurn?: boolean;
	};
};

/** A session's custom entries, shared by the hosts that stand for that session's successive Pi processes. */
type RecordedSession = { id: string; entries: Array<{ type: "custom"; customType: string; data: JsonRecord }> };

class ExtensionHost {
	readonly messages: RecordedMessage[] = [];
	readonly shutdownHandlers: ExtensionEventHandler[] = [];
	readonly sessionStartHandlers: ExtensionEventHandler[] = [];
	readonly tools = new Map<string, RegisteredTool>();
	readonly context: ExtensionContext;

	constructor(onMessage: () => void = () => undefined, scopedModels: ScopedModel[] = [], readonly session: RecordedSession = { id: "session-1", entries: [] }) {
		this.context = {
			scopedModels,
			modelRegistry: { getAvailable: () => fakeAvailableModels, find: () => undefined },
			sessionManager: { getEntries: () => session.entries, getSessionId: () => session.id },
			shutdown: () => undefined,
		} as unknown as ExtensionContext;
		const api = {
			on: (event: string, handler: ExtensionEventHandler) => {
				if (event === "session_shutdown") this.shutdownHandlers.push(handler);
				// Pi reports extension event-handler errors without crashing the session; the harness mirrors that.
				if (event === "session_start") this.sessionStartHandlers.push(handler);
				if (event === "session_start") void Promise.resolve(handler({ reason: "startup" }, this.context)).catch(() => undefined);
			},
			registerCommand: () => undefined,
			getCommands: () => [],
			registerToolRenderer: () => undefined,
			registerMessageRenderer: () => undefined,
			events: { on: () => () => undefined, emit: () => undefined },
			registerTool: (tool: RegisteredTool) => this.tools.set(tool.name, tool),
			getActiveTools: () => [...this.tools.keys()],
			setActiveTools: () => undefined,
			appendEntry: (customType: string, data: JsonRecord) => session.entries.push({ type: "custom", customType, data }),
			sendMessage: (message: RecordedMessage, options: RecordedMessage["options"]) => {
				this.messages.push({ ...message, options });
				onMessage();
			},
		} as unknown as ExtensionAPI;

		teamExtension(api);
	}

	async execute<T extends JsonRecord>(toolName: string, params: JsonRecord): Promise<T> {
		const result = await this.executeResult(toolName, params);
		assert.ok(result.details, `Expected ${toolName} to return structured result details.`);
		return result.details as T;
	}

	async executeResult(toolName: string, params: JsonRecord, context: unknown = this.context): Promise<ToolResult> {
		const tool = this.tools.get(toolName);
		assert.ok(tool, `Expected extension host to register tool ${JSON.stringify(toolName)}.`);
		return tool.execute("test-call", params, new AbortController().signal, undefined, context);
	}

	renderResult(toolName: string, result: ToolResult, args: JsonRecord, view: { expanded?: boolean; width?: number; plain?: boolean; isError?: boolean } = {}): string[] {
		const tool = this.tools.get(toolName);
		assert.ok(tool?.renderResult, `Expected ${toolName} to register a result renderer.`);
		const theme = {
			bold: (text: string) => text,
			fg: (token: string, text: string) => view.plain ? text : `«${token}:${text}»`,
		};
		return tool.renderResult(result, { expanded: view.expanded ?? false }, theme, { args, isError: view.isError, toolCallId: "test-call" }).render(view.width ?? 300);
	}

	async shutdown(): Promise<void> {
		for (const handler of this.shutdownHandlers) {
			await handler({ type: "session_shutdown", reason: "quit" }, {});
		}
	}
}

async function spawnEmptyTeam(host: ExtensionHost, team: string): Promise<void> {
	await host.execute("team_spawn", { teamName: team, startIdle: true, commonPrompt: "Ownership regression test.", teammates: [] });
}

async function shutdownHosts(...hosts: ExtensionHost[]): Promise<void> {
	for (const host of hosts) {
		await host.shutdown();
	}
}

function messageReceipt(expectedCount: number): { record: () => void; wait: () => Promise<void> } {
	let count = 0;
	let resolveWaiter: (() => void) | undefined;

	return {
		record: () => {
			count += 1;
			if (count >= expectedCount) resolveWaiter?.();
		},
		wait: () => {
			if (count >= expectedCount) return Promise.resolve();
			return new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(
					() => reject(new Error(`Expected ${expectedCount} teammate messages, but received ${count}.`)),
					2_000,
				);
				resolveWaiter = () => {
					clearTimeout(timeout);
					resolve();
				};
			});
		},
	};
}

const fakePiScript = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

if (process.argv[2] === "--list-models") {
	process.stdout.write("provider  model  context  max-out  thinking  images\nfake  fake-model  1K  1K  yes  no\n");
	process.exit(0);
}

if (process.env.PI_SIMPLE_TEAM_TEST_CAPABILITY_LOG) {
	fs.appendFileSync(
		process.env.PI_SIMPLE_TEAM_TEST_CAPABILITY_LOG,
		process.env.PI_SIMPLE_TEAM_MEMBER + "=" + String(process.env.PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS) + "\n",
	);
}

const sessionFile = path.join(require("node:os").tmpdir(), "pi-simple-team-fake-" + process.env.PI_SIMPLE_TEAM_MEMBER + "-" + process.pid + ".jsonl");
const sessionId = path.basename(sessionFile, ".jsonl");
const server = http.createServer((request, response) => {
	void (async () => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (body.token !== process.env.PI_SIMPLE_TEAM_CALLBACK_TOKEN) {
			response.writeHead(403);
			response.end();
			return;
		}
		if (body.tool === "get_context_window_usage") {
			response.end(JSON.stringify({ contextUsage: { tokens: 87_000, contextWindow: 272_000, percent: 31.985 } }));
			return;
		}
		if (body.tool === "deliver" && body.args.triggerTurn !== false) {
			await fetch(process.env.PI_SIMPLE_TEAM_CALLBACK_URL, {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ token: process.env.PI_SIMPLE_TEAM_CALLBACK_TOKEN, team: process.env.PI_SIMPLE_TEAM_TEAM, from: process.env.PI_SIMPLE_TEAM_MEMBER, process: process.env.PI_SIMPLE_TEAM_PROCESS, tool: "event", args: { event: { type: "agent_start" } } }),
			});
		}
		response.end(JSON.stringify({ accepted: true }));
	})();
});
server.listen(0, "127.0.0.1", () => {
	const registration = JSON.stringify({
		token: process.env.PI_SIMPLE_TEAM_CALLBACK_TOKEN,
		team: process.env.PI_SIMPLE_TEAM_TEAM,
		from: process.env.PI_SIMPLE_TEAM_MEMBER, process: process.env.PI_SIMPLE_TEAM_PROCESS,
		tool: "register",
		args: { url: "http://127.0.0.1:" + server.address().port + "/deliver", sessionId, sessionFile, model: process.argv[process.argv.indexOf("--model") + 1], thinking: process.argv[process.argv.indexOf("--thinking") + 1], contextPercent: null },
	});
	const request = http.request(process.env.PI_SIMPLE_TEAM_CALLBACK_URL, {
		method: "POST",
		headers: { "content-type": "application/json", "content-length": Buffer.byteLength(registration) },
	}, (response) => response.resume());
	request.on("error", (error) => process.stderr.write(String(error)));
	request.end(registration);
});

setTimeout(() => {
	const body = JSON.stringify({
		token: process.env.PI_SIMPLE_TEAM_CALLBACK_TOKEN,
		team: process.env.PI_SIMPLE_TEAM_TEAM,
		from: process.env.PI_SIMPLE_TEAM_MEMBER, process: process.env.PI_SIMPLE_TEAM_PROCESS,
		tool: "send_main_message",
		args: { message: "callback ownership test" },
	});
	const request = http.request(process.env.PI_SIMPLE_TEAM_CALLBACK_URL, {
		method: "POST",
		headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
	}, (response) => response.resume());
	request.on("error", (error) => process.stderr.write(String(error)));
	request.end(body);
}, 50);

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	input += chunk;
	while (input.includes("\n")) {
		const newline = input.indexOf("\n");
		const line = input.slice(0, newline);
		input = input.slice(newline + 1);
		if (!line.trim()) continue;
		const command = JSON.parse(line);
		const response = {
			type: "response",
			id: command.id,
			command: command.type,
			success: true,
			...(command.type === "get_state" ? { data: { isStreaming: false } } : {}),
			...(command.type === "get_session_stats" ? { data: { contextUsage: { tokens: 87_000, contextWindow: 272_000, percent: 31.985 } } } : {}),
		};
		process.stdout.write(JSON.stringify(response) + "\n");
	}
});
process.stdin.resume();
`;

function installFakePi(): { restore: () => void } {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-team-test-"));
	const executable = path.join(directory, "pi");
	fs.writeFileSync(executable, fakePiScript, { mode: 0o755 });
	const restorePiPackage = useFakePiPackage(directory, "pi");
	const restorePath = useEnvironment({ PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}` });

	return {
		restore: () => {
			restorePiPackage();
			restorePath();
			fs.rmSync(directory, { recursive: true, force: true });
		},
	};
}

describe("reminder integration", () => {
	test("offers oversight reminders after team creation instead of in the reminder snippet", async () => {
		const fakePi = installFakePi();
		const host = new ExtensionHost();
		try {
			const reminder = host.tools.get("schedule_wake");
			assert.ok(reminder, "Managers must receive the reminder tool.");
			assert.equal(reminder.promptSnippet, undefined, "Reminder guidance must not occupy a separate system-prompt snippet.");
			assert.match(reminder.description, /one-shot.*before ending your turn.*arm the next after each check/s, "The tool description must explain one-shot and periodic usage.");
			const result = await host.execute("team_spawn", { teamName: "reminder-guidance", commonPrompt: "Work.", teammates: [{ name: "worker", systemPrompt: "Work.", model: "fake/fake-model" }] });
			assert.match(String(result.instruction), /Ask the leader/, "A successful start must offer the leader oversight checks.");
			assert.match(String(result.instruction), /minutes/, "The oversight offer must suggest an interval in minutes.");
			assert.doesNotMatch(host.tools.get("team_spawn")?.description ?? "", /15 minutes|polling/, "Post-start guidance must not remain in the invocation description.");
		} finally {
			await host.shutdown();
			fakePi.restore();
		}
	});
});

describe("context window usage renderer", () => {
	/** main's get_context_window_usage text as Simple Team v2.0.38 returned it in a real run (team-context receipt). */
	const teamReport = [
		"Teammate fixer (Pi session ID: 01a21dd7-9f40-76f0-8473-8a97c9c8cafc) on team checkout-retry (team ID: 01a21dd7-9f40-750c-8cde-de12d79d779d-checkout-retry) has used 612k tokens out of 1000k available (61%).",
		"Teammate reviewer (Pi session ID: 01a21dd7-9f40-720c-a2ea-bb6452780ca0) on team checkout-retry (team ID: 01a21dd7-9f40-750c-8cde-de12d79d779d-checkout-retry) has used 231k tokens out of 272k available (85%).",
		"Teammate scout (Pi session ID: 01a21dd7-9f40-7185-8862-a4950a016e22) on team checkout-retry (team ID: 01a21dd7-9f40-750c-8cde-de12d79d779d-checkout-retry) has used 38k tokens out of 272k available (14%).",
		"You have used 87k tokens out of 272k available (32%).",
	].join("\n");
	const args = { targets: ["checkout-retry"] };

	test("main's result renders one meter row per agent, without the IDs the model receives", async () => {
		const host = new ExtensionHost();
		try {
			const lines = host.renderResult("get_context_window_usage", { content: [{ type: "text", text: teamReport }], details: {} }, args, { plain: true, width: 110 });
			assert.deepEqual(lines, [
				"● Context Window Usage checkout-retry · 4 agents",
				"  ├─ fixer     ━━━━━━━━━━━━────────  61%  612k of 1M   · 388k left",
				"  ├─ reviewer  ━━━━━━━━━━━━━━━━━───  85%  231k of 272k · 41k left",
				"  ├─ scout     ━━━─────────────────  14%   38k of 272k · 234k left",
				"  └─ main      ━━━━━━──────────────  32%   87k of 272k · 185k left",
			]);
		} finally {
			await host.shutdown();
		}
	});

	test("main's own usage renders as a single main row from the real result", async () => {
		const host = new ExtensionHost();
		try {
			const context = { ...host.context, getContextUsage: () => ({ tokens: 87_000, contextWindow: 272_000, percent: 32 }) };
			const result = await host.executeResult("get_context_window_usage", {}, context);
			assert.equal(result.content[0]!.text, "You have used 87k tokens out of 272k available (32%).", "The model-facing text stays as it was.");
			assert.deepEqual(result.details, {}, "The stored details stay empty.");
			assert.deepEqual(host.renderResult("get_context_window_usage", result, {}, { plain: true }), [
				"● Context Window Usage · 1 agent",
				"  └─ main  ━━━━━━──────────────  32%  87k of 272k · 185k left",
			]);
		} finally {
			await host.shutdown();
		}
	});

	test("a failed query shows the error beside the call, and narrow rows clip", async () => {
		const host = new ExtensionHost();
		try {
			const failed = host.renderResult("get_context_window_usage", { content: [{ type: "text", text: "Teammate scout is not ready" }] }, args, { plain: true, isError: true });
			assert.deepEqual(failed, ["● Context Window Usage · Teammate scout is not ready"]);
			for (const expanded of [false, true]) {
				for (const line of host.renderResult("get_context_window_usage", { content: [{ type: "text", text: teamReport }], details: {} }, args, { plain: true, width: 30, expanded })) {
					assert.ok(visibleLength(line) <= 30, `Expected rows to fit 30 columns (expanded: ${expanded}). Got ${visibleLength(line)}: ${JSON.stringify(line)}`);
				}
			}
		} finally {
			await host.shutdown();
		}
	});
});

describe("lifecycle guidance", () => {
	test("team_spawn keeps skill loading out of its instructions", async () => {
		const fakePi = installFakePi();
		const host = new ExtensionHost();

		try {
			const result = await host.executeResult("team_spawn", {
				teamName: "lifecycle-guidance-team",
				startIdle: true, commonPrompt: "Lifecycle guidance test.",
				teammates: [{ name: "worker", systemPrompt: "Wait.", model: "fake/fake-model" }],
			});
			const content = JSON.parse(result.content[0]!.text) as JsonRecord;

			assert.match(String(content.instruction), /currently idle/, "The result must retain normal lifecycle guidance.");
			assert.doesNotMatch(String(content.instruction), /skill/i, "Skill discovery must come from Pi, not lifecycle instructions.");
			assert.equal(result.details?.instruction, content.instruction, "Rendered and model-facing instructions must match.");
		} finally {
			await host.shutdown();
			fakePi.restore();
		}
	});
});

describe("team ownership across in-process AgentSessions", () => {
	test("retains the full outgoing message in the team log", async () => {
		const fakePi = installFakePi();
		const host = new ExtensionHost();
		const team = "full-message-team";
		const message = `${"Long message body. ".repeat(20)}FINAL_MARKER`;

		try {
			await host.execute("team_spawn", {
				teamName: team,
				startIdle: true, commonPrompt: "Full message test.",
				teammates: [{ name: "reviewer", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
			});
			await host.execute("team_send_message", { targets: ["reviewer"], message });
			const log = await host.execute<{ entries: TeamLogEntry[] }>("team_log", { targets: [team] });
			const send = log.entries.findLast((entry) => entry.kind === "send");
			assert.equal(send?.details?.message, message);
		} finally {
			await host.shutdown();
			fakePi.restore();
		}
	});

	test("the session roster keeps teammate colors consistent across tool renderers", async () => {
		const fakePi = installFakePi();
		const host = new ExtensionHost();
		const team = "color-roster-team";

		try {
			await host.execute("team_spawn", {
				teamName: team,
				startIdle: true, commonPrompt: "Color roster test.",
				teammates: [
					{ name: "implementer", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
					{ name: "reviewer", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
				],
			});
			const statusResult = await host.executeResult("team_status", { team });
			const logResult = await host.executeResult("team_log", { targets: [team] });

			assert.match(
				host.renderResult("team_status", statusResult, { team }).join("\n"),
				/«customMessageLabel:reviewer/,
				"Expected Team Status to use the reviewer color from the session roster.",
			);
			assert.match(
				host.renderResult("team_log", logResult, { team }).join("\n"),
				/«customMessageLabel:reviewer/,
				"Expected Team Log to use the same reviewer color from the session roster.",
			);
		} finally {
			await host.shutdown();
			fakePi.restore();
		}
	});

	test("shutting down another session leaves the owner's team available", async () => {
		const owner = new ExtensionHost();
		const foreignSession = new ExtensionHost();
		const team = "shutdown-owner-team";

		try {
			await spawnEmptyTeam(owner, team);
			await foreignSession.shutdown();

			let status: { teamName: string } | undefined;
			await assert.doesNotReject(async () => {
				status = await owner.execute<{ teamName: string }>("team_status", { team });
			}, "Expected a foreign AgentSession shutdown to leave the owner's team available.");
			assert.equal(status?.teamName, team, `Expected owner to retain ${JSON.stringify(team)} after the foreign session shut down.`);
		} finally {
			await shutdownHosts(owner, foreignSession);
		}
	});

	test("a session lists only teams it owns", async () => {
		const owner = new ExtensionHost();
		const foreignSession = new ExtensionHost();
		const team = "status-owner-team";

		try {
			await spawnEmptyTeam(owner, team);
			const ownerStatus = await owner.execute<{ teams: Array<{ teamName: string }> }>("team_status", {});
			const foreignStatus = await foreignSession.execute<{ teams: Array<{ teamName: string }> }>("team_status", {});

			assert.deepEqual(
				{
					owner: ownerStatus.teams.map((team) => team.teamName),
					foreign: foreignStatus.teams.map((team) => team.teamName),
				},
				{ owner: [team], foreign: [] },
				"Expected each AgentSession to see only teams created through its own extension instance.",
			);
		} finally {
			await shutdownHosts(owner, foreignSession);
		}
	});

	test("a session cannot explicitly shut down another session's team", async () => {
		const owner = new ExtensionHost();
		const foreignSession = new ExtensionHost();
		const team = "explicit-owner-team";

		try {
			await spawnEmptyTeam(owner, team);
			await assert.rejects(
				() => foreignSession.execute("team_shutdown", { team }),
				/Unknown team/,
				"Expected team_shutdown to reject a team owned by another AgentSession.",
			);

			const status = await owner.execute<{ teamName: string }>("team_status", { team });
			assert.equal(status.teamName, team, `Expected rejected foreign shutdown to leave ${JSON.stringify(team)} available to its owner.`);
		} finally {
			await shutdownHosts(owner, foreignSession);
		}
	});

	test("send_main_message callbacks are delivered to the AgentSession that owns the team", async () => {
		const fakePi = installFakePi();
		const receipt = messageReceipt(2);
		const firstOwner = new ExtensionHost(receipt.record);
		const secondOwner = new ExtensionHost(receipt.record);

		try {
			await firstOwner.execute("team_spawn", {
				teamName: "callback-owner-a",
				startIdle: true, commonPrompt: "Callback ownership test.",
				teammates: [{ name: "teammate-a", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
			});
			await secondOwner.execute("team_spawn", {
				teamName: "callback-owner-b",
				startIdle: true, commonPrompt: "Callback ownership test.",
				teammates: [{ name: "teammate-b", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" }],
			});
			await receipt.wait();

			assert.deepEqual(
				{
					firstOwner: firstOwner.messages.map((message) => message.details?.team).sort(),
					secondOwner: secondOwner.messages.map((message) => message.details?.team).sort(),
				},
				{ firstOwner: ["callback-owner-a"], secondOwner: ["callback-owner-b"] },
				"Expected each teammate callback to use the Pi API belonging to its team's owning AgentSession.",
			);
			const firstLog = await firstOwner.execute<{ entries: TeamLogEntry[] }>("team_log", { targets: ["callback-owner-a" ]});
			const received = firstLog.entries.find((entry) => entry.kind === "main_message");
			assert.equal(received?.details?.message, "callback ownership test", "Expected the team log to retain the full incoming message.");
		} finally {
			await shutdownHosts(firstOwner, secondOwner);
			fakePi.restore();
		}
	});
});

describe("context-window reports", () => {
	test("an overseeing teammate reports itself when no descendant targets are given", async () => {
		const environment = {
			PI_SIMPLE_TEAM_CHILD: "1",
			PI_SIMPLE_TEAM_CALLBACK_URL: "http://127.0.0.1:1/callback",
			PI_SIMPLE_TEAM_CALLBACK_TOKEN: "unused",
			PI_SIMPLE_TEAM_TEAM: "parent-team-id",
			PI_SIMPLE_TEAM_TEAM_NAME: "parent-team",
			PI_SIMPLE_TEAM_MEMBER: "lead", PI_SIMPLE_TEAM_PROCESS: "test-process",
			PI_SIMPLE_TEAM_PARTICIPANTS: JSON.stringify(["lead"]),
			PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS: "1",
		};
		const restoreEnvironment = useEnvironment(environment);
		let host: ExtensionHost | undefined;

		try {
			host = new ExtensionHost();
			const context = {
				getContextUsage: () => ({ tokens: 87_000, contextWindow: 272_000, percent: 31.985 }),
			} as ExtensionContext;
			const result = await host.executeResult("get_context_window_usage", {}, context);
			assert.equal(
				result.content[0]?.text,
				"You have used 87k tokens out of 272k available (32%).",
				"Expected an overseeing teammate to retain its no-argument self report.",
			);
		} finally {
			restoreEnvironment();
			await host?.shutdown();
		}
	});

	test("a teammate reports its own context window with no arguments", async () => {
		const tools = new Map<string, RegisteredTool>();
		const api = {
			on: () => undefined,
			registerMessageRenderer: () => undefined,
			registerToolRenderer: () => undefined,
			events: { on: () => () => undefined, emit: () => undefined },
			registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		} as unknown as ExtensionAPI;
		registerChildTools(api, {
			callbackUrl: "http://127.0.0.1:1/callback",
			callbackToken: "unused",
			teamName: "context-team",
			teammateName: "product-head", processId: "test-process",
			participants: ["product-head"],
			canManageOwnTeams: false,
		});
		const tool = tools.get("get_context_window_usage");
		assert.ok(tool, "Expected teammates to register report_context_window.");
		const context = {
			getContextUsage: () => ({ tokens: 87_000, contextWindow: 272_000, percent: 31.985 }),
		} as ExtensionContext;

		const result = await tool.execute("test-call", {}, new AbortController().signal, undefined, context);

		assert.equal(
			result.content[0]?.text,
			"You have used 87k tokens out of 272k available (32%).",
			"Expected the no-argument teammate tool to identify its own report as You.",
		);
	});

	test("main removes repeated teammate targets, preserves teammate order, then reports itself once", async () => {
		const fakePi = installFakePi();
		const host = new ExtensionHost();
		const context = {
			getContextUsage: () => ({ tokens: 43_210, contextWindow: 200_000, percent: 21.605 }),
		} as ExtensionContext;

		try {
			await host.execute("team_spawn", {
				teamName: "context-team",
				startIdle: true, commonPrompt: "Context-window report test.",
				teammates: [
					{ name: "product-head", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
					{ name: "reviewer", systemPrompt: "Wait.", model: "fake/fake-model", thinking: "low" },
				],
			});

			const result = await host.executeResult("get_context_window_usage", { targets: ["reviewer", "product-head", "reviewer"] }, context);

			assert.match(
				result.content[0]?.text,
				/^Teammate reviewer .* has used 87k tokens out of 272k available \(32%\)\.\nTeammate product-head .* has used 87k tokens out of 272k available \(32%\)\.\nYou have used 43k tokens out of 200k available \(22%\)\.$/,
				"Expected one string in target order with main's report last.",
			);
		} finally {
			await host.shutdown();
			fakePi.restore();
		}
	});
});
