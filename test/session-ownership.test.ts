import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { describe, setSystemTime, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";

import { registerChildTools } from "../child-tools.ts";
import { visibleLength } from "../render-support/ansi.ts";
import teamExtension from "../index.ts";
import { useEnvironment, useFakePiPackage } from "./pi-launch.ts";
import { scopedRestore } from "./test-scope.ts";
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
					"schedule_reminder",
					"list_reminders",
					"cancel_reminders",
					"team_add_teammates",
					"team_list",
					"team_resume",
					"team_remove_teammates",
					"team_shutdown",
					"team_spawn",
					"team_update_teammates",
					"team_log",
					"send_main_message",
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

	test("a normal teammate does not receive the manager reminder tool", async () => {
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
			assert.equal(host.tools.has("schedule_reminder"), false, "Expected normal teammates to receive only parent-team member tools.");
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
					? { team: "parent-team", status: {} }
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
			await host.execute("team_status", { gerund: "coordinating", phrase: "Managing a child team." });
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
			registerMessageRenderer: () => undefined,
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

/** Runs `body` with the system clock at `isoTime` in time zone `timeZone`, then restores both. */
async function atLocalTime(timeZone: string, isoTime: string, body: () => Promise<void>): Promise<void> {
	// Bun keeps the last time zone it was given, so deleting TZ would not bring the local zone back. Restore it by name.
	const previousTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const restoreTimeZone = scopedRestore(() => { process.env.TZ = previousTimeZone; });
	process.env.TZ = timeZone;
	setSystemTime(new Date(isoTime));
	try {
		await body();
	} finally {
		setSystemTime();
		restoreTimeZone();
	}
}

describe("schedule_reminder", () => {
	test.each([
		{
			now: "2026-11-07T08:47:00Z",
			delayMinutes: 3665 / 60,
			armed: "It's Nov 7, 2026, 10:47am GMT+2 now. Reminder set in 3665 seconds (1h, 1m and 5s) for Nov 7, 2026, 11:48am GMT+2.",
		},
		{
			now: "2026-07-07T23:30:00Z",
			delayMinutes: 45,
			armed: "It's Jul 8, 2026, 2:30am GMT+3 now. Reminder set in 2700 seconds (45m) for Jul 8, 2026, 3:15am GMT+3.",
		},
		{
			now: "2026-11-07T21:59:30Z",
			delayMinutes: 0.5,
			armed: "It's Nov 7, 2026, 11:59pm GMT+2 now. Reminder set in 30 seconds (30s) for Nov 8, 2026, 12:00am GMT+2.",
		},
	])("arming at $now tells the agent the local time, the delay and the wake time", async ({ now, delayMinutes, armed }) => {
		await atLocalTime("Asia/Jerusalem", now, async () => {
			const host = new ExtensionHost();
			try {
				const result = await host.executeResult("schedule_reminder", { delayMinutes, message: "Check the team." });
				const text = result.content.map((part) => part.text).join("\n");
				const match = /^Armed reminder ([a-z]+-[a-z]+): (.*)$/s.exec(text);
				assert.ok(match, `Expected "Armed reminder <slug-slug>: ...". Got: ${text}`);
				assert.equal(match[2], armed, "Expected the arm text to state the current and wake times in local human-readable form.");
			} finally {
				await host.shutdown();
			}
		});
	});

	test("returns before waking the manager once with its custom message and the time computed at wake", async () => {
		const message = "Check whether the team needs help.";

		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const armedResult = await host.executeResult("schedule_reminder", {
					delayMinutes: 0.002,
					message,
				});
				const result = armedResult.details as { scheduledAt: string; message: string };
				const slug = /^Armed reminder ([a-z]+-[a-z]+):/.exec(armedResult.content[0]?.text ?? "")?.[1];
				assert.ok(slug, `Expected the arm text to name the reminder slug. Got: ${armedResult.content[0]?.text}`);

				assert.equal(host.messages.length, 0, "Expected schedule_reminder to return without waiting for its timer.");
				assert.equal(result.message, message, "Expected the scheduled result to retain the agent-defined message.");
				assert.ok(Number.isFinite(Date.parse(result.scheduledAt)), `Expected an ISO scheduled time. Got: ${result.scheduledAt}`);

				setSystemTime(new Date("2026-11-07T10:52:00Z"));
				await new Promise((resolve) => setTimeout(resolve, 200));

				assert.deepEqual(
					host.messages,
					[
						{
							customType: "pi-simple-team-reminder",
							content: `Reminder ${slug} wake up: it's Nov 7, 2026, 12:52pm GMT+2 now.\n\n${message}`,
							display: false,
							options: { deliverAs: "followUp", triggerTurn: true },
						},
					],
					"Expected one custom follow-up message that names the armed slug, states the time at wake rather than the scheduled time, and carries the custom message.",
				);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("accepts only a positive delay within the single-timer range", async () => {
		const host = new ExtensionHost();
		const schema = host.tools.get("schedule_reminder")?.parameters;
		assert.ok(schema, "Expected managers to receive the schedule_reminder schema.");

		assert.equal(Value.Check(schema, { delayMinutes: 30, message: "Check the team." }), true, "Expected a normal future delay to pass validation.");
		assert.equal(Value.Check(schema, { delayMinutes: 0, message: "Check the team." }), false, "Expected a zero delay to fail validation.");
		assert.equal(Value.Check(schema, { delayMinutes: 35_792, message: "Check the team." }), false, "Expected a delay beyond the runtime timer range to fail validation.");
		assert.equal(Value.Check(schema, { delayMinutes: 30, message: "" }), false, "Expected an empty wake-up message to fail validation.");

		await host.shutdown();
	});

	test("offers oversight reminders after team creation instead of in the reminder snippet", async () => {
		const fakePi = installFakePi();
		const host = new ExtensionHost();
		try {
			const reminder = host.tools.get("schedule_reminder");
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

	test("renders a compact reminder instead of raw result JSON", async () => {
		const host = new ExtensionHost();
		const args = { delayMinutes: 30, message: "Check whether the team needs help." };

		try {
			const tool = host.tools.get("schedule_reminder");
			assert.equal(tool?.renderShell, "self", "Expected schedule_reminder to replace Pi's default tool shell.");
			assert.equal(typeof tool?.renderCall, "function", "Expected schedule_reminder to render its pending call.");
			// Armed at 23:45 UTC, so the due time falls after midnight: a row that is not live always carries its date.
			let lines: string[] = [];
			await atLocalTime("UTC", "2026-11-07T23:45:00Z", async () => {
				lines = host.renderResult("schedule_reminder", await host.executeResult("schedule_reminder", args), args);
			});
			const output = lines.join("\n");

			assert.equal(lines.length, 2, `Expected one stat line and one message line. Got: ${output}`);
			assert.match(lines[0]!, /Schedule Reminder/, `Expected the tool label in the stat line. Got: ${lines[0]}`);
			assert.match(lines[0]!, /for Nov 8, 12:15am/, `Expected the dated due time in the stat line. Got: ${lines[0]}`);
			assert.match(lines[0]!, /~9 tokens/, `Expected the estimated message size in the stat line. Got: ${lines[0]}`);
			assert.match(lines[1]!, /▌/, `Expected the reminder message behind the shared quote bar. Got: ${lines[1]}`);
			assert.match(lines[1]!, new RegExp(args.message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `Expected the custom reminder message in the body. Got: ${lines[1]}`);
			assert.doesNotMatch(output, /scheduledAt|"message"|[{}]/, `Expected no raw result JSON. Got: ${output}`);
		} finally {
			await host.shutdown();
		}
	});

	test("cancels a pending reminder when its session shuts down", async () => {
		const host = new ExtensionHost();

		await host.execute("schedule_reminder", {
			delayMinutes: 0.002,
			message: "This message must not reach a replacement session.",
		});
		await host.shutdown();
		await new Promise((resolve) => setTimeout(resolve, 200));

		assert.equal(host.messages.length, 0, "Expected session shutdown to cancel pending reminders.");
	});
});

describe("list_reminders and cancel_reminders", () => {
	const arm = async (host: ExtensionHost, delayMinutes: number, message: string): Promise<string> => {
		const armed = await host.executeResult("schedule_reminder", { delayMinutes, message });
		return /^Armed reminder ([a-z]+-[a-z]+):/.exec(armed.content[0]!.text)![1]!;
	};
	const payload = async (host: ExtensionHost, tool: string, params: Record<string, unknown> = {}) => JSON.parse((await host.executeResult(tool, params)).content[0]!.text);

	test("list_reminders shows each pending reminder's ID, slug, and absolute and relative times, and drops delivered ones", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const later = await arm(host, 30, "Check the team.");
				await arm(host, 0.002, "Soon.");
				await new Promise((resolve) => setTimeout(resolve, 200));
				assert.deepEqual(await payload(host, "list_reminders"), {
					now: "Nov 7, 2026, 10:47am GMT+2",
					reminders: [{ id: "reminder-1", slug: later, armedAt: "Nov 7, 2026, 10:47am GMT+2 (0s ago)", wakeAt: "Nov 7, 2026, 11:17am GMT+2 (in 30m)" }],
				});
			} finally {
				await host.shutdown();
			}
		});
	});

	test("cancels only named reminders or all: true, and reports cancelled, delivered and unknown", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const first = await arm(host, 30, "First.");
				const second = await arm(host, 45, "Second.");
				const delivered = await arm(host, 0.002, "Delivered.");
				const short = await arm(host, 0.003, "Cancelled before it fires.");
				await host.executeResult("cancel_reminders", { reminders: [short] });
				await new Promise((resolve) => setTimeout(resolve, 300));
				assert.deepEqual(host.messages.map((message) => message.content.split("\n\n").at(-1)), ["Delivered."], "A cancelled reminder never fires.");
				for (const params of [{}, { all: false }, { reminders: [first], all: true }]) {
					await assert.rejects(host.executeResult("cancel_reminders", params), /Nothing was cancelled/, `Expected ${JSON.stringify(params)} to cancel nothing.`);
				}
				assert.equal((await payload(host, "list_reminders")).reminders.length, 2, "A call without a list or all: true must not cancel everything.");
				assert.deepEqual((await payload(host, "cancel_reminders", { reminders: [first, "reminder-3", "no-such"] })).results, [
					{ reminder: first, id: "reminder-1", slug: first, result: "cancelled", message: "First.", wakeAt: "Nov 7, 2026, 11:17am GMT+2" },
					{ reminder: "reminder-3", id: "reminder-3", slug: delivered, result: "delivered" },
					{ reminder: "no-such", result: "unknown" },
				]);
				assert.deepEqual((await payload(host, "cancel_reminders", { all: true })).results, [
					{ id: "reminder-2", slug: second, result: "cancelled", message: "Second.", wakeAt: "Nov 7, 2026, 11:32am GMT+2" },
				]);
				assert.deepEqual((await payload(host, "list_reminders")).reminders, []);
			} finally {
				await host.shutdown();
			}
		});
	});
});

describe("reminder renderers", () => {
	const arm = async (host: ExtensionHost, delayMinutes: number, message: string): Promise<string> => {
		const armed = await host.executeResult("schedule_reminder", { delayMinutes, message });
		return /^Armed reminder ([a-z]+-[a-z]+):/.exec(armed.content[0]!.text)![1]!;
	};
	/** The approved #58 scenario: at 6:30pm GMT+2 on Nov 27, one reminder wakes at 6:45pm, one at Nov 28 9:00am, and one was already delivered. */
	const approvedScenario = async (host: ExtensionHost): Promise<{ today: string; tomorrow: string; delivered: string }> => {
		setSystemTime(new Date("2026-11-27T16:05:00Z"));
		const today = await arm(host, 40, "Check the checkout retry.");
		setSystemTime(new Date("2026-11-27T16:10:00Z"));
		const tomorrow = await arm(host, 890, "Re-run the webhook signature tests after the fixer pushes.");
		const delivered = await arm(host, 0.002, "Delivered.");
		await new Promise((resolve) => setTimeout(resolve, 200));
		setSystemTime(new Date("2026-11-27T16:30:00Z"));
		return { today, tomorrow, delivered };
	};
	const columnOf = (line: string, text: string): number => {
		const column = line.indexOf(text);
		assert.notEqual(column, -1, `Expected ${JSON.stringify(text)} in ${JSON.stringify(line)}.`);
		return column;
	};

	test("list_reminders renders one aligned row per pending reminder instead of raw JSON", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const { today, tomorrow } = await approvedScenario(host);
				const lines = host.renderResult("list_reminders", await host.executeResult("list_reminders", {}), {}, { plain: true, width: 130 });
				const output = lines.join("\n");

				assert.equal(lines.length, 3, `Expected a header and two rows. Got:\n${output}`);
				assert.equal(lines[0], "● List Reminders · 2 pending · now 6:30pm GMT+2");
				assert.match(lines[1]!, new RegExp(`^  ├─ ${today} +reminder-1  wakes 6:45pm +in 15m +armed 6:05pm, 25m ago$`), "A reminder due today shows its time without a date.");
				assert.match(lines[2]!, new RegExp(`^  └─ ${tomorrow} +reminder-2  wakes Nov 28, 9:00am +in 14h and 30m +armed 6:10pm, 20m ago$`), "A reminder due another day shows its date.");
				for (const column of ["reminder-", "wakes ", "in 1"]) {
					assert.equal(columnOf(lines[1]!, column), columnOf(lines[2]!, column), `Expected the ${JSON.stringify(column)} column aligned:\n${output}`);
				}
				assert.equal(lines[1]!.length, lines[2]!.length, `Expected the armed column right-aligned:\n${output}`);
				assert.doesNotMatch(output, /[{}"]/, `Expected no raw result JSON:\n${output}`);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("cancel_reminders renders each outcome with its count, and quotes a cancelled reminder's message", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const { tomorrow, delivered } = await approvedScenario(host);
				const args = { reminders: [tomorrow, delivered, "reminder-9"] };
				const result = await host.executeResult("cancel_reminders", args);
				const lines = host.renderResult("cancel_reminders", result, args, { plain: true, width: 130 });
				const output = lines.join("\n");

				assert.equal(lines.length, 5, `Expected a header, three outcome rows and one quoted message. Got:\n${output}`);
				assert.equal(lines[0], "● Cancel Reminders · 3 requested · 1 cancelled · 1 delivered · 1 unknown");
				assert.match(lines[1]!, new RegExp(`^  ├─ cancelled  ${tomorrow} +reminder-2  was due Nov 28, 9:00am$`));
				assert.equal(lines[2], "  │    ▌ Re-run the webhook signature tests after the fixer pushes.");
				assert.match(lines[3]!, new RegExp(`^  ├─ delivered  ${delivered} +reminder-3  already delivered, nothing to cancel$`));
				assert.match(lines[4]!, /^  └─ unknown    reminder-9 +no reminder with this ID or slug$/);
				assert.equal(columnOf(lines[1]!, "reminder-2"), columnOf(lines[3]!, "reminder-3"), `Expected the ID column aligned:\n${output}`);
				assert.equal(columnOf(lines[1]!, "was due"), columnOf(lines[4]!, "no reminder"), `Expected the note column aligned:\n${output}`);

				const tagged = host.renderResult("cancel_reminders", result, args);
				assert.match(tagged[0]!, /«success:1 cancelled».*«muted:1 delivered».*«warning:1 unknown»/, "Each outcome count carries its outcome's color.");
				assert.match(tagged[4]!, /«warning:reminder-9 *»/, "An unknown identifier is marked as a warning.");
			} finally {
				await host.shutdown();
			}
		});
	});

	test("empty results say so, and all: true counts what it cancelled", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const { today, tomorrow } = await approvedScenario(host);
				const all = { all: true };
				const cancelled = host.renderResult("cancel_reminders", await host.executeResult("cancel_reminders", all), all, { plain: true, width: 130 });
				assert.equal(cancelled[0], "● Cancel Reminders · all pending · 2 cancelled");
				assert.match(cancelled[1]!, new RegExp(`^  ├─ cancelled  ${today} +reminder-1  was due Nov 27, 6:45pm$`));
				assert.match(cancelled[3]!, new RegExp(`^  └─ cancelled  ${tomorrow} +reminder-2  was due Nov 28, 9:00am$`));
				assert.equal(cancelled[4], "       ▌ Re-run the webhook signature tests after the fixer pushes.", "The last row's quote hangs under a blank stem.");

				const nothing = host.renderResult("cancel_reminders", await host.executeResult("cancel_reminders", all), all, { plain: true });
				assert.deepEqual(nothing, ["● Cancel Reminders · all pending", "  └─ nothing to cancel"]);
				const empty = host.renderResult("list_reminders", await host.executeResult("list_reminders", {}), {}, { plain: true });
				assert.deepEqual(empty, ["● List Reminders · 0 pending · now 6:30pm GMT+2", "  └─ no pending reminders"]);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("a failed cancel shows the error beside the call instead of a result", async () => {
		const host = new ExtensionHost();
		try {
			const args = { reminders: ["reminder-1"], all: true };
			const error = await host.executeResult("cancel_reminders", args).then(() => undefined, (failure: Error) => failure);
			assert.ok(error, "Expected reminders together with all: true to fail.");
			const lines = host.renderResult("cancel_reminders", { content: [{ type: "text", text: error.message }] }, args, { plain: true, isError: true });
			assert.deepEqual(lines, [`● Cancel Reminders · 1 requested · ${error.message}`]);
		} finally {
			await host.shutdown();
		}
	});

	test("a narrow list drops the armed column before it clips any wake time, collapsed and expanded", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const { today, tomorrow } = await approvedScenario(host);
				const result = await host.executeResult("list_reminders", {});
				for (const expanded of [false, true]) {
					for (const width of [72, 85]) {
						const lines = host.renderResult("list_reminders", result, {}, { plain: true, width, expanded });
						const output = lines.join("\n");
						assert.match(lines[1]!, new RegExp(`^  ├─ ${today} +reminder-1  wakes 6:45pm +in 15m$`), `Expected the full wake facts without the armed time at ${width} columns (expanded: ${expanded}):\n${output}`);
						assert.match(lines[2]!, new RegExp(`^  └─ ${tomorrow} +reminder-2  wakes Nov 28, 9:00am  in 14h and 30m$`), `Expected the full wake facts without the armed time at ${width} columns (expanded: ${expanded}):\n${output}`);
					}
				}
			} finally {
				await host.shutdown();
			}
		});
	});

	test("collapsed rows clip to a narrow width and preview a long message; expanded rows wrap all of it", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-27T16:00:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const message = ["Line one of the plan.", "Line two.", "Line three.", "Line four.", "Line five ends here."].join("\n");
				const slug = await arm(host, 30, message);
				await arm(host, 60, "Second.");
				const list = await host.executeResult("list_reminders", {});
				const args = { reminders: [slug] };
				const cancel = await host.executeResult("cancel_reminders", args);
				const width = 28;
				for (const expanded of [false, true]) {
					for (const [tool, result, toolArgs] of [["list_reminders", list, {}], ["cancel_reminders", cancel, args]] as const) {
						for (const line of host.renderResult(tool, result, toolArgs, { plain: true, width, expanded })) {
							assert.ok(visibleLength(line) <= width, `Expected ${tool} (expanded: ${expanded}) to fit ${width} columns. Got ${visibleLength(line)}: ${JSON.stringify(line)}`);
						}
					}
				}
				const collapsed = host.renderResult("cancel_reminders", cancel, args, { plain: true }).join("\n");
				assert.match(collapsed, /▌ Line three\.\n.*▌ … 2 more lines · ctrl\+o to expand$/, `Expected a three-line preview and an expand hint:\n${collapsed}`);
				const expanded = host.renderResult("cancel_reminders", cancel, args, { plain: true, width, expanded: true }).join("\n");
				for (const word of ["Line one of", "Line five ends"]) assert.ok(expanded.includes(word), `Expected the expanded message to keep ${JSON.stringify(word)}:\n${expanded}`);
			} finally {
				await host.shutdown();
			}
		});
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

describe("durable reminders", () => {
	const arm = async (host: ExtensionHost, delayMinutes: number, message: string): Promise<string> => {
		const armed = await host.executeResult("schedule_reminder", { delayMinutes, message });
		return /^Armed reminder ([a-z]+-[a-z]+):/.exec(armed.content[0]!.text)![1]!;
	};
	const payload = async (host: ExtensionHost, tool: string, params: Record<string, unknown> = {}) => JSON.parse((await host.executeResult(tool, params)).content[0]!.text);
	/** Stops one Pi process of the session and starts the next on the same session record, as a /reload or restart does. */
	const restart = async (host: ExtensionHost): Promise<ExtensionHost> => {
		await host.shutdown();
		return new ExtensionHost(undefined, [], host.session);
	};
	const settle = (milliseconds = 50) => new Promise((resolve) => setTimeout(resolve, milliseconds));

	test("arming records the reminder in the session with its due time and message", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			const host = new ExtensionHost();
			try {
				const slug = await arm(host, 30, "Check the team.");
				assert.deepEqual(host.session.entries, [{
					type: "custom",
					customType: "pi-simple-team-reminder",
					data: { sessionId: "session-1", id: "reminder-1", slug, message: "Check the team.", armedAt: "2026-11-07T08:47:00.000Z", wakeAt: "2026-11-07T09:17:00.000Z", state: "pending" },
				}]);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("session_start re-arms pending reminders, and list_reminders and cancel_reminders read them", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			let host = new ExtensionHost();
			try {
				const kept = await arm(host, 30, "Kept.");
				const cancelled = await arm(host, 45, "Cancelled.");
				const soon = await arm(host, 0.002, "Fires after the restart.");
				await host.executeResult("cancel_reminders", { reminders: [cancelled] });
				host = await restart(host);
				assert.deepEqual((await payload(host, "list_reminders")).reminders.map((reminder: JsonRecord) => [reminder.id, reminder.slug, reminder.wakeAt]), [
					["reminder-3", soon, "Nov 7, 2026, 10:47am GMT+2 (in 0s)"],
					["reminder-1", kept, "Nov 7, 2026, 11:17am GMT+2 (in 30m)"],
				]);
				await settle(300);
				assert.deepEqual(host.messages.map((message) => message.content), [`Reminder ${soon} wake up: it's Nov 7, 2026, 10:47am GMT+2 now.\n\nFires after the restart.`], "A re-armed reminder that was not yet due fires on time and is not called late.");
				assert.match((await host.executeResult("schedule_reminder", { delayMinutes: 5, message: "New." })).content[0]!.text, /^Armed reminder/);
				assert.deepEqual((await payload(host, "cancel_reminders", { all: true })).results.map((result: JsonRecord) => [result.id, result.result]), [["reminder-1", "cancelled"], ["reminder-4", "cancelled"]], "IDs continue after the restored ones.");
			} finally {
				await host.shutdown();
			}
		});
	});

	test("a reminder that fell due while no process ran fires on start and says how late it is", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			let host = new ExtensionHost();
			try {
				const slug = await arm(host, 30, "Check the team.");
				await host.shutdown();
				setSystemTime(new Date("2026-11-07T10:52:00Z"));
				host = new ExtensionHost(undefined, [], host.session);
				await settle();
				assert.deepEqual(host.messages, [{
					customType: "pi-simple-team-reminder",
					content: `Reminder ${slug} wake up: it's Nov 7, 2026, 12:52pm GMT+2 now. It is 1h and 35m late: it was due at Nov 7, 2026, 11:17am GMT+2.\n\nCheck the team.`,
					display: false,
					options: { deliverAs: "followUp", triggerTurn: true },
				}]);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("firing or cancelling marks the reminder done, so no later start delivers it again", async () => {
		await atLocalTime("Asia/Jerusalem", "2026-11-07T08:47:00Z", async () => {
			let host = new ExtensionHost();
			try {
				await arm(host, 0.002, "Fired.");
				const cancelled = await arm(host, 30, "Cancelled.");
				await arm(host, 45, "Fired late.");
				await host.executeResult("cancel_reminders", { reminders: [cancelled] });
				await settle(300);
				assert.equal(host.messages.length, 1);
				await host.shutdown();
				setSystemTime(new Date("2026-11-07T10:52:00Z"));
				host = new ExtensionHost(undefined, [], host.session);
				await settle();
				assert.deepEqual(host.messages.map((message) => message.content!.split("\n\n").at(-1)), ["Fired late."], "Only the reminder that was still pending fires.");
				for (let start = 0; start < 2; start += 1) {
					host = await restart(host);
					await settle();
					assert.deepEqual(host.messages, [], "A delivered or cancelled reminder is never delivered again.");
					assert.deepEqual((await payload(host, "list_reminders")).reminders, []);
				}
				assert.deepEqual((await payload(host, "cancel_reminders", { reminders: ["reminder-1", "reminder-2", "reminder-3"] })).results.map((result: JsonRecord) => result.result), ["delivered", "cancelled", "delivered"]);
			} finally {
				await host.shutdown();
			}
		});
	});

	test("a second session_start on the same extension instance does not deliver a pending reminder twice", async () => {
		// Pi's RPC switch_session, fork, clone and new_session bind extensions twice, so session_start runs twice on one instance.
		const host = new ExtensionHost();
		try {
			await arm(host, 0.002, "Once.");
			for (const handler of host.sessionStartHandlers) await handler({ reason: "resume" }, host.context);
			await settle(300);
			assert.deepEqual(host.messages.map((message) => message.content!.split("\n\n").at(-1)), ["Once."]);
		} finally {
			await host.shutdown();
		}
	});

	test("a session forked from another does not re-arm the reminders it copied", async () => {
		const host = new ExtensionHost();
		try {
			await arm(host, 0.002, "Belongs to the original session.");
			await host.shutdown();
			const fork = new ExtensionHost(undefined, [], { id: "session-2", entries: [...host.session.entries] });
			try {
				await settle(300);
				assert.deepEqual(fork.messages, []);
				assert.deepEqual((await payload(fork, "list_reminders")).reminders, []);
			} finally {
				await fork.shutdown();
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
