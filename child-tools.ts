import * as http from "node:http";
import * as net from "node:net";
import { defineTool, getMarkdownTheme, type AgentActivityOutcome, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { offerTeamRows } from "./offered-rows.ts";
import { registerSharedTool } from "./shared-renderers.ts";
import { Type } from "typebox";
import { formatContextWindowReport, requireKnownContextUsage } from "./context-window.ts";
import { formatModelReference } from "./model-preflight.ts";
import { lastRecordedModelActivity } from "./resume-message.ts";
import { clickToggledTeamMessages, renderContextUsageCall, renderContextUsageResult, renderTeamMessage, renderTeamToolCall, renderTeamToolResult, teamMessageKey } from "./render.ts";
import { interruptedTeammateIds, onlySenderSelectedError, resolveTargets, targetDescription, interruptDescription, type SelectableTeam, type TeamSelection } from "./team-selection.ts";
import { childToolNames } from "./teammate.ts";

export { childToolNames } from "./teammate.ts";

type JsonRecord = Record<string, unknown>;

const teamMessageType = "pi-simple-team";
const defaultInterruptWaitTimeoutMilliseconds = 25_000;
const lifecycleCallbackRetryAttempts = 3;

/**
 * Pi 1.3 restores the tool loadout recorded in a resumed or forked transcript, and again after /tree. Tools that the
 * transcript turned off stay off, but a teammate always needs its team tools.
 */
function activateChildTools(pi: ExtensionAPI): void {
	const activeTools = pi.getActiveTools();
	const missingTools = childToolNames.filter((name) => !activeTools.includes(name));
	if (missingTools.length > 0) pi.setActiveTools([...activeTools, ...missingTools]);
}

export interface ChildRuntimeConfig {
	callbackUrl: string;
	callbackToken: string;
	teamId?: string;
	teamName: string;
	teammateName: string;
	/** Names this start of the teammate's process to main. */
	processId: string;
	participants: string[];
	canManageOwnTeams: boolean;
	/** Main's own restart started this process, not a spawn, a resume or a reload of the teammate. */
	reattached?: boolean;
	/** The main session that started this teammate. A simulated teammate without one records no breadcrumb. */
	parentSessionId?: string;
	parentSessionFile?: string;
	interruptWaitTimeoutMilliseconds?: number;
}

function requiredEnvironmentVariable(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`Missing ${name}`);
	return value;
}

function readParticipants(): string[] {
	const value = requiredEnvironmentVariable("PI_SIMPLE_TEAM_PARTICIPANTS");
	const participants = JSON.parse(value) as unknown;
	if (!Array.isArray(participants) || participants.some((participant) => typeof participant !== "string")) {
		throw new Error("PI_SIMPLE_TEAM_PARTICIPANTS must be a JSON string array");
	}
	return participants;
}

function readRequiredChildRuntimeConfig(): ChildRuntimeConfig {
	const teamId = requiredEnvironmentVariable("PI_SIMPLE_TEAM_TEAM");
	return {
		callbackUrl: requiredEnvironmentVariable("PI_SIMPLE_TEAM_CALLBACK_URL"),
		callbackToken: requiredEnvironmentVariable("PI_SIMPLE_TEAM_CALLBACK_TOKEN"),
		teamId,
		teamName: requiredEnvironmentVariable("PI_SIMPLE_TEAM_TEAM_NAME"),
		teammateName: requiredEnvironmentVariable("PI_SIMPLE_TEAM_MEMBER"),
		processId: requiredEnvironmentVariable("PI_SIMPLE_TEAM_PROCESS"),
		participants: readParticipants(),
		canManageOwnTeams: process.env.PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS === "1",
		reattached: process.env.PI_SIMPLE_TEAM_REATTACHED === "1",
		parentSessionId: process.env.PI_SIMPLE_TEAM_PARENT_SESSION_ID,
		parentSessionFile: process.env.PI_SIMPLE_TEAM_PARENT_SESSION_FILE,
	};
}

const breadcrumbType = "pi-simple-team-teammate";

/**
 * Names, once in this teammate's own session, the main session and team that started it. It is a custom entry, so it never
 * reaches the model or the TUI. Its sessionId tells the teammate's own breadcrumb from a copy inherited through a later fork.
 */
function recordBreadcrumb(pi: ExtensionAPI, config: ChildRuntimeConfig, context: ExtensionContext): void {
	if (!config.parentSessionId) return;
	const sessionId = context.sessionManager.getSessionId();
	if (context.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === breadcrumbType && (entry.data as { sessionId?: unknown } | undefined)?.sessionId === sessionId)) return;
	pi.appendEntry(breadcrumbType, {
		sessionId,
		parentSessionId: config.parentSessionId,
		parentSessionFile: config.parentSessionFile,
		teamId: config.teamId,
		teamName: config.teamName,
		teammate: config.teammateName,
		createdAt: new Date().toISOString(),
	});
}

/**
 * A teammate process inherits discovered extensions, so it can also discover an installed copy of this package at another path.
 * Only the copy main passed as PI_SIMPLE_TEAM_RUNTIME_PATH registers; another copy stays inert so their tools cannot conflict.
 * Simulated teammates without that variable load every copy.
 */
export function isInertTeamCopy(extensionPath: string): boolean {
	const runtimePath = process.env.PI_SIMPLE_TEAM_RUNTIME_PATH;
	const teammateProcess = process.env.PI_SIMPLE_TEAM_CHILD === "1" || process.env.PI_SIMPLE_TEAM_CHILD === String(process.pid);
	return teammateProcess && runtimePath !== undefined && runtimePath !== extensionPath;
}

/**
 * Main marks only the process it starts with PI_SIMPLE_TEAM_CHILD=1. That process claims the teammate identity for its PID, which
 * survives Pi's in-process reloads and session replacements. Subprocesses inherit the environment, not the claim, so they run as main.
 */
export function readChildRuntimeConfig(): ChildRuntimeConfig | undefined {
	if (process.env.PI_SIMPLE_TEAM_CHILD === "1") process.env.PI_SIMPLE_TEAM_CHILD = String(process.pid);
	if (process.env.PI_SIMPLE_TEAM_CHILD !== String(process.pid)) return undefined;
	return readRequiredChildRuntimeConfig();
}

export async function callParent(config: ChildRuntimeConfig, tool: string, args: JsonRecord, signal?: AbortSignal): Promise<JsonRecord> {
	const response = await fetch(config.callbackUrl, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			token: config.callbackToken,
			team: config.teamId ?? config.teamName,
			from: config.teammateName,
			process: config.processId,
			tool,
			args,
		}),
		signal,
	});

	if (!response.ok) {
		throw new Error(`team runtime rejected ${tool}: ${response.status} ${await response.text()}`);
	}

	return (await response.json()) as JsonRecord;
}

/** The teammate's own team, in which it can also target main. */
export async function parentTeam(config: ChildRuntimeConfig, signal?: AbortSignal): Promise<SelectableTeam> {
	const team = await callParent(config, "team_context", {}, signal) as unknown as SelectableTeam;
	// A teammate that is still starting has no ID yet. Main also takes its name.
	return { ...team, teammates: team.teammates.map(({ name, teammateId = name }) => ({ name, teammateId })), main: true };
}

/**
 * Sends to the selected peers and to main. Main gets its message through a callback of its own, because a main that started
 * before a package update runs older code, which answers that callback but refuses main as a target. A refused send to peers sends main nothing.
 */
export async function sendToParentTeam(config: ChildRuntimeConfig, selection: TeamSelection, message: string, interrupted: ReadonlySet<string>, signal?: AbortSignal): Promise<JsonRecord> {
	const peers = selection.teammates.map((teammate) => teammate.teammateId);
	// Older mains merge listed teammates that have no ID yet, so the whole team goes as one target.
	const targets = selection.wholeTeam ? [selection.team.teamId] : peers;
	const sentToPeers = peers.length > 0 ? await callParent(config, "team_send_message", { targets, message, interrupt: peers.filter((peer) => interrupted.has(peer)) }, signal) : undefined;
	if (!selection.main) return sentToPeers!;
	const { published, instruction, ...team } = await callParent(config, "send_main_message", { message }, signal);
	return sentToPeers ?? { published, teams: [team], instruction };
}

type ShutdownSignal = "SIGHUP" | "SIGTERM";

/** Lives on globalThis, because it belongs to the process: Pi loads this module again on a reload or a session replacement. */
interface ProcessLifeline {
	socket: net.Socket;
	signal?: ShutdownSignal;
}

const lifelineKey: unique symbol = Symbol.for("pi-simple-team.lifeline");
const lifelineHolder = globalThis as { [lifelineKey]?: ProcessLifeline };

/**
 * Main has no process handle for a Herdr pane teammate. This connection stays open for the life of the process, so its close tells main that the process ended.
 * The process also notes the signal that shuts it down in order, because a closed pane arrives as SIGHUP. Pi's interactive mode registers its own handlers for both signals before it loads extensions, so these listeners never replace the default termination.
 */
function holdLifeline(config: ChildRuntimeConfig, port: number): void {
	if (lifelineHolder[lifelineKey]) return;
	const socket = net.connect(port, "127.0.0.1", () => {
		socket.write(`${JSON.stringify({ token: config.callbackToken, team: config.teamId ?? config.teamName, from: config.teammateName, process: config.processId })}\n`);
	});
	// Main closing first must not crash the teammate.
	socket.on("error", () => undefined);
	socket.unref();
	const lifeline: ProcessLifeline = { socket };
	// Prepended, because Pi 1.4 emits session_shutdown from inside its own signal handler.
	for (const signal of ["SIGHUP", "SIGTERM"] as const) process.prependListener(signal, () => { lifeline.signal ??= signal; });
	lifelineHolder[lifelineKey] = lifeline;
}

function toolResult(payload: JsonRecord): { content: [{ type: "text"; text: string }]; details: JsonRecord } {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
		details: payload,
	};
}

/** The parent team's status after setting this teammate's own. Main's `view` part is for the terminal row only. */
export async function parentTeamStatus(config: ChildRuntimeConfig, params: JsonRecord, signal?: AbortSignal): Promise<ReturnType<typeof toolResult>> {
	const { view, ...result } = await callParent(config, "team_status", params, signal);
	return { ...toolResult(result), details: { ...result, ...(view as JsonRecord | undefined) } };
}

function writeJson(response: http.ServerResponse, statusCode: number, payload: JsonRecord): void {
	const body = JSON.stringify(payload);
	response.writeHead(statusCode, {
		"content-type": "application/json",
		"content-length": Buffer.byteLength(body),
	});
	response.end(body);
}

async function readJsonBody(request: http.IncomingMessage): Promise<JsonRecord> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonRecord;
}

/** The model, thinking level, and context usage the child actually runs with. Pi may clamp the requested thinking level to the model. */
function runtimeFacts(context: ExtensionContext): JsonRecord {
	return {
		model: formatModelReference(context.model!),
		thinking: context.thinkingLevel!,
		contextPercent: context.getContextUsage()?.percent ?? null,
	};
}

interface ChildDelivery {
	team: string;
	from: string;
	to: string;
	sentAt: string;
	message: string;
	formattedMessage: string;
	interrupt: boolean;
	triggerTurn?: boolean;
}

/** The one live runtime every child gets: a delivery server, parent registration, and lifecycle callbacks. */
function startChildRuntime(pi: ExtensionAPI, config: ChildRuntimeConfig): void {
	let server: http.Server | undefined;
	let activeContext: ExtensionContext | undefined;
	let idle = true;
	let idleWaiters: Array<() => void> = [];
	let lifecycleQueue: Promise<void> = Promise.resolve();
	let lifecycleError: Error | undefined;
	let lastTurnOutcome: { outcome: AgentActivityOutcome; errorMessage?: string } = { outcome: "completed" };

	const notifyParent = (event: JsonRecord): Promise<void> => {
		lifecycleQueue = lifecycleQueue.then(async () => {
			if (lifecycleError) return;
			for (let attempt = 1; attempt <= lifecycleCallbackRetryAttempts; attempt += 1) {
				try {
					await callParent(config, "event", { event });
					return;
				} catch (error) {
					if (attempt === lifecycleCallbackRetryAttempts) lifecycleError = error instanceof Error ? error : new Error(String(error));
				}
			}
		});
		return lifecycleQueue;
	};

	const waitForIdle = async (): Promise<void> => {
		if (idle) return;
		await new Promise<void>((resolve, reject) => {
			let resolveIdle: () => void;
			const timeout = setTimeout(() => {
				idleWaiters = idleWaiters.filter((waiter) => waiter !== resolveIdle);
				reject(new Error("Timed out waiting for the child to settle after interrupt"));
			}, config.interruptWaitTimeoutMilliseconds ?? defaultInterruptWaitTimeoutMilliseconds);
			resolveIdle = (): void => {
				clearTimeout(timeout);
				resolve();
			};
			idleWaiters.push(resolveIdle);
		});
	};

	const markIdle = (): void => {
		idle = true;
		activeContext = undefined;
		const waiters = idleWaiters;
		idleWaiters = [];
		for (const resolve of waiters) resolve();
	};

	pi.on("agent_start", (event, context) => {
		idle = false;
		activeContext = context;
		lastTurnOutcome = { outcome: "completed" };
		notifyParent({ type: "agent_start" });
	});
	pi.on("agent_end", (event) => {
		notifyParent({ type: "agent_end", messages: event.messages });
	});
	/** Pi settles a run on its last turn's outcome, so a retried attempt that then succeeds settles as completed. */
	pi.on("agent_settled", (event) => {
		notifyParent({ type: "agent_settled", aborted: event.aborted, ...lastTurnOutcome });
		markIdle();
	});
	const reportRuntimeFacts = (context: ExtensionContext): Promise<void> => notifyParent({ type: "runtime_facts", ...runtimeFacts(context) });
	pi.on("turn_end", (event, context) => {
		lastTurnOutcome = { outcome: event.outcome, errorMessage: event.message.role === "assistant" ? event.message.errorMessage : undefined };
		void reportRuntimeFacts(context);
	});
	pi.on("session_compact", (_event, context) => { void reportRuntimeFacts(context); });
	pi.on("model_select", (_event, context) => { void reportRuntimeFacts(context); });
	pi.on("thinking_level_select", (_event, context) => { void reportRuntimeFacts(context); });
	pi.on("session_tree", (_event, context) => {
		activateChildTools(pi);
		void reportRuntimeFacts(context);
	});
	pi.on("tool_execution_start", (event) => {
		notifyParent({ type: "tool_execution_start", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args });
	});
	pi.on("tool_execution_end", (event) => {
		notifyParent({ type: "tool_execution_end", toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError, result: event.result });
	});
	pi.on("session_start", async (_event, context) => {
		activateChildTools(pi);
		recordBreadcrumb(pi, config, context);
		server = http.createServer((request, response) => {
			void (async () => {
				try {
					const body = await readJsonBody(request);
					if (body.token !== config.callbackToken) {
						writeJson(response, 403, { error: "invalid token" });
						return;
					}

					if (body.tool === "get_context_window_usage") {
						writeJson(response, 200, { contextUsage: requireKnownContextUsage(context.getContextUsage()) });
						return;
					}

					if (body.tool !== "deliver") {
						writeJson(response, 400, { error: `unknown tool: ${String(body.tool)}` });
						return;
					}

					const delivery = body.args as unknown as ChildDelivery;
					if (lifecycleError) throw new Error(`Lifecycle callback failed: ${lifecycleError.message}`);
					if (delivery.interrupt && activeContext) {
						activeContext.abort();
						await waitForIdle();
					}
					if (delivery.triggerTurn !== false) await notifyParent({ type: "work_queued" });

					pi.sendMessage(
						{
							customType: teamMessageType,
							content: delivery.formattedMessage,
							display: true,
							details: {
								team: delivery.team,
								from: delivery.from,
								to: delivery.to,
								sentAt: delivery.sentAt,
								message: delivery.message,
							},
						},
						{ deliverAs: "steer", triggerTurn: delivery.triggerTurn !== false },
					);
					await reportRuntimeFacts(context);
					writeJson(response, 200, { accepted: true, team: config.teamName, from: delivery.from, to: delivery.to, interrupt: delivery.interrupt });
				} catch (error) {
					writeJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			})();
		});

		await new Promise<void>((resolve, reject) => {
			server!.once("error", reject);
			server!.listen(0, "127.0.0.1", () => resolve());
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Child delivery server did not get a port");

		let registration: JsonRecord;
		try {
			registration = await callParent(config, "register", {
				url: `http://127.0.0.1:${address.port}/deliver`,
				sessionId: context.sessionManager.getSessionId(),
				sessionFile: context.sessionManager.getSessionFile(),
				lastModelActivityAt: lastRecordedModelActivity(context.sessionManager.getBranch()),
				...runtimeFacts(context),
			});
		} catch (error) {
			context.shutdown();
			throw error;
		}
		if (typeof registration.lifelinePort === "number") holdLifeline(config, registration.lifelinePort);
	});

	pi.on("session_shutdown", async (event) => {
		markIdle();
		await notifyParent({ type: "session_shutdown", reason: event.reason, signal: lifelineHolder[lifelineKey]?.signal });
		await new Promise<void>((resolve, reject) => {
			if (!server) {
				resolve();
				return;
			}
			server.close((error) => (error ? reject(error) : resolve()));
		});
	});
}

export function registerChildTools(pi: ExtensionAPI, config: ChildRuntimeConfig): void {
	/** A teammate's status always targets its parent team, so its rows name that team. */
	const parentTeamView = (args: { gerund?: string; phrase?: string }): JsonRecord => ({ ...args, team: config.teamName });
	pi.registerMessageRenderer(teamMessageType, clickToggledTeamMessages((message, options, theme) => renderTeamMessage(message, options, theme, getMarkdownTheme(), config.participants), teamMessageKey));
	offerTeamRows(pi, config.participants);
	startChildRuntime(pi, config);

	registerSharedTool(
		pi,
		defineTool({
			name: "get_context_window_usage",
			label: "Context Window Usage",
			renderShell: "self",
			renderCall: (_args, theme, context) => renderContextUsageCall(theme, context),
			renderResult: (result, options, theme, context) => renderContextUsageResult(result, options, theme, context, config.teammateName, config.participants),
			description: "Get your current context-window use.",
			parameters: Type.Object({}, { additionalProperties: false }),
			async execute(_toolCallId, _params, _signal, _onUpdate, context) {
				const text = formatContextWindowReport("You have", requireKnownContextUsage(context.getContextUsage()));
				return { content: [{ type: "text" as const, text }], details: {} };
			},
		}),
	);

	registerSharedTool(
		pi,
		defineTool({
			name: "team_send_message",
			label: "Team Send",
			description: "Message teammates in your team, or main. `interrupt` does not apply to main.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_send_message", args, theme, context, config.participants),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_send_message", result, options, theme, context, getMarkdownTheme(), config.participants),
			parameters: Type.Object({
				targets: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: targetDescription }),
				message: Type.String({ description: "Message to send" }),
				interrupt: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String({ minLength: 1 }))], { description: interruptDescription })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, signal) {
				const team = await parentTeam(config, signal);
				const [selection] = resolveTargets([team], params.targets);
				const interrupted = interruptedTeammateIds([team], [selection], params.interrupt);
				const peers = selection.teammates.filter((teammate) => teammate.name !== config.teammateName);
				if (peers.length === 0 && !selection.main) throw new Error(onlySenderSelectedError);
				return toolResult(await sendToParentTeam(config, { ...selection, teammates: peers }, params.message, interrupted, signal));
			},
		}),
	);

	registerSharedTool(
		pi,
		defineTool({
			name: "team_status",
			label: "Team Status",
			description: "Set your public status and read everyone's public status.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_status", parentTeamView(args), theme, context, config.participants),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_status", result, options, theme, { ...context, args: parentTeamView(context.args) }, undefined, config.participants),
		// TODO: If this typing system supports it, I want gerund and phrase optionality to be a XOR
			parameters: Type.Object({
				gerund: Type.Optional(Type.String({ description: "One-word gerund status." })),
				phrase: Type.Optional(Type.String({ description: "Short status phrase. Verb-oriented." })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, signal) {
				return parentTeamStatus(config, params, signal);
			},
		}),
	);
}

export default function (pi: ExtensionAPI) {
	registerChildTools(pi, readRequiredChildRuntimeConfig());
}
