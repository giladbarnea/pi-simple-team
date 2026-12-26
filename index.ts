import * as childProcess from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import * as fs from "node:fs";
import http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { defineTool, type ContextUsage, type ExtensionAPI, type ExtensionContext, getMarkdownTheme, getPackageDir, parseSessionEntries, type SessionEntry, SessionManager, type SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { formatContextWindowReport, requireKnownContextUsage, type KnownContextUsage } from "./context-window.ts";
import { EditorRows } from "./editor-rows.ts";
import { formatModelReference, formatScopedModelGuidance, validateTeammateModels, type ModelReference } from "./model-preflight.ts";
import { validatePiCliArgs, type ValidatedPiCliArgs } from "./pi-cli-args.ts";
import { registerReminders } from "@giladbarnea/pi-wake";
import { pendingWakeCount } from "@giladbarnea/pi-wake/records";
import { resolveSessionAttachment } from "./session-attachment.ts";
import { composeTeamBriefing } from "./team-briefing.ts";
import { composeReattachmentMessage, composeReloadMessage, composeResumptionMessage, composeSettingsMessage, type Reattachment } from "./resume-message.ts";
import { isInertTeamCopy, parentTeam, parentTeamStatus, readChildRuntimeConfig, registerChildTools, sendToParentTeam } from "./child-tools.ts";
import { registerSharedTool } from "./shared-renderers.ts";
import {
	canonicalProjectDirectory,
	claimTeamLease,
	reserveSessionImports,
	discardTeamImportReservation,
	dormantManifestRetentionMilliseconds,
	finishMoves,
	keepInterrupted,
	listTeamManifests,
	removeStoppedTeammates,
	teamManifestExists,
	readTeamLeaseState,
	readTeamManifest,
	releaseTeamLease,
	writeTeamManifest,
	type TeamLease,
	type TeamManifest,
	type TeamManifestMember,
} from "./team-registry.ts";
import { appendTeamLog, filterTeamLog, normalizeChildEvent, pageTeamLog, preview, renderTeamLogPage, type TeamLogEntry } from "./teamlog.ts";
import { actorHueToken, clickToggledTeamMessages, renderContextUsageCall, renderContextUsageResult, renderTeamMessage, renderTeamToolCall, renderTeamToolResult, teamMessageKey, type TeammateView, type TeamMessageDetails } from "./render.ts";
import { offerTeamRows, reattachedMessageType, teamRowRenderers } from "./offered-rows.ts";
import { openTeamOverview, type TeamSnapshot } from "./team-ui.ts";
import type { TeammateDossier } from "./team-zoom-status.ts";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { resolveTargets, resolveTeammates, interruptedTeammateIds, findUnknownTarget, unknownTargetMessage, onlySenderSelectedError, targetDescription, interruptDescription, type DormantTeammateMatch, type SelectableTeam } from "./team-selection.ts";
import type { Teammate, TeammateRecord, TeammateUpdate, ThinkingLevel } from "./teammate.ts";

type JsonRecord = Record<string, unknown>;

interface TeamStatus {
	word: string;
	phrase: string;
	updated: string;
}

type TeammateTransport = "rpc" | "herdr";

/** The error status a failed run set, and the status it replaced. */
interface RunFailure {
	failure: TeamStatus;
	replaced: TeamStatus;
}

/**
 * One start of a teammate's process. Main gives the process this record's id, and the process sends it with every callback,
 * so main never mistakes a replaced process for the current one. Its end is judged by its own record.
 * Main has no process handle for a Herdr pane teammate, so that process also holds a lifeline connection, which closes when it ends.
 */
interface ProcessRecord {
	id: string;
	registered: boolean;
	stopRequested: boolean;
	quitReported: boolean;
	/** The process ended without a stop by main and without shutting down in order. */
	crashed?: true;
	/** Set once main has recorded this process's end, so a callback still in flight when it died changes nothing. */
	ended?: boolean;
	lifeline?: net.Socket;
	/** Settings main changed while this process was busy. They apply when it settles, and end with it. */
	heldUpdate?: PreparedTeammateUpdate;
}

interface TeammateState {
	name: string;
	prompt: string;
	model: string;
	thinking: ThinkingLevel;
	forkContext: boolean;
	canManageOwnTeams: boolean;
	extensionPaths: string[];
	piCliArgs: string[];
	transport: TeammateTransport;
	sessionId?: string;
	sessionFile?: string;
	sessionMaterialized: boolean;
	session?: string;
	contextRestored?: boolean;
	importPending?: boolean;
	needsBriefing?: boolean;
	lastModelActivityAt?: string;
	process?: ChildProcess;
	processRecord?: ProcessRecord;
	paneId?: string;
	deliveryUrl?: string;
	lifecycleStart?: "settings update" | "reload" | "resume";
	pendingSettingsUpdates: number;
	ready?: Promise<void>;
	resolveReady?: () => void;
	rejectReady?: (error: Error) => void;
	alive: boolean;
	active: boolean;
	contextPercent?: number;
	runFailure?: RunFailure;
	/** The error status an unconfirmed delivery set. Later work from the teammate replaces it. */
	unconfirmedDelivery?: TeamStatus;
	pendingTurnDeliveries: number;
	/** When this teammate last started or stopped working, for the /team overlay only. */
	workChangedAt?: number;
	/** The first log row that can be about this teammate. Earlier ones under its name are about a removed one. */
	firstLogSequence: number;
	deliveryQueue: Promise<void>;
}

interface TeamState {
	owner: symbol;
	ownerPi: ExtensionAPI;
	workingChanged: () => void;
	parentPiCommand: string[];
	id?: string;
	name: string;
	projectDirectory?: string;
	showOnHerdrPanes: boolean;
	teamPrompt: string;
	mainSessionFile?: string;
	/** The main session running this team. Every teammate it starts records it in its own session's breadcrumb. */
	parentSession?: { id: string; file?: string };
	members: Map<string, TeammateState>;
	statuses: Map<string, TeamStatus>;
	created: string;
	manifest?: TeamManifest;
	lease?: TeamLease;
	log: TeamLogEntry[];
	nextLogSequence: number;
	stopping?: boolean;
	/** Who was running when this session began to shut down, for its next start to reattach. */
	interrupted?: TeamManifest["interrupted"];
	removal?: Promise<void>;
}

const teamLiteExtensionPath = fileURLToPath(import.meta.url);
const thinkingLevels = ["low", "medium", "high", "xhigh", "max"] as const;
const defaultThinkingLevel = "xhigh" satisfies ThinkingLevel;
const deliveryTimeoutMilliseconds = 30_000;
const defaultRpcShutdownGraceMilliseconds = 1_000;
/** Time for main's own shutdown to mark its teams before an exit notice is sent, for signals that reach main and its teammates together. */
const exitNoticeGraceMilliseconds = 2_000;
const teamMessageType = "pi-simple-team";
const teams = new Map<string, TeamState>();
const callbackToken = crypto.randomBytes(24).toString("hex");
let callbackServer: http.Server | undefined;
let callbackReady: Promise<void> | undefined;
let callbackUrl = "";
let lifelineServer: net.Server | undefined;
let lifelinePort = 0;

function status(word: string, phrase: string): TeamStatus {
	return { word, phrase, updated: new Date().toISOString() };
}

function compactName(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) throw new Error("Name cannot be empty");
	return trimmed;
}

/** The model reads `payload`; the renderer reads `payload` plus `viewDetails`. */
function toolResult(payload: JsonRecord, viewDetails: JsonRecord = {}) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
		details: { ...payload, ...viewDetails },
	};
}

const defaultTeamListLimit = 20;

/** A team_list position: a team's place in creation order, which no state change or activity moves, so paging neither skips nor repeats a team. */
interface TeamListCursor {
	createdAt: string;
	id: string;
	projectDirectory: string;
	includeDormantTeams: boolean;
}

/** @example newestCreatedFirst({ createdAt: "2026-01-02", id: "b" }, { createdAt: "2026-01-01", id: "a" }) < 0 // true */
function newestCreatedFirst(first: { createdAt: string; id: string }, second: { createdAt: string; id: string }): number {
	return second.createdAt.localeCompare(first.createdAt) || second.id.localeCompare(first.id);
}

/** @example decodeTeamListCursor(encodeTeamListCursor({ createdAt: "t", id: "a", projectDirectory: "/p", includeDormantTeams: false })).id // "a" */
function encodeTeamListCursor(cursor: TeamListCursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeTeamListCursor(cursor: string): TeamListCursor {
	let decoded: Partial<TeamListCursor>;
	try {
		decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<TeamListCursor>;
	} catch {
		decoded = {};
	}
	if (typeof decoded.createdAt !== "string" || typeof decoded.id !== "string" || typeof decoded.projectDirectory !== "string" || typeof decoded.includeDormantTeams !== "boolean") throw new Error("Invalid team_list cursor. Pass nextCursor from the previous team_list result.");
	return decoded as TeamListCursor;
}

/** @example teamIdentity({ name: "review", id: "session-review" }) // { teamName: "review", teamId: "session-review" } */
function teamIdentity(team: { name: string; id?: string }): { teamName: string; teamId: string } {
	return { teamName: team.name, teamId: team.id ?? team.name };
}

/** @example teammateReference({ name: "reviewer", sessionId: "pi-session" }) // { name: "reviewer", teammateId: "pi-session" } */
function teammateReference(teammate: { name: string; sessionId?: string }): { name: string; teammateId: string } {
	return { name: teammate.name, teammateId: teammate.sessionId! };
}

/** @example isWorking({ alive: true, active: false, pendingTurnDeliveries: 1 }) // true */
function isWorking(teammate: Pick<TeammateState, "alive" | "active" | "pendingTurnDeliveries">): boolean {
	return teammate.alive && (teammate.active || teammate.pendingTurnDeliveries > 0);
}

/** @example teammateSummary(idleTeammate).active // false */
function teammateSummary(teammate: TeammateState): Pick<TeammateRecord, "name" | "teammateId" | "live" | "active"> {
	return { ...teammateReference(teammate), live: teammate.alive, active: isWorking(teammate) };
}

/** @example teammateRecord(teammate).teammateId === teammate.sessionId */
function teammateRecord(teammate: TeammateState): TeammateRecord {
	return {
		...teammateSummary(teammate),
		systemPrompt: teammate.prompt,
		model: teammate.model,
		thinking: teammate.thinking,
		forkContext: teammate.forkContext,
		canManageOwnTeams: teammate.canManageOwnTeams,
		showOnHerdrPane: teammate.transport === "herdr",
		contextPercent: teammate.contextPercent,
		sessionFile: teammate.sessionFile!,
		...(teammate.session ? { session: teammate.session } : {}),
		...(teammate.extensionPaths.length > 0 ? { extensionPaths: teammate.extensionPaths } : {}),
		...(teammate.piCliArgs.length > 0 ? { piCliArgs: teammate.piCliArgs } : {}),
	};
}

/** @example shortTeammateRow({ ...record, live: false }) // { name, teammateId, model, live: false, active } */
function shortTeammateRow({ name, teammateId, model, live, active }: TeammateRecord): JsonRecord {
	return { name, teammateId, model, live, active };
}

/** @example withoutBrief({ name: "a", systemPrompt: "Review." }) // { name: "a" } */
function withoutBrief({ systemPrompt: _systemPrompt, ...record }: TeammateRecord): JsonRecord {
	return record;
}

/** @example lifecycleInstruction(true).includes("idle") // true */
function lifecycleInstruction(startIdle: boolean): string {
	const reminderOffer = "Ask the leader whether they want recurring team progress checks and agree on an interval. Suggest 30-60 minutes for multi-hour work or 15 minutes for work of 1 hour or less. With their agreement, call `schedule_wake` before ending your turn. After each check, arm the next while the team still needs oversight.";
	const nextAction = startIdle
		? `All teammates are currently idle. Use \`team_send_message\` to start idle teammates, or \`team_resume\` for stopped teammates. After the team starts work: ${reminderOffer}`
		: `Teammates will message you with milestones or requests for help. Avoid repeated status polling and shell sleeps. Set your status to explain what you expect from them. If you have no independent work, tell your leader and end your turn after arming any scheduled check. ${reminderOffer}`;
	return nextAction;
}

/** A listed team's full records: the saved definitions, with live runtime values for a team this process runs. Nobody is live in a team whose lease no living process holds, whatever its last process saved. */
function fullTeamListRow(manifest: TeamManifest): JsonRecord {
	const liveTeam = teams.get(manifest.id);
	const leaseState = readTeamLeaseState(manifest.id).state;
	return {
		...teamIdentity(manifest),
		state: manifest.state,
		leaseState,
		teammates: manifest.members.map(({ sessionMaterialized, ...member }) => {
			const runtime = liveTeam?.members.get(member.name);
			if (runtime) return teammateRecord(runtime);
			return leaseState === "claimed" ? member : { ...member, live: false, active: false };
		}),
		createdAt: manifest.createdAt,
		updatedAt: manifest.updatedAt,
		shutdownAt: manifest.shutdownAt,
		expiresAt: manifest.expiresAt,
	};
}

/** team_list's row for the renderer: the full record, and whether another Pi session runs the team, which `/team` here then does not show. */
function teamListViewRow(manifest: TeamManifest, sessionId: string | undefined): JsonRecord {
	const lease = readTeamLeaseState(manifest.id);
	return { ...fullTeamListRow(manifest), otherSession: manifest.state === "active" && lease.state === "claimed" && lease.mainSessionId !== sessionId };
}

/** The short row team_list shows the model by default: the team, its state, and each teammate's identity, model and liveness, without prompts or settings. */
function compactTeamListRow(manifest: TeamManifest): JsonRecord {
	const full = fullTeamListRow(manifest);
	return {
		teamName: full.teamName, teamId: full.teamId, state: full.state,
		teammates: (full.teammates as TeammateRecord[]).map(shortTeammateRow),
	};
}

/** @example lifecycleResult(emptyTeam).started // false */
function lifecycleResult(team: TeamState): JsonRecord {
	const teammates = [...team.members.values()].map(teammateRecord);
	const started = teammates.some((teammate) => teammate.active);
	return { ...teamIdentity(team), started, teammates, instruction: teammates.length > 0 ? lifecycleInstruction(!started) : "" };
}

/** @example mainMessageResult(team).published // true */
function mainMessageResult(team: TeamState): JsonRecord {
	return {
		...teamIdentity(team), published: true, status: formatStatus(team),
		instruction: "Do not wait for a reply. Continue your work or set your status to explain what you need from main.",
	};
}

interface CommandResult {
	stdout: string;
	stderr: string;
}

function runCommand(command: string, args: string[], timeoutMilliseconds = 30_000): Promise<CommandResult> {
	return new Promise((resolve, reject) => {
		childProcess.execFile(command, args, { timeout: timeoutMilliseconds, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				reject(new Error(`${command} ${args.slice(0, 2).join(" ")} failed: ${stderr.trim() || error.message}`));
				return;
			}
			resolve({ stdout, stderr });
		});
	});
}

async function validateHerdrAvailability(): Promise<string> {
	const tabId = process.env.HERDR_TAB_ID?.trim();
	if (!tabId) throw new Error("showOnHerdrPanes requires HERDR_TAB_ID in the main Pi process");
	const paneId = process.env.HERDR_PANE_ID?.trim();
	if (!paneId) throw new Error("Visible teammates require a parent Herdr pane. Run the main Pi session in Herdr, or set showOnHerdrPane to false.");

	let result: CommandResult;
	try {
		result = await runCommand("herdr", ["status", "--json"], 10_000);
	} catch (error) {
		throw new Error(`showOnHerdrPanes requires an available Herdr server: ${error instanceof Error ? error.message : String(error)}`);
	}

	const status = JSON.parse(result.stdout) as { server?: { running?: boolean; compatible?: boolean } };
	if (!status.server?.running || status.server.compatible === false) {
		throw new Error("showOnHerdrPanes requires a running compatible Herdr server");
	}
	return paneId;
}

function formatTeammateMessage(team: TeamState, from: string, message: string): string {
	return [`[from ${from} on team ${team.name}]`, message, "", "Current team status:", JSON.stringify(formatStatus(team), null, 2)].join("\n");
}

/** Main stopped waiting for the acknowledgment, but the request was sent: a busy teammate, such as a fork rendering a large context, can still take the message and start. */
class DeliveryUnconfirmedError extends Error {}

async function deliverMessage(team: TeamState, from: string, recipient: TeammateState, message: string, formattedMessage: string, interrupt: boolean, triggerTurn = true): Promise<void> {
	if (!recipient.alive || !recipient.deliveryUrl) throw new Error(`Teammate ${recipient.name} is not ready`);
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), deliveryTimeoutMilliseconds);
	try {
		const response = await fetch(recipient.deliveryUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				token: callbackToken,
				tool: "deliver",
				args: { team: team.name, from, to: recipient.name, sentAt: new Date().toISOString(), message, formattedMessage, interrupt, triggerTurn },
			}),
			signal: controller.signal,
		});
		if (!response.ok) throw new Error(`Teammate ${recipient.name} rejected delivery: ${response.status} ${await response.text()}`);
		const result = (await response.json()) as { accepted?: boolean };
		if (!result.accepted) throw new Error(`Teammate ${recipient.name} did not accept delivery`);
		appendTeamLog(team, { team: team.name, teammate: recipient.name, direction: "runtime", kind: "ack", summary: "message accepted" });
	} catch (error) {
		if (controller.signal.aborted) throw new DeliveryUnconfirmedError(`Teammate ${recipient.name} did not confirm delivery within ${deliveryTimeoutMilliseconds / 1000} seconds, but the message may still arrive. An agent_start or status row from ${recipient.name} in team_log shows that it did; wait for one before you send the message again or resume the teammate`);
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}

async function deliverToTeammate(team: TeamState, from: string, recipient: TeammateState, message: string, interrupt: boolean, triggerTurn = true): Promise<void> {
	const formattedMessage = formatTeammateMessage(team, from, message);
	appendTeamLog(team, {
		team: team.name,
		teammate: recipient.name,
		direction: from === "main" ? "main->teammate" : "teammate->teammate",
		kind: "deliver",
		summary: preview(message),
		details: { from, to: recipient.name, interrupt, triggerTurn },
	});
	await deliverMessage(team, from, recipient, message, formattedMessage, interrupt, triggerTurn);
}

/** Delivers after the messages already waiting for the recipient, or `ahead` of them, which only its restart may do. */
function queueDelivery(team: TeamState, from: string, recipient: TeammateState, message: string, interrupt: boolean, triggerTurn = true, ahead = false): Promise<void> {
	appendTeamLog(team, {
		team: team.name,
		teammate: recipient.name,
		direction: from === "main" ? "main->teammate" : "teammate->teammate",
		kind: "send",
		summary: preview(message),
		details: { from, to: recipient.name, interrupt, message, triggerTurn },
	});
	if (triggerTurn) changeWorking(team, recipient, () => { recipient.pendingTurnDeliveries += 1; });
	const delivery = (ahead ? Promise.resolve() : recipient.deliveryQueue).then(() => deliverToTeammate(team, from, recipient, message, interrupt, triggerTurn)).finally(() => {
		if (triggerTurn) changeWorking(team, recipient, () => { recipient.pendingTurnDeliveries -= 1; });
		if (team.members.get(recipient.name) === recipient) persistActiveTeamManifest(team);
	});
	if (!ahead) recipient.deliveryQueue = delivery.catch(() => undefined);
	return delivery;
}

/** Shows a delivery error in the recipient's status. An unconfirmed delivery is remembered, so that later work from the teammate can replace the error. */
function recordDeliveryError(team: TeamState, recipient: TeammateState, error: unknown): string {
	const errorMessage = error instanceof Error ? error.message : String(error);
	const failure = status("error", errorMessage);
	if (team.members.get(recipient.name) === recipient) team.statuses.set(recipient.name, failure);
	if (error instanceof DeliveryUnconfirmedError) recipient.unconfirmedDelivery = failure;
	return errorMessage;
}

/** Work from a teammate whose delivery was unconfirmed shows that the delivery arrived, kickoff included. The error status and the pending briefing no longer hold. */
function confirmLateDelivery(team: TeamState, teammate: TeammateState): void {
	if (team.statuses.get(teammate.name) === teammate.unconfirmedDelivery) team.statuses.set(teammate.name, status("working", "Took its message after main stopped waiting for it"));
	teammate.unconfirmedDelivery = undefined;
	teammate.needsBriefing = undefined;
	teammate.importPending = undefined;
}

function enqueueDelivery(team: TeamState, from: string, recipient: TeammateState, message: string, interrupt: boolean): void {
	void queueDelivery(team, from, recipient, message, interrupt).catch(async (error) => {
		const errorMessage = recordDeliveryError(team, recipient, error);
		const unconfirmed = error instanceof DeliveryUnconfirmedError;
		appendTeamLog(team, {
			team: team.name,
			teammate: recipient.name,
			direction: from === "main" ? "main->teammate" : "teammate->teammate",
			kind: "error",
			summary: preview(`delivery to ${recipient.name} ${unconfirmed ? "unconfirmed" : "failed"}: ${errorMessage}`),
			details: { from, to: recipient.name, error: errorMessage },
		});
		const notification = unconfirmed
			? `Message delivery to teammate "${recipient.name}" on team "${team.name}" (team ID: ${team.id ?? team.name}) is unconfirmed.\nOriginal message:\n${message}\n${errorMessage}.`
			: `Message delivery failed for teammate "${recipient.name}" on team "${team.name}" (team ID: ${team.id ?? team.name}).\nOriginal message:\n${message}\nCause: ${errorMessage}\nCheck the teammate's status before retrying.`;
		try {
			if (from === "main") {
				pushOwnerNotice(team, notification);
				return;
			}
			await deliverToTeammate(team, "runtime", team.members.get(from)!, notification, false);
		} catch (notificationError) {
			appendTeamLog(team, { team: team.name, teammate: from, direction: "runtime", kind: "error", summary: `Could not notify sender "${from}" of delivery failure: ${notificationError instanceof Error ? notificationError.message : String(notificationError)}` });
		}
	});
}

/** Wakes the team owner with a runtime notice, which draws red when it reports a failed run or a crash. */
function pushOwnerNotice(team: TeamState, notification: string, failed?: true): void {
	team.ownerPi.sendMessage(
		{ customType: teamMessageType, content: notification, display: true, details: { team: team.name, from: "runtime", sentAt: new Date().toISOString(), message: notification, failed } },
		{ deliverAs: "steer", triggerTurn: true },
	);
}

/** A failed run or an exit has no sender, so its notice goes to the team owner. A push that throws becomes an error row. */
function notifyOwner(team: TeamState, teammate: TeammateState, notification: string, failed?: true): void {
	try {
		pushOwnerNotice(team, notification, failed);
	} catch (error) {
		appendTeamLog(team, { team: team.name, teammate: teammate.name, direction: "runtime", kind: "error", summary: preview(`Could not notify main about ${teammate.name}: ${error instanceof Error ? error.message : String(error)}`) });
	}
}

/**
 * A notice for an exit nobody asked for. A self-quit (code 0 after a quit shutdown) and a stop by the parent are excluded.
 * @example isUnexpectedExit({ registered: true, stopRequested: false, quitReported: true }, 143, null) // true
 */
function isUnexpectedExit(record: ProcessRecord, code: number | null, signal: NodeJS.Signals | null): boolean {
	const selfQuit = code === 0 && signal === null && record.quitReported;
	return record.registered && !record.stopRequested && !selfQuit;
}

/**
 * Tells the team owner that a teammate's process ended, in the same three lines for every transport: what happened, the cause, what to do.
 * Waits for main's own shutdown to mark the team first, so a signal that reaches main and its teammates together sends nothing.
 */
function scheduleEndNotice(team: TeamState, teammate: TeammateState, happened: string, cause: string, advice: string): void {
	const { heldUpdate, crashed } = teammate.processRecord!;
	const droppedUpdate = heldUpdate ? `\nIts held settings update (${describeSettings(heldUpdate.requested)}) was not applied. Pass it in teammateUpdates when you resume it.` : "";
	setTimeout(() => {
		if (team.stopping || teams.get(team.id ?? team.name) !== team) return;
		notifyOwner(team, teammate, `Teammate "${teammate.name}" on team "${team.name}" (team ID: ${team.id ?? team.name}) ${happened}.\nCause: ${cause}\n${advice}${droppedUpdate}`, crashed);
	}, exitNoticeGraceMilliseconds).unref();
}

/** A Herdr pane teammate's process ended without a shutdown callback: a crash, a kill, or a terminal that vanished under a working Pi. */
function recordAbruptEnd(team: TeamState, teammate: TeammateState, record: ProcessRecord): void {
	if (record.stopRequested || record.quitReported || record.ended) return;
	record.ended = true;
	record.crashed = true;
	changeWorking(team, teammate, () => {
		teammate.alive = false;
		teammate.active = false;
	});
	teammate.deliveryUrl = undefined;
	team.statuses.set(teammate.name, status("stopped", "Stopped unexpectedly"));
	appendTeamLog(team, { team: team.name, teammate: teammate.name, direction: "runtime", kind: "exit", summary: "stopped unexpectedly", details: { crashed: true } });
	persistActiveTeamManifest(team);
	scheduleEndNotice(team, teammate, "exited", "its Pi process ended without shutting down (a crash, a kill, or its pane closed while it worked)", "Check its pane if it is still open. Use team_resume to restart it.");
}

type ShutdownSignal = "SIGHUP" | "SIGTERM";

/** What a signal shutdown most likely means. Nobody can tell who sent the signal or why, so neither reads as a failure. */
const signalReasons: Record<ShutdownSignal, string> = {
	SIGHUP: "Its pane may have been closed on purpose.",
	SIGTERM: "Something outside the team may have stopped it on purpose.",
};

/** A teammate's Pi shut down in order. Only a Herdr pane teammate reports a signal: nobody can tell who closed its pane or why, so the notice stays neutral. */
function recordQuit(team: TeamState, teammate: TeammateState, signal: unknown): void {
	const record = teammate.processRecord!;
	if (record.ended) return;
	record.ended = true;
	record.quitReported = true;
	const afterSignal = typeof signal === "string" ? ` after ${signal}` : "";
	team.statuses.set(teammate.name, status("stopped", afterSignal ? `Shut down${afterSignal}` : "Session shut down"));
	appendTeamLog(team, { team: team.name, teammate: teammate.name, direction: "runtime", kind: "exit", summary: `session shut down${afterSignal}`, details: { reason: "quit", ...(afterSignal ? { signal } : {}) } });
	if (!afterSignal || record.stopRequested) return;
	scheduleEndNotice(team, teammate, `shut down${afterSignal}`, `its Pi received ${signal} and shut down in order. ${signalReasons[signal as ShutdownSignal]}`, "Use team_resume to restart it if you still need it.");
}

async function kickoffTeammates(team: TeamState, teammates: TeammateState[], startIdle: boolean, resumption?: { instructions?: string; emptyRestarts: TeammateState[]; settings?: ReadonlyMap<string, PreparedTeammateUpdate> }, ahead = false): Promise<void> {
	const outcomes = await Promise.allSettled(teammates.map((teammate) => {
		const initialize = !resumption || resumption.emptyRestarts.includes(teammate) || teammate.needsBriefing;
		const message = [
			initialize && composeTeamBriefing(team.name, team.teamPrompt, teammate.name, teammate.prompt, [...team.members.keys()], teammate.canManageOwnTeams),
			resumption && composeResumptionMessage(team.name, teammate.name, teammate.lastModelActivityAt, resumption.instructions),
			resumption?.settings?.has(teammate.name) && composeSettingsMessage(describeSettings(resumption.settings.get(teammate.name)!.requested), []),
		].filter(Boolean).join("\n\n");
		return queueDelivery(team, "main", teammate, message, false, !startIdle, ahead).then(() => {
			teammate.needsBriefing = undefined;
			teammate.importPending = undefined;
		});
	}));
	persistActiveTeamManifest(team);
	const completed = teammates.filter((_teammate, index) => outcomes[index].status === "fulfilled").map((teammate) => teammate.name);
	const errors = outcomes.flatMap((outcome, index) => {
		if (outcome.status === "fulfilled") return [];
		const teammate = teammates[index];
		const cause: unknown = outcome.reason;
		const message = recordDeliveryError(team, teammate, cause);
		appendTeamLog(team, { team: team.name, teammate: teammate.name, direction: "runtime", kind: "error", summary: message });
		return [{ unconfirmed: cause instanceof DeliveryUnconfirmedError, line: `${teammate.name}: ${message}` }];
	});
	if (errors.length === 0) return;
	const unconfirmed = errors.filter((error) => error.unconfirmed).map((error) => error.line);
	const failed = errors.filter((error) => !error.unconfirmed).map((error) => error.line);
	throw new Error([
		`Team "${team.name}" (team ID: ${team.id ?? team.name}) remains active. ${startIdle ? "Instructions confirmed for" : "Confirmed started"}: ${JSON.stringify(completed)}.`,
		unconfirmed.length > 0 && `Unconfirmed teammates: ${unconfirmed.join("; ")}.`,
		failed.length > 0 && `Failed teammates: ${failed.join("; ")}.`,
		"Inspect team_status before retrying; do not spawn the team again.",
	].filter(Boolean).join(" "));
}

/** @example resolveTeamIdentifier([{ id: "main-review", name: "review" }], "review")?.id // "main-review" */
function resolveTeamIdentifier<IdentifiedTeam extends { id?: string; name: string }>(
	candidates: Iterable<IdentifiedTeam>,
	teamIdentifier: string,
): IdentifiedTeam | undefined {
	const matches = [...candidates].filter((team) => team.id === teamIdentifier || team.name === teamIdentifier);
	if (matches.length > 1) throw new Error(`Ambiguous team name: ${JSON.stringify(teamIdentifier)}. Available team IDs by name: ${JSON.stringify(teamChoices(matches))}. Pass the intended persistent team ID in the team parameter.`);
	return matches[0];
}

/** @example teamChoices([{ name: "review", id: "first-review" }, { name: "review", id: "second-review" }]) // { review: ["first-review", "second-review"] } */
function teamChoices(candidates: Iterable<{ name: string; id?: string }>): Record<string, string[]> {
	const choices = [...candidates];
	return Object.fromEntries([...new Set(choices.map((team) => team.name))].map((name) => [name, choices.filter((team) => team.name === name).map((team) => team.id ?? team.name)]));
}

function resolveTeam(owner: symbol, teamIdentifier?: string): TeamState {
	const ownedTeams = [...teams.values()].filter((team) => team.owner === owner);
	if (teamIdentifier) {
		const team = resolveTeamIdentifier(ownedTeams, teamIdentifier);
		if (!team) throw new Error(`Unknown team: ${JSON.stringify(teamIdentifier)}. Available owned team IDs by name: ${JSON.stringify(teamChoices(ownedTeams))}. Use team_list with includeDormantTeams: true to find dormant teams, or pass an owned active team name or ID in the team parameter.`);
		return team;
	}

	if (ownedTeams.length === 1) return ownedTeams[0];
	if (ownedTeams.length === 0) throw new Error("No active teams are owned by this session. Use team_spawn or team_resume first.");
	throw new Error(`Multiple teams exist. Available team IDs by name: ${JSON.stringify(teamChoices(ownedTeams))}. Pass team explicitly using the intended team ID.`);
}

function resolveCallbackTeam(teamName: string): TeamState {
	const team = teams.get(teamName);
	if (!team) throw new Error(`Unknown team: ${teamName}`);
	return team;
}

/** @example selectableTeam(team).teammates[0].teammateId === team.members.values().next().value.sessionId */
function selectableTeam(team: TeamState): SelectableTeam {
	return { ...teamIdentity(team), teammates: [...team.members.values()].map(teammateReference) };
}

function ownedTargetTeams(owner: symbol): SelectableTeam[] {
	return [...teams.values()].filter((team) => team.owner === owner).map(selectableTeam);
}

async function getTeammateContextUsage(teammate: TeammateState, signal?: AbortSignal): Promise<KnownContextUsage> {
	if (!teammate.alive || !teammate.deliveryUrl) throw new Error(`Teammate ${teammate.name} is not ready`);
	const response = await fetch(teammate.deliveryUrl, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: callbackToken, tool: "get_context_window_usage", args: {} }),
		signal,
	});
	if (!response.ok) throw new Error(`Teammate ${teammate.name} rejected context-window query: ${response.status} ${await response.text()}`);
	const payload = (await response.json()) as { contextUsage?: ContextUsage };
	return requireKnownContextUsage(payload.contextUsage);
}

function formatStatus(team: TeamState): Record<string, TeamStatus> {
	return Object.fromEntries([...team.statuses.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

/** A teammate a tool involves, with the context use it last reported, for that tool's renderer. */
function agentContext(teammate: TeammateState): { name: string; contextPercent?: number } {
	return { name: teammate.name, contextPercent: teammate.contextPercent };
}

/** @example teammateViews(team).scout?.model // "openai-codex/gpt-6-luna" */
function teammateViews(team: TeamState): Record<string, TeammateView> {
	return Object.fromEntries([...team.members.values()].map((teammate) => [teammate.name, {
		name: teammate.name,
		live: teammate.alive,
		model: teammate.model,
		thinking: teammate.thinking,
		forkContext: teammate.forkContext,
		canManageOwnTeams: teammate.canManageOwnTeams,
		showOnHerdrPane: teammate.transport === "herdr",
		contextPercent: teammate.contextPercent,
		...(teammate.processRecord?.crashed ? { crashed: true } : {}),
	}]));
}

/** What a teammate's own Team Status row shows beyond the result its agent gets. */
function parentStatusView(team: TeamState): JsonRecord {
	const crashed = [...team.members.values()].filter((teammate) => teammate.processRecord?.crashed).map(({ name }) => [name, { name, crashed: true }]);
	return { working: workingTeammates(team).length, teammates: Object.fromEntries(crashed) };
}

/** What /team's zoomed Status shows beyond the teammate row. It stays in main's process. */
function teammateDossiers(team: TeamState): Record<string, TeammateDossier> {
	return Object.fromEntries([...team.members.values()].map((teammate) => [teammate.name, {
		brief: teammate.prompt,
		sessionId: teammate.sessionId,
		workChangedAt: teammate.workChangedAt,
		firstLogSequence: teammate.firstLogSequence,
	}]));
}

/** @example workingTeammates(stoppingTeam) // [] */
function workingTeammates(team: TeamState): TeammateState[] {
	return team.stopping ? [] : [...team.members.values()].filter(isWorking);
}

function ownedWorkingTeammates(owner: symbol): Array<{ team: string; name: string }> {
	return [...teams.values()].filter((team) => team.owner === owner)
		.flatMap((team) => workingTeammates(team).map((teammate) => ({ team: team.name, name: teammate.name })));
}

function changeWorking(team: TeamState, teammate: TeammateState, change: () => void): void {
	const previous = isWorking(teammate);
	change();
	if (previous === isWorking(teammate)) return;
	teammate.workChangedAt = Date.now();
	team.workingChanged();
}

function ownedTeamSnapshots(owner: symbol, pulse: string | undefined): TeamSnapshot[] {
	return [...teams.values()]
		.filter((team) => team.owner === owner)
		.map((team) => {
			const names = workingTeammates(team).map((teammate) => teammate.name);
			return {
				name: team.name,
				created: team.created,
				roster: [...team.members.keys()],
				statuses: formatStatus(team),
				teammates: teammateViews(team),
				dossiers: teammateDossiers(team),
				log: [...team.log],
				working: names.length > 0 && pulse !== undefined ? { names, pulse } : undefined,
			};
		});
}

function updateStatus(team: TeamState, participant: string, word?: string, phrase?: string): void {
	if (word === undefined && phrase === undefined) return;
	const previous = team.statuses.get(participant) ?? status("active", "Working");
	team.statuses.set(participant, status(word ?? previous.word, phrase ?? previous.phrase));
}

/** Pure status reads are meta-actions and stay out of the log, like team_log reads. */
function logStatusDeclaration(team: TeamState, participant: string, word?: string, phrase?: string): void {
	if (word === undefined && phrase === undefined) return;
	appendTeamLog(team, {
		team: team.name,
		teammate: participant,
		direction: "runtime",
		kind: "status",
		summary: preview(`${word ?? ""} ${phrase ?? ""}`.trim()),
		details: { word: word ?? "", phrase: phrase ?? "" },
	});
}

function validateExtensionPaths(extensionPaths: readonly string[]): void {
	for (const extensionPath of extensionPaths) {
		if (!path.isAbsolute(extensionPath) || !fs.existsSync(extensionPath)) throw new Error(`Teammate extension must be an existing absolute path: ${extensionPath}`);
	}
}

function checkedPiCliArgs(teammate: { name: string; canManageOwnTeams?: boolean }, args: readonly string[], dedicated: Pick<Teammate, "model" | "thinking" | "session"> = {}): ValidatedPiCliArgs {
	try {
		return validatePiCliArgs(args, dedicated, Boolean(teammate.canManageOwnTeams));
	} catch (error) {
		throw new Error(`Teammate ${JSON.stringify(teammate.name)}: ${(error as Error).message}`);
	}
}

/** @example cliModelForTeammate("x", "probe", "local", [{ provider: "local", id: "probe" }]) // "local/probe" */
function cliModelForTeammate(name: string, model: string | undefined, provider: string | undefined, availableModels: readonly ModelReference[]): string {
	if (!model) throw new Error(`Teammate ${JSON.stringify(name)}: --provider requires --model or the model input.`);
	const matches = availableModels.filter((candidate) => (provider === undefined || provider === candidate.provider)
		&& (model === candidate.id || model === formatModelReference(candidate)));
	if (matches.length === 1) return formatModelReference(matches[0]);
	throw new Error(`Teammate ${JSON.stringify(name)}: Pi CLI model ${JSON.stringify(model)} ${matches.length > 1 ? "is ambiguous" : "is not available"}${provider === undefined ? "" : ` for provider ${JSON.stringify(provider)}`}. Use an available canonical provider/model ID.`);
}

function prepareTeammateDefinition(spec: Teammate, availableModels: readonly ModelReference[]): Teammate {
	const cli = checkedPiCliArgs(spec, spec.piCliArgs ?? [], spec);
	validateExtensionPaths(spec.extensionPaths ?? []);
	const model = cli.model !== undefined || cli.provider !== undefined
		? cliModelForTeammate(spec.name, cli.model ?? spec.model, cli.provider, availableModels)
		: spec.model;
	const session = spec.session ?? cli.session;
	if (model === undefined && session === undefined) throw new Error(`Teammate ${JSON.stringify(spec.name)}: model is required without a session.`);
	return { ...spec, model, session, thinking: spec.thinking ?? cli.thinking };
}

function createTeammateState(teammateSpec: Teammate, attachment?: ReturnType<typeof resolveSessionAttachment>, projectDirectory?: string): TeammateState {
	const teammateName = compactName(teammateSpec.name);
	const thinking = teammateSpec.thinking ?? defaultThinkingLevel;
	const extensionPaths = teammateSpec.extensionPaths ?? [];
	let resolveReady: (() => void) | undefined;
	let rejectReady: ((error: Error) => void) | undefined;
	const ready = new Promise<void>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});

	return {
		name: teammateName,
		prompt: teammateSpec.systemPrompt,
		model: teammateSpec.model ?? "",
		thinking,
		forkContext: Boolean(teammateSpec.forkContext),
		canManageOwnTeams: Boolean(teammateSpec.canManageOwnTeams),
		extensionPaths,
		piCliArgs: teammateSpec.piCliArgs ?? [],
		transport: teammateSpec.showOnHerdrPane ? "herdr" : "rpc",
		sessionMaterialized: Boolean(attachment?.file),
		needsBriefing: true,
		...(attachment ? {
			session: attachment.id, sessionId: attachment.id,
			sessionFile: attachment.file ?? SessionManager.create(projectDirectory!, undefined, { id: attachment.id }).getSessionFile(),
			contextRestored: Boolean(attachment.file), importPending: true,
		} : {}),
		ready,
		resolveReady,
		rejectReady,
		alive: true,
		active: false,
		pendingTurnDeliveries: 0,
		firstLogSequence: 1,
		pendingSettingsUpdates: 0,
		deliveryQueue: Promise.resolve(),
	};
}

function childEnvironmentOverrides(team: TeamState, teammate: TeammateState, participants: string[], options: ChildStartOptions): Record<string, string> {
	return {
		PI_SIMPLE_TEAM_CHILD: "1",
		PI_SIMPLE_TEAM_RUNTIME_PATH: teamLiteExtensionPath,
		PI_SIMPLE_TEAM_CALLBACK_URL: callbackUrl,
		PI_SIMPLE_TEAM_CALLBACK_TOKEN: callbackToken,
		PI_SIMPLE_TEAM_TEAM: team.id ?? team.name,
		PI_SIMPLE_TEAM_TEAM_NAME: team.name,
		PI_SIMPLE_TEAM_MEMBER: teammate.name,
		PI_SIMPLE_TEAM_PROCESS: teammate.processRecord!.id,
		PI_SIMPLE_TEAM_PARTICIPANTS: JSON.stringify(participants),
		PI_SIMPLE_TEAM_CAN_MANAGE_OWN_TEAMS: teammate.canManageOwnTeams ? "1" : "0",
		PI_SIMPLE_TEAM_REATTACHED: options.reattached ? "1" : "0",
		...(team.parentSession ? { PI_SIMPLE_TEAM_PARENT_SESSION_ID: team.parentSession.id } : {}),
		...(team.parentSession?.file ? { PI_SIMPLE_TEAM_PARENT_SESSION_FILE: team.parentSession.file } : {}),
	};
}

/** The main session a tool or event runs in, when it has one. */
function mainSession(context: ExtensionContext): TeamState["parentSession"] {
	const id = context.sessionManager?.getSessionId?.();
	return id ? { id, file: context.sessionManager?.getSessionFile?.() } : undefined;
}

function appendSpawnLog(team: TeamState, teammate: TeammateState): void {
	appendTeamLog(team, {
		team: team.name,
		teammate: teammate.name,
		direction: "runtime",
		kind: "spawn",
		summary: `spawned ${teammate.name} (model=${teammate.model}, thinking=${teammate.thinking}, context=${teammate.forkContext ? "forked" : "fresh"})`,
		details: { model: teammate.model, thinking: teammate.thinking, forkContext: teammate.forkContext, transport: teammate.transport, paneId: teammate.paneId },
	});
}

interface ChildStartOptions {
	sessionFile?: string;
	createShallowFork?: () => string;
	restoreSettings?: boolean;
	restartEmpty?: boolean;
	/** Main's own restart starts the teammate again, so a managing teammate reattaches its teams as main does. */
	reattached?: boolean;
	signal?: AbortSignal;
	/** New settings, recorded once the previous process has ended and before the next one starts. */
	settings?: TeammateUpdate;
	liveUpdate?: LiveRestart;
}

/** A restart of a live teammate on its own session: a settings update, applied at once or after a held run, or a reload with unchanged settings. */
type LiveRestart = "immediate" | "held" | "reload";

/** What a live restart whose new Pi never registered tells main, and the status it leaves. */
const failedLiveRestart: Record<LiveRestart, { label: string; remedy: string; status: string }> = {
	immediate: { label: "The settings update for", remedy: "Previous settings restored. The teammate is stopped. Use team_resume without teammateUpdates to restart it.", status: "Settings update failed to start" },
	held: { label: "The held settings update for", remedy: "Previous settings restored. The teammate is stopped. Use team_resume without teammateUpdates to restart it.", status: "Settings update failed to start" },
	reload: { label: "The reload of", remedy: "The teammate is stopped. Use team_resume to restart it.", status: "Reload failed to start" },
};

/**
 * Resume lets Pi restore the session's model. It passes the saved thinking level because Pi records `--thinking` only in a new session, so a fork keeps main's level.
 * @example launchSettingArguments({ model: "openai-codex/gpt-6-luna", thinking: "xhigh" }, { sessionFile: "/sessions/a.jsonl" }) // ["--thinking", "xhigh"]
 */
function launchSettingArguments(teammate: Pick<TeammateState, "model" | "thinking">, options: ChildStartOptions): string[] {
	if (options.restoreSettings) return [
		...(options.settings?.model ? ["--model", options.settings.model] : []),
		...(options.settings?.thinking ? ["--thinking", options.settings.thinking] : []),
	];
	const thinkingArguments = ["--thinking", teammate.thinking];
	return options.sessionFile ? thinkingArguments : ["--model", teammate.model, ...thinkingArguments];
}

/** @example launchSessionArguments({}, { forkContext: false }, { sessionFile: "/sessions/a.jsonl" }) // ["--session", "/sessions/a.jsonl"] */
function launchSessionArguments(team: Pick<TeamState, "mainSessionFile">, teammate: Pick<TeammateState, "session" | "sessionId" | "forkContext">, options: ChildStartOptions): string[] {
	if (options.sessionFile) return ["--session", options.sessionFile];
	if (teammate.session) return ["--session-id", teammate.sessionId!];
	if (options.createShallowFork) return ["--session", options.createShallowFork()];
	if (teammate.forkContext && !options.restartEmpty) return ["--fork", team.mainSessionFile!];
	return [];
}

const startupOutputLines = 20;
const startupOutputBytes = 2_048;
const startupStderrDrainMilliseconds = 500;

/** @example withStartupOutput(new Error("Pi exited"), "Error: load failed\n").message // "Pi exited\n\nPi startup output:\nError: load failed" */
function withStartupOutput(error: Error, output: string): Error {
	const lines = stripVTControlCharacters(output).trimEnd().split(/\r?\n/).slice(-startupOutputLines);
	const tail = Buffer.from(lines.join("\n")).subarray(-startupOutputBytes).toString("utf8").replace(/^\uFFFD+/, "").trim();
	return tail ? new Error(`${error.message}\n\nPi startup output:\n${tail}`, { cause: error }) : error;
}

function attachRpcTeammate(team: TeamState, teammate: TeammateState, participants: string[], options: ChildStartOptions, sessionArguments: string[], extraArguments: string[], fenceStart?: () => void): () => string {
	const args = [
		"--mode",
		"rpc",
		...sessionArguments,
		"-e",
		teamLiteExtensionPath,
		...teammate.extensionPaths.flatMap(extensionPath => ["-e", extensionPath]),
		"--no-prompt-templates",
		"--no-themes",
		...launchSettingArguments(teammate, options),
	];
	const [executable, ...piArguments] = team.parentPiCommand;
	const proc = childProcess.spawn(executable, [...piArguments, ...args, ...extraArguments], {
		cwd: team.projectDirectory ?? process.cwd(),
		stdio: ["pipe", "ignore", "pipe"],
		env: { ...process.env, ...childEnvironmentOverrides(team, teammate, participants, options) },
	});
	const record = teammate.processRecord!;
	const rejectReady = teammate.rejectReady;
	let startupStderr = Buffer.alloc(0);
	const readStartupStderr = (): string => startupStderr.toString("utf8");
	teammate.process = proc;
	changeWorking(team, teammate, () => { teammate.alive = true; });

	proc.stderr?.on("data", (chunk: Buffer) => {
		if (!record.registered) {
			const recent = chunk.subarray(-startupOutputBytes);
			startupStderr = Buffer.concat([startupStderr.subarray(Math.max(0, startupStderr.length + recent.length - startupOutputBytes)), recent]);
		}
		appendTeamLog(team, { team: team.name, teammate: teammate.name, direction: "runtime", kind: "stderr", summary: preview(chunk.toString("utf8")) });
	});
	proc.on("exit", (code, signal) => {
		if (!record.registered) {
			fenceStart?.();
			// Let stderr drain, but do not wait indefinitely for a descendant holding the pipe open.
			const rejectAfterDrain = (): void => {
				clearTimeout(drainTimeout);
				proc.off("close", rejectAfterDrain);
				rejectReady?.(withStartupOutput(new Error(`${teammate.name} exited (code=${code}, signal=${signal})`), readStartupStderr()));
			};
			const drainTimeout = setTimeout(rejectAfterDrain, startupStderrDrainMilliseconds);
			proc.once("close", rejectAfterDrain);
		}
		changeWorking(team, teammate, () => { teammate.alive = false; });
		const unexpected = !team.stopping && isUnexpectedExit(record, code, signal);
		if (unexpected && !record.quitReported) record.crashed = true;
		team.statuses.set(teammate.name, status("stopped", `Exited code=${code} signal=${signal}`));
		appendTeamLog(team, { team: team.name, teammate: teammate.name, direction: "runtime", kind: "exit", summary: `exited (code=${code}, signal=${signal})`, details: { code, signal, crashed: record.crashed } });
		if (unexpected) scheduleEndNotice(team, teammate, "exited", `exited (code=${code}, signal=${signal})`, "Code 143 or 129 means its Pi shut down after SIGTERM or SIGHUP. Check team_log for its last stderr lines. Use team_resume to restart it.");
	});
	appendSpawnLog(team, teammate);
	return readStartupStderr;
}

interface PreparedTeammateUpdate {
	requested: TeammateUpdate;
	settings: TeammateUpdate;
}

/** Resolves and validates main's changes, including held changes, before any teammate restarts. */
function resolveTeammateUpdates(members: readonly (Pick<TeammateRecord, "name" | "teammateId" | "canManageOwnTeams" | "piCliArgs"> & { heldUpdate?: TeammateUpdate })[], updates: readonly TeammateUpdate[], availableModels: readonly ModelReference[]): Map<string, PreparedTeammateUpdate> {
	const resolved = new Map<string, PreparedTeammateUpdate>();
	for (const update of updates) {
		const [member] = resolveTeammates(members, [update.teammate]);
		if (resolved.has(member.name)) throw new Error(`Duplicate settings for teammate "${member.name}". Combine them into one item.`);
		if (update.model === undefined && update.thinking === undefined && update.extensionPaths === undefined && update.piCliArgs === undefined) throw new Error(`Teammate "${member.name}" has no settings to change. Set model, thinking, extensionPaths or piCliArgs.`);
		const requested = { ...member.heldUpdate, ...update };
		validateExtensionPaths(requested.extensionPaths ?? []);
		const cli = checkedPiCliArgs(member, requested.piCliArgs ?? [], requested);
		if (cli.session !== undefined) throw new Error(`Teammate ${JSON.stringify(member.name)}: --session and --session-id are only allowed on spawn or add; an existing teammate keeps its session.`);
		if (requested.piCliArgs === undefined) checkedPiCliArgs(member, member.piCliArgs ?? []);
		const model = cli.model !== undefined || cli.provider !== undefined
			? cliModelForTeammate(member.name, cli.model ?? requested.model, cli.provider, availableModels)
			: requested.model;
		resolved.set(member.name, { requested, settings: { ...requested, model, thinking: requested.thinking ?? cli.thinking } });
	}
	validateTeammateModels([...resolved].flatMap(([name, { settings }]) => settings.model === undefined ? [] : [{ name, model: settings.model }]), availableModels);
	return resolved;
}

type TeammateSettings = Pick<TeammateState, "model" | "thinking" | "extensionPaths" | "piCliArgs">;
type SessionSettings = Partial<Pick<TeammateSettings, "model" | "thinking">>;

function appendSessionModel(session: SessionManager, model: string): void {
	const slash = model.indexOf("/");
	session.appendModelChange(model.slice(0, slash), model.slice(slash + 1));
}

/** Records new settings for a stopped teammate, tracking any completed session appends for live-update recovery. */
function applyTeammateSettings(teammate: TeammateState, update: TeammateUpdate, sessionFile: string | undefined, reverse?: SessionSettings): void {
	if (sessionFile) {
		const session = SessionManager.open(sessionFile);
		const current = session.buildSessionContext();
		if (update.model && update.model !== `${current.model?.provider}/${current.model?.modelId}`) {
			appendSessionModel(session, update.model);
			if (reverse) reverse.model = teammate.model;
		}
		if (update.thinking && update.thinking !== current.thinkingLevel) {
			session.appendThinkingLevelChange(update.thinking);
			if (reverse) reverse.thinking = teammate.thinking;
		}
	}
	teammate.model = update.model ?? teammate.model;
	teammate.thinking = update.thinking ?? teammate.thinking;
	teammate.extensionPaths = update.extensionPaths ?? teammate.extensionPaths;
	teammate.piCliArgs = update.piCliArgs ?? teammate.piCliArgs;
}

function requireCurrentTeammate(team: TeamState, teammate: TeammateState): void {
	if (team.members.get(teammate.name) !== teammate) throw new Error("The team is no longer active");
}

function requireNoLifecycleStart(teammate: TeammateState): void {
	if (teammate.lifecycleStart) throw new Error(`Teammate "${teammate.name}" has a ${teammate.lifecycleStart} in progress. Retry after it finishes.`);
}

/**
 * Restarts a live teammate on its own session with new settings, through the start path that ends its previous process or pane first.
 * It runs after the deliveries already queued for the teammate, and later deliveries reach the restarted runtime, after the restart's own messages. The teammate keeps its status, including a failed run's error.
 * A teammate without a saved session restarts empty and gets its briefing staged again, as team_resume does.
 */
function restartWithSettings(team: TeamState, teammate: TeammateState, { requested, settings }: PreparedTeammateUpdate, liveUpdate: "immediate" | "held" = "immediate"): Promise<RestartOutcome> {
	return restartOnOwnSession(team, teammate, { settings, liveUpdate }, (stoppedTeams) => ({ message: composeSettingsMessage(describeSettings(requested), stoppedTeams), triggerTurn: false }));
}

/** Restarts a live teammate on its own session with its settings unchanged, grounded as team_resume grounds a resumed teammate. Only a resumptionPrompt starts work. */
function reloadTeammate(team: TeamState, teammate: TeammateState, resumptionPrompt: string | undefined): Promise<RestartOutcome> {
	return restartOnOwnSession(team, teammate, { liveUpdate: "reload" }, (stoppedTeams) => ({
		message: composeReloadMessage(team.name, teammate.name, teammate.lastModelActivityAt, resumptionPrompt, stoppedTeams),
		triggerTurn: resumptionPrompt !== undefined,
	}));
}

interface RestartOutcome {
	contextRestored: boolean;
}

/** The shared live restart: see restartWithSettings. After the restart the teammate receives `closingMessage`, with the teams the restart stopped. */
async function restartOnOwnSession(
	team: TeamState,
	teammate: TeammateState,
	startOptions: Pick<ChildStartOptions, "settings"> & { liveUpdate: LiveRestart },
	closingMessage: (stoppedTeams: Array<{ name: string; id: string }>) => { message: string; triggerTurn: boolean },
): Promise<RestartOutcome> {
	requireCurrentTeammate(team, teammate);
	requireNoLifecycleStart(teammate);
	teammate.lifecycleStart = startOptions.liveUpdate === "reload" ? "reload" : "settings update";
	const restart = teammate.deliveryQueue.then(async () => {
		const herdrParentPaneId = teammate.transport === "herdr" ? await validateHerdrAvailability() : undefined;
		requireCurrentTeammate(team, teammate);
		const sessionFile = sessionFileForResume(teammate);
		const statusBefore = team.statuses.get(teammate.name)!;
		const stoppedTeams = activeManagedTeams(team, teammate).map((manifest) => ({ name: manifest.name, id: manifest.id }));
		prepareTeammateStart(teammate, teammate.transport);
		await startTeammate(team, teammate, [...team.members.keys()], herdrParentPaneId, { ...startOptions, sessionFile, restartEmpty: sessionFile === undefined });
		team.statuses.set(teammate.name, statusBefore);
		persistActiveTeamManifest(team);
		return { sessionFile, stoppedTeams };
	});
	// Messages sent during the restart wait behind the closing message, which would otherwise call them earlier conversation.
	const grounded = restart.then(async ({ sessionFile, stoppedTeams }) => {
		if (sessionFile === undefined || teammate.needsBriefing) await kickoffTeammates(team, [teammate], true, undefined, true);
		const { message, triggerTurn } = closingMessage(stoppedTeams);
		await queueDelivery(team, "main", teammate, message, false, triggerTurn, true);
		return { contextRestored: sessionFile !== undefined };
	});
	teammate.deliveryQueue = grounded.then(() => undefined, () => undefined);
	try {
		return await grounded;
	} finally {
		teammate.lifecycleStart = undefined;
	}
}

/** Whether a living process of this session holds the team's lease. Another main that resumed the team holds it under its own session. */
function isLeaseHeldBy(teamId: string, sessionId: string | undefined): boolean {
	const lease = readTeamLeaseState(teamId);
	return lease.state === "claimed" && lease.mainSessionId === sessionId;
}

/**
 * A managing teammate's running teams, which a restart would stop: its shutdown stops every team it owns.
 * A running team's manifest is active and a living process of the manager's own session holds its lease. A manager that died abruptly leaves its manifests active behind a stale lease, and a team another main resumed is that main's, so neither counts.
 */
function activeManagedTeams(team: TeamState, teammate: TeammateState): TeamManifest[] {
	if (!teammate.canManageOwnTeams || !team.projectDirectory) return [];
	return listTeamManifests().manifests.filter((manifest) => manifest.originMainSessionId === teammate.sessionId && manifest.state === "active" && isLeaseHeldBy(manifest.id, teammate.sessionId));
}

/** The managing teammate's own teammates that are working, as their teams' manifests record them, named for main. */
function activeManagedTeammates(team: TeamState, teammate: TeammateState): string[] {
	return activeManagedTeams(team, teammate).flatMap((manifest) => manifest.members.filter((member) => member.active).map((member) => `"${member.name}" on team "${manifest.name}"`));
}

/** The live update failed before its replacement registered, and the error already describes recovery. */
class SettingsUpdateStartError extends Error {}

/** Applies a busy teammate's held update once it has settled, with no message waiting and no active team of its own. Main hears about the outcome. */
function applyHeldUpdate(team: TeamState, teammate: TeammateState): void {
	const update = teammate.processRecord!.heldUpdate!;
	teammate.processRecord!.heldUpdate = undefined;
	void restartWithSettings(team, teammate, update, "held").then(() => {
		notifyOwner(team, teammate, `Teammate "${teammate.name}" on team "${team.name}" (team ID: ${team.id ?? team.name}) settled, and its held settings update is applied (${describeSettings(update.requested)}). It continues in the same conversation.`);
	}, (error: unknown) => {
		const errorMessage = error instanceof Error ? error.message : String(error);
		appendTeamLog(team, { team: team.name, teammate: teammate.name, direction: "runtime", kind: "error", summary: preview(`held update for ${teammate.name} failed: ${errorMessage}`) });
		if (error instanceof SettingsUpdateStartError) {
			notifyOwner(team, teammate, errorMessage);
			return;
		}
		if (team.members.get(teammate.name) !== teammate) return;
		team.statuses.set(teammate.name, status("error", errorMessage));
		notifyOwner(team, teammate, `The held settings update for teammate "${teammate.name}" on team "${team.name}" (team ID: ${team.id ?? team.name}) failed.\nCause: ${errorMessage}\nCheck the teammate's status. Use team_resume to restart it if it stopped.`);
	});
}

/** @example describeSettings({ teammate: "x", model: "local/b", thinking: "high" }) // "model: local/b, thinking: high" */
function describeSettings(update: TeammateUpdate): string {
	return [
		update.model !== undefined && `model: ${update.model}`,
		update.thinking !== undefined && `thinking: ${update.thinking}`,
		update.extensionPaths !== undefined && `extensions: ${JSON.stringify(update.extensionPaths)}`,
		update.piCliArgs !== undefined && "Pi CLI options changed",
	].filter(Boolean).join(", ");
}

/** @example interruptForUpdateNotice({ teammate: "x", thinking: "high" }) // "Main interrupted your run to update your configuration (thinking: high). Your conversation continues after a restart." */
function interruptForUpdateNotice(update: TeammateUpdate): string {
	return `Main interrupted your run to update your configuration (${describeSettings(update)}). Your conversation continues after a restart.`;
}

function parseHerdrPaneId(stdout: string, teammateName: string): string {
	const response = JSON.parse(stdout) as { result?: { pane?: { pane_id?: string } } };
	const paneId = response.result?.pane?.pane_id;
	if (!paneId) throw new Error(`herdr pane split did not return a pane for teammate "${teammateName}"`);
	return paneId;
}

/** @example shellQuote("two words") // "'two words'" */
function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

async function attachHerdrTeammate(
	team: TeamState,
	teammate: TeammateState,
	participants: string[],
	herdrParentPaneId: string,
	options: ChildStartOptions,
	sessionArguments: string[],
	extraArguments: string[],
): Promise<void> {
	const environment = childEnvironmentOverrides(team, teammate, participants, options);
	const args = ["pane", "split", "--pane", herdrParentPaneId, "--direction", "right", "--no-focus", "--cwd", team.projectDirectory ?? process.cwd()];
	for (const [name, value] of Object.entries(environment)) {
		if (value !== undefined) args.push("--env", `${name}=${value}`);
	}
	const result = await runCommand("herdr", args);
	teammate.paneId = parseHerdrPaneId(result.stdout, teammate.name);
	await runCommand("herdr", ["pane", "rename", teammate.paneId, teammate.name]);
	const command = [
		...team.parentPiCommand,
		...sessionArguments,
		"-e",
		teamLiteExtensionPath,
		...teammate.extensionPaths.flatMap(extensionPath => ["-e", extensionPath]),
		...launchSettingArguments(teammate, options),
		...extraArguments,
	].map(shellQuote).join(" ");
	await runCommand("herdr", ["pane", "run", teammate.paneId, command]);
	appendSpawnLog(team, teammate);
}

async function readHerdrStartupErrors(paneId: string): Promise<string> {
	try {
		const { stdout } = await runCommand("herdr", ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", String(startupOutputLines), "--format", "text"], 2_000);
		// A pane mixes Pi's output with shell prompts and command echo. Only surface Pi-style diagnostic lines.
		const diagnostics = stripVTControlCharacters(stdout).split(/\r?\n/).filter((line) => /^(Error|Warning|Hint): /.test(line));
		return diagnostics.some((line) => line.startsWith("Error: ")) ? diagnostics.join("\n") : "";
	} catch {
		// The pane may have closed or the Herdr server may be unavailable. Keep the original timeout.
		return "";
	}
}

/** Every child registers its delivery runtime through the parent callback; startup completes only after registration. */
async function awaitChildRegistration(teammate: TeammateState, readStartupOutput: () => string | Promise<string>, signal?: AbortSignal, fenceStart?: () => void): Promise<void> {
	signal?.throwIfAborted();
	const timeoutError = new Error(`Timed out waiting for teammate ${teammate.name} to register`);
	const record = teammate.processRecord!;
	let readinessTimeout: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			teammate.ready!,
			new Promise<never>((_, reject) => {
				readinessTimeout = setTimeout(() => {
					if (!record.registered) fenceStart?.();
					reject(timeoutError);
				}, 30_000);
				onAbort = () => reject(signal!.reason);
				signal?.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} catch (error) {
		teammate.rejectReady?.(error instanceof Error ? error : new Error(String(error)));
		if (error === timeoutError) throw withStartupOutput(timeoutError, await readStartupOutput());
		throw error;
	} finally {
		if (readinessTimeout) clearTimeout(readinessTimeout);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

async function startTeammate(
	team: TeamState,
	teammate: TeammateState,
	participants: string[],
	herdrParentPaneId?: string,
	startOptions: ChildStartOptions = {},
): Promise<void> {
	startOptions.signal?.throwIfAborted();
	const { args } = checkedPiCliArgs(teammate, startOptions.settings?.piCliArgs ?? teammate.piCliArgs);
	// Node reports a missing working directory as an event that would end main.
	if (team.projectDirectory) fs.accessSync(team.projectDirectory, fs.constants.X_OK);
	// A Pi session has no lock against a second writer, so a restart ends the previous process, or closes its pane, before it starts the next.
	await stopRpcTeammate(teammate);
	await closeHerdrPane(teammate);
	const { settings, sessionFile, liveUpdate, signal } = startOptions;
	if (liveUpdate) requireCurrentTeammate(team, teammate);
	const previous = liveUpdate ? {
		model: teammate.model, thinking: teammate.thinking,
		extensionPaths: [...teammate.extensionPaths], piCliArgs: [...teammate.piCliArgs],
	} : undefined;
	const reverse: SessionSettings = {};
	const attached = startOptions.restoreSettings && sessionFile ? SessionManager.open(sessionFile).buildSessionContext() : undefined;
	let record: ProcessRecord | undefined;
	const previousRecord = teammate.processRecord;
	// Invalidate callbacks immediately, even while the transport is still collecting diagnostics.
	const fenceStart = previous ? () => { (record ?? previousRecord!).id = crypto.randomUUID(); } : undefined;
	try {
		if (settings) applyTeammateSettings(teammate, settings, sessionFile, previous && reverse);
		const sessionArguments = launchSessionArguments(team, teammate, startOptions);
		record = teammate.processRecord = { id: crypto.randomUUID(), registered: false, stopRequested: false, quitReported: false };
		if (teammate.transport === "herdr") {
			await attachHerdrTeammate(team, teammate, participants, herdrParentPaneId!, startOptions, sessionArguments, args);
			const paneId = teammate.paneId!;
			await awaitChildRegistration(teammate, () => readHerdrStartupErrors(paneId), signal, fenceStart);
			return;
		}
		const readStartupStderr = attachRpcTeammate(team, teammate, participants, startOptions, sessionArguments, args, fenceStart);
		await awaitChildRegistration(teammate, readStartupStderr, signal, fenceStart);
	} catch (error) {
		// A conversation that didn't join keeps the settings it had.
		if (attached && !record?.registered) {
			await stopRpcTeammate(teammate);
			await closeHerdrPane(teammate);
			applyTeammateSettings(teammate, { teammate: teammate.name, model: attached.model ? `${attached.model.provider}/${attached.model.modelId}` : undefined, thinking: attached.thinkingLevel as ThinkingLevel }, sessionFile);
		}
		if (!previous || record?.registered) throw error;
		fenceStart!();
		const failed = failedLiveRestart[liveUpdate!];
		let remedy = failed.remedy;
		try {
			await restoreFailedUpdate(team, teammate, previous, reverse, sessionFile, failed.status);
		} catch (recoveryError) {
			remedy = `Could not finish restoring previous settings: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}. Check the stopped process or pane and the saved session before resuming.`;
		}
		throw new SettingsUpdateStartError(`${failed.label} teammate "${teammate.name}" on team "${team.name}" (team ID: ${team.id ?? team.name}) failed before the new Pi registered.\nCause: ${error instanceof Error ? error.message : String(error)}\n${remedy}`, { cause: error });
	}
}

async function restoreFailedUpdate(team: TeamState, teammate: TeammateState, previous: TeammateSettings, reverse: SessionSettings, sessionFile: string | undefined, stoppedPhrase: string): Promise<void> {
	try {
		await stopRpcTeammate(teammate);
		await closeHerdrPane(teammate);
		if (team.stopping || teams.get(team.id ?? team.name) !== team || !team.manifest) throw new Error("The team is no longer active");
		requireCurrentTeammate(team, teammate);
		if (sessionFile && (reverse.model !== undefined || reverse.thinking !== undefined)) {
			const session = SessionManager.open(sessionFile);
			if (reverse.model !== undefined) appendSessionModel(session, reverse.model);
			if (reverse.thinking !== undefined) session.appendThinkingLevelChange(reverse.thinking);
		}
	} finally {
		if (team.members.get(teammate.name) === teammate) {
			changeWorking(team, teammate, () => {
				Object.assign(teammate, previous, { alive: false, active: false, deliveryUrl: undefined, ready: undefined, resolveReady: undefined, rejectReady: undefined });
			});
			team.statuses.set(teammate.name, status("stopped", stoppedPhrase));
		}
	}
	persistActiveTeamManifest(team);
}

function manifestMemberFromTeammate(teammate: TeammateState): TeamManifestMember {
	if (!teammate.sessionId || !teammate.sessionFile) {
		throw new Error(`Teammate ${teammate.name} has no reported session identity`);
	}
	if (fs.existsSync(teammate.sessionFile)) teammate.sessionMaterialized = true;
	return {
		...teammateRecord(teammate),
		sessionMaterialized: teammate.sessionMaterialized,
		...(teammate.importPending ? { importPending: true } : {}),
		...(teammate.needsBriefing ? { needsBriefing: true } : {}),
	};
}

/** Fresh teammates join the manifest after registration; imports reserve their selected identity before startup. */
function registeredManifestMembers(team: TeamState): TeamManifestMember[] {
	return [...team.members.values()].filter((teammate) => teammate.sessionId).map(manifestMemberFromTeammate);
}

function createTeamManifest(team: TeamState): TeamManifest {
	const timestamp = new Date().toISOString();
	return {
		version: 2, id: team.id!, name: team.name, originMainSessionId: team.parentSession!.id,
		projectDirectory: team.projectDirectory!, teamPrompt: team.teamPrompt, showOnHerdrPanes: team.showOnHerdrPanes,
		members: registeredManifestMembers(team), state: "active", createdAt: team.manifest?.createdAt ?? timestamp, updatedAt: timestamp,
	};
}

/** While the session shuts down, a team's file keeps who was running until shutdownTeam writes the outcome, in case this process is killed before that. */
function persistActiveTeamManifest(team: TeamState, removed?: ReadonlySet<string>): void {
	if (!team.manifest || team.interrupted || !teams.has(team.id ?? team.name)) return;
	const manifest: TeamManifest = {
		...team.manifest,
		members: registeredManifestMembers(team).filter(({ name }) => !removed?.has(name)),
		state: "active",
		updatedAt: new Date().toISOString(),
		shutdownAt: undefined,
		expiresAt: undefined,
		interrupted: undefined,
	};
	writeTeamManifest(manifest);
	team.manifest = manifest;
}

function isHerdrPaneNotFound(error: unknown): boolean {
	return error instanceof Error && error.message.includes('"code":"pane_not_found"');
}

async function closeHerdrPane(teammate: TeammateState): Promise<void> {
	if (!teammate.paneId) return;
	teammate.processRecord!.stopRequested = true;
	teammate.processRecord!.lifeline?.destroy();
	try {
		await runCommand("herdr", ["pane", "close", teammate.paneId], 10_000);
	} catch (error) {
		if (!isHerdrPaneNotFound(error)) throw error;
	}
	teammate.paneId = undefined;
}

async function stopRpcTeammate(teammate: TeammateState, exitTimeoutMilliseconds?: number): Promise<boolean> {
	const processToStop = teammate.process;
	if (!processToStop) return !teammate.alive;
	if (processToStop.exitCode !== null || processToStop.signalCode !== null) return true;

	const exited = await new Promise<boolean>((resolve) => {
		let forceKillTimeout: ReturnType<typeof setTimeout> | undefined;
		const finish = (exited: boolean): void => {
			clearTimeout(forceKillTimeout);
			clearTimeout(exitTimeout);
			processToStop.off("exit", onExit);
			resolve(exited);
		};
		const onExit = (): void => finish(true);
		const exitTimeout = exitTimeoutMilliseconds === undefined ? undefined : setTimeout(() => finish(false), exitTimeoutMilliseconds);
		processToStop.once("exit", onExit);
		teammate.processRecord!.stopRequested = true;
		processToStop.kill("SIGTERM");
		if (!teammate.canManageOwnTeams) {
			forceKillTimeout = setTimeout(() => processToStop.kill("SIGKILL"), defaultRpcShutdownGraceMilliseconds);
			forceKillTimeout.unref();
		}
	});
	if (exited) teammate.process = undefined;
	return exited;
}

/** The teammates main's own stop interrupts, read before it stops them; undefined when none is running or the team has no saved record to keep them in. */
function interruptedTeammates(team: TeamState, byTeammate: boolean): TeamManifest["interrupted"] {
	const running = [...team.members.values()].filter((teammate) => teammate.alive && teammate.sessionId);
	if (running.length === 0 || !team.lease) return undefined;
	return { ...(byTeammate ? { byTeammate } : {}), mainSessionId: team.lease.mainSessionId, teammates: running.map((teammate) => teammate.name), working: running.filter((teammate) => teammateSummary(teammate).active).map((teammate) => teammate.name) };
}

async function shutdownTeam(team: TeamState, interrupted?: TeamManifest["interrupted"], discardNewAttachment = false): Promise<string[]> {
	team.stopping = true;
	team.workingChanged();
	if (team.removal) await team.removal;
	const errors: string[] = [];
	for (const teammate of team.members.values()) {
		if (teammate.transport === "herdr") {
			teammate.alive = false;
			try {
				await closeHerdrPane(teammate);
			} catch (error) {
				errors.push(error instanceof Error ? error.message : String(error));
			}
			continue;
		}
		await stopRpcTeammate(teammate);
	}
	for (const teammate of team.members.values()) {
		if (!teammate.importPending) continue;
		if (teammate.processRecord?.registered) {
			teammate.importPending = undefined;
			continue;
		}
		team.members.delete(teammate.name);
	}
	if (team.manifest && discardNewAttachment && registeredManifestMembers(team).length === 0) {
		discardTeamImportReservation(team.manifest.id);
		team.manifest = undefined;
	}
	if (team.manifest) {
		try {
			const shutdownAt = new Date().toISOString();
			team.manifest = {
				...team.manifest,
				members: registeredManifestMembers(team),
				state: "dormant",
				updatedAt: shutdownAt,
				shutdownAt,
				expiresAt: new Date(Date.parse(shutdownAt) + dormantManifestRetentionMilliseconds).toISOString(),
				interrupted: keepInterrupted(interrupted, (name) => team.members.has(name)),
			};
			writeTeamManifest(team.manifest);
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}
	if (team.lease) {
		try {
			releaseTeamLease(team.lease);
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
		team.lease = undefined;
	}
	teams.delete(team.id ?? team.name);
	return errors;
}

function closeCallbackServerIfUnused(): void {
	if (teams.size > 0 || !callbackServer) return;
	callbackServer.close();
	lifelineServer!.close();
	callbackServer = undefined;
	lifelineServer = undefined;
	callbackReady = undefined;
	callbackUrl = "";
}

/**
 * Accepts one connection per Herdr pane teammate process. Its first line names the teammate and its process id, and its close is that process ending.
 * A raw socket, because a Bun HTTP server does not report a client that died while its request was open.
 */
function acceptLifeline(socket: net.Socket): void {
	socket.on("error", () => undefined);
	socket.once("data", (hello: Buffer) => {
		const { token, team: teamId, from, process: processId } = parseLifelineHello(hello);
		const team = token === callbackToken ? teams.get(String(teamId)) : undefined;
		const teammate = team?.members.get(String(from));
		const record = teammate?.processRecord;
		if (!team || !teammate || !record || record.id !== processId) {
			socket.destroy();
			return;
		}
		record.lifeline = socket;
		socket.on("close", () => recordAbruptEnd(team, teammate, record));
	});
}

/** Any local process can connect, so a hello that is not JSON names nobody. */
function parseLifelineHello(hello: Buffer): { token?: unknown; team?: unknown; from?: unknown; process?: unknown } {
	try {
		return JSON.parse(hello.toString("utf8")) as { token?: unknown; team?: unknown; from?: unknown; process?: unknown };
	} catch {
		return {};
	}
}

function listenOnLoopback(server: http.Server | net.Server): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
	});
}

async function ensureCallbackServer(): Promise<void> {
	if (callbackReady) return callbackReady;

	const server = http.createServer((request, response) => {
		void handleCallbackRequest(request, response);
	});
	callbackServer = server;
	lifelineServer = net.createServer(acceptLifeline);

	callbackReady = Promise.all([listenOnLoopback(server), listenOnLoopback(lifelineServer)]).then(([callbackPort, port]) => {
		callbackUrl = `http://127.0.0.1:${callbackPort}/callback`;
		lifelinePort = port;
	});
	return callbackReady;
}

async function readJsonBody(request: http.IncomingMessage): Promise<JsonRecord> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonRecord;
}

function writeJson(response: http.ServerResponse, statusCode: number, payload: JsonRecord): void {
	const body = JSON.stringify(payload);
	response.writeHead(statusCode, {
		"content-type": "application/json",
		"content-length": Buffer.byteLength(body),
	});
	response.end(body);
}

function validateChildDeliveryUrl(rawUrl: string, teammateName: string): string {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new Error(`Invalid delivery URL for ${teammateName}`);
	}
	const port = Number(url.port);
	if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || !Number.isInteger(port) || port < 1 || port > 65_535 || url.pathname !== "/deliver") {
		throw new Error(`Invalid delivery URL for ${teammateName}`);
	}
	return url.toString();
}

/** The child reports the model, thinking level, and context usage it runs with. They replace what main requested, because Pi may clamp the thinking level or restore other settings from the session. */
function applyRuntimeFacts(teammate: TeammateState, facts: JsonRecord): void {
	if (typeof facts.model !== "string" || typeof facts.thinking !== "string") throw new Error(`Teammate ${teammate.name} reported invalid runtime facts`);
	teammate.model = facts.model;
	teammate.thinking = facts.thinking as ThinkingLevel;
	teammate.contextPercent = (facts.contextPercent as number | null) ?? undefined;
}

/**
 * A failed run shows through the same error status and log row as a failed delivery. A later completed run restores the status the failure replaced, unless the teammate has set its own since.
 * A cancelled run is neither: Pi can record an aborted run's last turn as an error, so the final cancellation flag decides.
 */
function recordRunOutcome(team: TeamState, teammate: TeammateState, event: JsonRecord): void {
	if (event.aborted === true) return;
	const current = team.statuses.get(teammate.name)!;
	if (event.outcome === "error") {
		const errorMessage = String(event.errorMessage);
		const failure = status("error", errorMessage);
		teammate.runFailure = { failure, replaced: current === teammate.runFailure?.failure ? teammate.runFailure.replaced : current };
		team.statuses.set(teammate.name, failure);
		appendTeamLog(team, { team: team.name, teammate: teammate.name, direction: "runtime", kind: "error", summary: preview(`${teammate.name} run failed: ${errorMessage}`), details: { error: errorMessage } });
		notifyOwner(team, teammate, `Teammate "${teammate.name}" on team "${team.name}" (team ID: ${team.id ?? team.name}) ended its latest run on an error.\nCause: ${errorMessage}\nEarlier steps of that run may have completed. Check the teammate's status and team_log before sending it more work.`, true);
		return;
	}
	if (event.outcome !== "completed" || !teammate.runFailure) return;
	if (current === teammate.runFailure.failure) team.statuses.set(teammate.name, teammate.runFailure.replaced);
	teammate.runFailure = undefined;
}

function handleChildEvent(team: TeamState, teammate: TeammateState, event: JsonRecord): void {
	if (event.type === "agent_start" || event.type === "work_queued") {
		changeWorking(team, teammate, () => { teammate.active = true; });
		if (teammate.unconfirmedDelivery) confirmLateDelivery(team, teammate);
	}
	if (event.type === "agent_settled" || event.type === "session_shutdown") changeWorking(team, teammate, () => {
		teammate.active = false;
		if (event.type === "session_shutdown") teammate.alive = false;
	});
	if (event.type === "agent_settled") recordRunOutcome(team, teammate, event);
	if (event.type === "agent_settled" && teammate.processRecord?.heldUpdate && !teammate.processRecord.stopRequested && !team.stopping && !teammateSummary(teammate).active) applyHeldUpdate(team, teammate);
	if (event.type === "runtime_facts") applyRuntimeFacts(teammate, event);
	if (event.type === "session_shutdown") teammate.deliveryUrl = undefined;
	if (event.type === "session_shutdown" && event.reason === "quit") recordQuit(team, teammate, event.signal);
	const logInput = normalizeChildEvent(team.name, teammate.name, event);
	if (logInput) appendTeamLog(team, logInput);
	if (["agent_start", "work_queued", "agent_settled", "session_shutdown"].includes(String(event.type))) persistActiveTeamManifest(team);
}

async function handleCallbackRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
	try {
		const body = await readJsonBody(request);
		if (body.token !== callbackToken) {
			writeJson(response, 403, { error: "invalid token" });
			return;
		}

		const team = resolveCallbackTeam(String(body.team));
		const from = compactName(String(body.from));
		const tool = String(body.tool);
		const args = (body.args ?? {}) as JsonRecord;
		const teammate = team.members.get(from);
		if (!teammate) throw new Error(`Unknown teammate: ${from}`);
		if (body.process !== teammate.processRecord?.id) throw new Error(`Teammate ${from} on team ${team.name} was restarted. This process is no longer that teammate.`);

		if (tool === "register") {
			const url = String(args.url ?? "");
			const sessionId = args.sessionId;
			const sessionFile = args.sessionFile;
			if (typeof sessionId !== "string" || typeof sessionFile !== "string" || !path.isAbsolute(sessionFile)) {
				throw new Error(`Teammate ${from} reported an invalid session identity`);
			}
			try {
				teammate.deliveryUrl = validateChildDeliveryUrl(url, from);
			} catch (error) {
				const failure = error instanceof Error ? error : new Error(String(error));
				teammate.rejectReady?.(failure);
				throw failure;
			}
			if (teammate.session && sessionId !== teammate.sessionId) {
				const failure = new Error(`Session ${teammate.sessionId} registered as ${sessionId} at ${sessionFile}; refusing replacement identity.`);
				teammate.rejectReady?.(failure);
				throw failure;
			}
			teammate.sessionId = sessionId;
			teammate.sessionFile = sessionFile;
			teammate.lastModelActivityAt = args.lastModelActivityAt as string | undefined;
			teammate.sessionMaterialized = fs.existsSync(sessionFile);
			applyRuntimeFacts(teammate, args);
			changeWorking(team, teammate, () => {
				teammate.alive = true;
				teammate.active = false;
			});
			team.statuses.set(teammate.name, status("idle", "Spawned"));
			teammate.processRecord!.registered = true;
			teammate.resolveReady?.();
			writeJson(response, 200, { accepted: true, team: team.name, from, ...(teammate.transport === "herdr" ? { lifelinePort } : {}) });
			return;
		}

		if (tool === "event") {
			handleChildEvent(team, teammate, (args.event ?? {}) as JsonRecord);
			writeJson(response, 200, { accepted: true, team: team.name, from });
			return;
		}

		if (tool === "team_context") {
			writeJson(response, 200, {
				...selectableTeam(team),
				from,
				participants: [...team.members.keys()],
				status: formatStatus(team),
			});
			return;
		}

		if (tool === "team_send_message") {
			const candidates = [selectableTeam(team)];
			const selections = resolveTargets(candidates, args.targets as string[]);
			const message = String(args.message ?? "");
			const interrupted = interruptedTeammateIds(candidates, selections, args.interrupt as boolean | string[] | undefined);
			const recipients = selections.flatMap((selection) => selection.teammates).filter((recipient) => recipient.name !== from);
			if (recipients.length === 0) throw new Error(onlySenderSelectedError);
			for (const recipient of recipients) enqueueDelivery(team, from, team.members.get(recipient.name)!, message, interrupted.has(recipient.teammateId));
			writeJson(response, 200, { published: true, teams: [{ ...teamIdentity(team), status: formatStatus(team) }], instruction: "Do not wait for replies. Teammates will message you back." });
			return;
		}

		if (tool === "send_main_message") {
			const rawMessage = String(args.message ?? "");
			const details: TeamMessageDetails = { team: team.name, from, sentAt: new Date().toISOString(), message: rawMessage };
			appendTeamLog(team, {
				team: team.name,
				teammate: from,
				direction: "teammate->main",
				kind: "main_message",
				summary: preview(rawMessage),
				details: { from, to: "main", message: rawMessage },
			});
			team.ownerPi.sendMessage(
				{ customType: teamMessageType, content: `[${team.name}/${from}] ${rawMessage}`, display: true, details },
				{ deliverAs: "steer", triggerTurn: true },
			);
			writeJson(response, 200, mainMessageResult(team));
			return;
		}

		if (tool === "team_status") {
			const gerund = args.gerund as string | undefined;
			const phrase = args.phrase as string | undefined;
			updateStatus(team, from, gerund, phrase);
			logStatusDeclaration(team, from, gerund, phrase);
			writeJson(response, 200, { ...teamIdentity(team), status: formatStatus(team), view: parentStatusView(team) });
			return;
		}

		writeJson(response, 400, { error: `unknown tool: ${tool}` });
	} catch (error) {
		writeJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
	}
}

const piCliArgsGuidance = "When a dedicated tool input param exists for your need, use it over a CLI argument. `piCliArgs` is for when you need something the API doesn't support.";

type ShallowForkWriter = (context: ExtensionContext, projectDirectory?: string) => string;

const forkContextDescription = "Start as a fork of your context window rather than fresh. Defaults to false.";
const shallowForkDescription = `${forkContextDescription} true forks shallow (recommended): your whole current context window, without previous ones, so the teammate can't /tree into those. What extensions saved, such as Code Mode's stored values, stays behind too. { deep: true } also brings every previous window, from before compactions and context edits, which you don't see now either. You probably want the teammate to fork you in your current form, not a previous one.`;

/** @example forkContextSchema(false).type // "boolean" */
function forkContextSchema(shallow: boolean) {
	return shallow
		? Type.Union([Type.Boolean(), Type.Object({ deep: Type.Boolean() }, { additionalProperties: false })], { description: shallowForkDescription, default: false })
		: Type.Boolean({ description: forkContextDescription, default: false });
}

function teammateSchema(modelGuidance: string, shallow: boolean) {
	return Type.Object({
		name: Type.String({ description: "Teammate name" }),
		systemPrompt: Type.String({ description: "Individual teammate instructions, delivered in the custom startup briefing" }),
		model: Type.Optional(Type.String({ description: `Canonical provider/model id. Required without session, unless piCliArgs supplies a model or session. With a session, omission restores Pi's settings. ${modelGuidance}` })),
		session: Type.Optional(Type.String({ minLength: 1, description: "Stopped Pi session: exact ID in the team's project (resume or create), or existing absolute JSONL path, including from another project. An ID found only in another project is refused. Confirm its original process is stopped. A teammate in a stopped team moves here; running teams and pending reminders block attachment." })),
		thinking: Type.Optional(StringEnum(thinkingLevels, { description: "Thinking level. Defaults to xhigh without session; with session, omission restores Pi's settings." })),
		forkContext: Type.Optional(forkContextSchema(shallow)),
		canManageOwnTeams: Type.Optional(Type.Boolean({ description: "Allow this teammate to create and manage teams of its own. Defaults to false.", default: false })),
		showOnHerdrPane: Type.Optional(Type.Boolean({ description: "Open a visible Herdr pane for this teammate. Defaults to false.", default: false })),
		extensionPaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true, description: "Trusted extension files or directories to load alongside the team runtime. Use existing absolute paths. Saved for later resume; discovered extensions also load." })),
		piCliArgs: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: `Extra Pi CLI options, one argument per string. Saved for later restarts. Do not include secrets. ${piCliArgsGuidance}` })),
	}, { additionalProperties: false, if: { anyOf: [
		{ required: ["session"] },
		{ required: ["piCliArgs"], properties: { piCliArgs: { contains: { enum: ["--model", "--session", "--session-id"] } } } },
	] }, else: { required: ["model"] } });
}

function teammateUpdateSchema() {
	return Type.Object({
		teammate: Type.String({ minLength: 1, description: "Teammate name or Pi session ID" }),
		model: Type.Optional(Type.String({ description: "New canonical provider/model id." })),
		thinking: Type.Optional(StringEnum(thinkingLevels, { description: "New thinking level." })),
		extensionPaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true, description: "New list of trusted extension files or directories, replacing the saved list. Use existing absolute paths." })),
		piCliArgs: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: `Replace saved Pi CLI options, one argument per string. Omit to keep them, or pass [] to clear them. Do not include secrets. ${piCliArgsGuidance}` })),
	}, { additionalProperties: false });
}

/** A start that main didn't live to finish stays reserved, because its child may still run. @example pendingImportError({ members: [] } as TeamManifest) // undefined */
function pendingImportError(manifest: TeamManifest, operation: "resumed" | "removed" = "resumed"): string | undefined {
	const pending = manifest.members.filter((member) => member.importPending);
	if (pending.length === 0) return undefined;
	return `Session(s) ${pending.map((member) => `${member.teammateId} at ${member.sessionFile}`).join(", ")}: import pending in team ${manifest.id}, main ${manifest.originMainSessionId}, project ${manifest.projectDirectory}. Previous child startup is unresolved; not ${operation}.`;
}

type RemovedTeammate = Pick<TeamManifestMember, "name" | "teammateId" | "sessionFile">;

const removalInstruction = "Each removed teammate's conversation stays in its sessionFile. Remaining teammates are not told; message them if they relied on it.";

function refuseRemoval(reason: string): never {
	throw new Error(`${reason} Nothing was removed.`);
}

function unconfirmedStop(name: string): string {
	return `Could not confirm that teammate "${name}" stopped.`;
}

/** One sentence per removed teammate whose session still owes wakes; they fire when that session is opened again. Absent when none does. Reads entries as Pi does, skipping malformed lines. */
function pendingWakesField(removed: RemovedTeammate[]): { pendingWakes?: string[] } {
	const pendingWakes = removed.flatMap(({ name, teammateId, sessionFile }) => {
		if (!fs.existsSync(sessionFile)) return [];
		const pending = pendingWakeCount(parseSessionEntries(fs.readFileSync(sessionFile, "utf8")) as SessionEntry[], teammateId);
		if (pending === 0) return [];
		return [pending === 1
			? `Removed ${name}. 1 pending wake stays with its session and fires when the session is opened again.`
			: `Removed ${name}. ${pending} pending wakes stay with its session and fire when the session is opened again.`];
	});
	return pendingWakes.length > 0 ? { pendingWakes } : {};
}

function runningRemovalRefusal(team: TeamState, teammate: TeammateState, queued: boolean): string | undefined {
	const { name, processRecord, alive } = teammate;
	if (teammate.transport === "herdr" && alive) return `Teammate "${name}" runs in a Herdr pane, where main cannot confirm that its Pi stops. Remove it after its Pi exits.`;
	if (teammate.importPending || teammate.lifecycleStart || teammate.pendingSettingsUpdates > 0 || !teammate.sessionId || !teammate.sessionFile || (alive && !processRecord?.registered)) return `Teammate "${name}" is still starting. Remove it once it is ready.`;
	if (alive && (teammate.active || queued)) return `Teammate "${name}" is working or has queued messages. Wait until it is idle, then remove it.`;
	const runningTeams = activeManagedTeams(team, teammate);
	if (runningTeams.length > 0) return `Teammate "${name}" manages running teams: ${runningTeams.map((manifest) => `"${manifest.name}" (team ID: ${manifest.id})`).join(", ")}. Ask it to shut them down, then remove it.`;
	if (team.stopping || (teammate.transport === "herdr" && (!processRecord?.lifeline?.destroyed || processRecord.stopRequested))) return unconfirmedStop(name);
	return undefined;
}

/** Block later delivery until selected children have exited and their membership is gone. */
function removeFromRunningTeam(team: TeamState, teammates: TeammateState[]): Promise<{ pendingWakes?: string[] }> {
	for (const teammate of teammates) {
		const refusal = runningRemovalRefusal(team, teammate, teammate.pendingTurnDeliveries > 0);
		if (refusal) refuseRemoval(refusal);
	}
	const removal = Promise.all(teammates.map(({ deliveryQueue }) => deliveryQueue)).then(async () => {
		for (const teammate of teammates) {
			const refusal = runningRemovalRefusal(team, teammate, false);
			if (refusal) refuseRemoval(refusal);
		}
		const stopped = await Promise.all(teammates.map((teammate) => teammate.transport === "herdr" || stopRpcTeammate(teammate, 10_000)));
		const unconfirmed = stopped.indexOf(false);
		if (unconfirmed !== -1) refuseRemoval(unconfirmedStop(teammates[unconfirmed].name));
		const pendingWakes = pendingWakesField(teammates.map((teammate) => ({ ...teammateReference(teammate), sessionFile: teammate.sessionFile! })));
		const removed = new Set(teammates.map(({ name }) => name));
		persistActiveTeamManifest(team, removed);
		for (const name of removed) {
			team.members.delete(name);
			team.statuses.delete(name);
		}
		return pendingWakes;
	});
	const settled = removal.then(() => undefined, () => undefined).finally(() => { team.removal = undefined; });
	team.removal = settled;
	for (const teammate of teammates) teammate.deliveryQueue = settled;
	return removal;
}

function reattachmentPlan(manifest: TeamManifest, mainSessionId: string, crashed: boolean): { interrupted?: TeamManifest["interrupted"]; inPanes: string[] } {
	if (!crashed) return { interrupted: manifest.interrupted?.mainSessionId === mainSessionId ? manifest.interrupted : undefined, inPanes: [] };
	const running = manifest.members.filter((member) => member.live);
	// A Herdr pane Pi can outlive main's crash; do not start a second process on its session.
	const background = running.filter((member) => !member.showOnHerdrPane);
	return {
		interrupted: { mainSessionId, teammates: background.map(({ name }) => name), working: background.filter(({ active }) => active).map(({ name }) => name) },
		inPanes: running.filter(({ showOnHerdrPane }) => showOnHerdrPane).map(({ name }) => name),
	};
}

function removeFromDormantTeam(current: TeamManifest, identifiers: string[]): ReturnType<typeof toolResult> {
	const pending = pendingImportError(current, "removed");
	if (pending) refuseRemoval(pending);
	const selected = resolveTeammates(current.members, identifiers);
	for (const member of selected) {
		if (member.showOnHerdrPane || member.live) refuseRemoval(unconfirmedStop(member.name));
	}
	const removed = selected.map(({ name, teammateId, sessionFile }) => ({ name, teammateId, sessionFile }));
	const pendingWakes = pendingWakesField(removed);
	const members = removeStoppedTeammates(current, selected.map(({ teammateId }) => teammateId));
	return toolResult({ ...teamIdentity(current), removed, teammates: members.map(({ name, teammateId, live, active }) => ({ name, teammateId, live, active })), ...pendingWakes, instruction: removalInstruction });
}

function restoreTeamState(owner: symbol, ownerPi: ExtensionAPI, workingChanged: () => void, parentPiCommand: string[], manifest: TeamManifest, lease: TeamLease): TeamState {
	const team: TeamState = {
		owner,
		ownerPi,
		workingChanged,
		parentPiCommand,
		id: manifest.id,
		name: manifest.name,
		projectDirectory: manifest.projectDirectory,
		showOnHerdrPanes: false,
		teamPrompt: manifest.teamPrompt,
		members: new Map(),
		statuses: new Map([["main", status("available", "Main agent")]]),
		created: manifest.createdAt,
		manifest,
		lease,
		log: [],
		nextLogSequence: 1,
	};
	for (const member of manifest.members) {
		const teammate = createTeammateState(member);
		teammate.sessionId = member.teammateId;
		teammate.sessionFile = member.sessionFile;
		teammate.sessionMaterialized = member.sessionMaterialized;
		teammate.session = member.session;
		teammate.importPending = member.importPending;
		teammate.needsBriefing = member.needsBriefing;
		teammate.contextPercent = member.contextPercent;
		teammate.alive = false;
		team.members.set(teammate.name, teammate);
		team.statuses.set(teammate.name, status("stopped", "Stopped"));
	}
	return team;
}

function prepareTeammateStart(teammate: TeammateState, transport: TeammateTransport): void {
	teammate.transport = transport;
	teammate.ready = new Promise<void>((resolve, reject) => {
		teammate.resolveReady = resolve;
		teammate.rejectReady = reject;
	});
}

function sessionFileForResume(teammate: TeammateState): string | undefined {
	if (!teammate.sessionFile) throw new Error(`Teammate ${teammate.name} has no reported session file`);
	if (fs.existsSync(teammate.sessionFile)) return teammate.sessionFile;
	if (teammate.sessionMaterialized) {
		throw new Error(`Materialized session file for ${teammate.name} is missing: ${teammate.sessionFile}`);
	}
	// Pi assigns a session path before its first assistant response creates the file.
	return undefined;
}

/**
 * The command that starts another instance of the Pi running this extension, for RPC and Herdr teammates.
 * A Bun standalone Pi is its own executable and reports an embedded entry. Otherwise, including in an SDK host, it is the Pi package's CLI script.
 * The script's `env node` shebang finds the runtime at each start, so a removed runtime path, such as an upgraded Homebrew keg, cannot break later starts.
 * @example piCommand("/$bunfs/root/pi", "/opt/pi/pi", "/opt/pi") // ["/opt/pi/pi"]
 */
function piCommand(entry: string, runtime: string, packageDirectory: string): string[] {
	if (/\$bunfs|~BUN/.test(entry)) return [runtime];
	const manifest = JSON.parse(fs.readFileSync(path.join(packageDirectory, "package.json"), "utf8")) as { bin: { pi: string } };
	return [path.join(packageDirectory, manifest.bin.pi)];
}

const projectDirectorySchema = Type.Optional(Type.String({ minLength: 1, description: "Absolute project directory to find saved teams in. Omit to use the current Pi project." }));

/** The project whose saved teams a tool reads: the requested one, or this Pi's own. */
function selectedProject(context: ExtensionContext, toolName: string, requested?: string): string {
	const projectDirectory = requested ?? context.sessionManager?.getCwd?.() ?? context.cwd;
	if (!projectDirectory) throw new Error(`${toolName} requires a project directory`);
	if (requested && !(path.isAbsolute(requested) && fs.statSync(requested, { throwIfNoEntry: false })?.isDirectory())) throw new Error(`projectDirectory must name an existing absolute directory: ${JSON.stringify(requested)}.`);
	return canonicalProjectDirectory(projectDirectory);
}

export default function (pi: ExtensionAPI) {
	if (isInertTeamCopy(teamLiteExtensionPath)) return;
	const childRuntimeConfig = readChildRuntimeConfig();
	const owner = Symbol("pi-simple-team-owner");
	// Registered before the shutdown handlers that wait: a closed terminal stops this process and its teammates together, and their ends must not count as earlier ones.
	pi.on("session_shutdown", (event) => {
		// A quit or reload keeps the running teammates for the next start. Switching to another session releases them.
		const keepsTeams = event.reason === "quit" || event.reason === "reload";
		for (const team of teams.values()) {
			if (team.owner !== owner) continue;
			team.interrupted = keepsTeams ? interruptedTeammates(team, childRuntimeConfig !== undefined) : undefined;
			team.stopping = true;
		}
	});
	if (childRuntimeConfig) {
		registerChildTools(pi, childRuntimeConfig);
		if (!childRuntimeConfig.canManageOwnTeams) {
			registerReminders(pi);
			return;
		}
	}

	const parentPiCommand = piCommand(process.argv[1], process.execPath, getPackageDir());
	const sessionTeammateRoster = childRuntimeConfig?.participants ?? [];
	let editorRows: EditorRows | undefined;
	const workingChanged = (): void => editorRows?.setWorkers(ownedWorkingTeammates(owner).map((worker) => ({ ...worker, hue: actorHueToken(worker.name, sessionTeammateRoster) })));
	pi.on("session_start", (_event, context) => {
		if (context.mode !== "tui") return;
		editorRows ??= new EditorRows(context.ui);
		workingChanged();
	});
	registerReminders(pi, (pending) => editorRows?.setReminders(pending));

	/** One project's manifests that team_resume can select, by default the current one's: all for main, only its own for a managing teammate. */
	function resumableTeamManifests(context: ExtensionContext, toolName: string, projectDirectory = selectedProject(context, toolName)): TeamManifest[] {
		const managerSessionId = childRuntimeConfig ? context.sessionManager?.getSessionId?.() : undefined;
		if (childRuntimeConfig && !managerSessionId) throw new Error(`${toolName} requires a persistent managing teammate Pi session`);
		return listTeamManifests(projectDirectory).manifests.filter(
			(candidate) => !managerSessionId || candidate.originMainSessionId === managerSessionId,
		);
	}

	function resolveAttachments(specs: readonly Teammate[], context: ExtensionContext, projectDirectory: string) {
		return specs.map((spec) => {
			if (spec.session === undefined) return undefined;
			if (spec.forkContext) throw new Error(`session ${spec.session} conflicts with forkContext: true; attach the conversation or fork main, not both.`);
			if (!context.sessionManager?.getSessionId?.() || !projectDirectory) throw new Error(`Attaching session ${spec.session} requires a persistent main and project directory.`);
			const attachment = resolveSessionAttachment(spec.session, projectDirectory);
			if ([context.sessionManager.getSessionId(), childRuntimeConfig?.parentSessionId].includes(attachment.id)) throw new Error(`Session ${attachment.id} at ${attachment.file ?? projectDirectory} is your current main or ancestor session; it cannot be its own teammate.`);
			return attachment;
		});
	}

	/** Stored dormant teammates of resumable current-project teams whose name or session ID is `identifier`. */
	function dormantTeammateMatches(context: ExtensionContext, identifier: string): DormantTeammateMatch[] {
		const name = identifier.trim();
		return resumableTeamManifests(context, "team_send_message")
			.filter((manifest) => manifest.state === "dormant")
			.flatMap((manifest) => manifest.members
				.filter((member) => member.name === name || member.teammateId === name)
				.map((member) => ({ teamId: manifest.id, teammateId: member.teammateId })));
	}

	function initialTeammateStart(spec: Teammate, attachment: ReturnType<typeof resolveSessionAttachment> | undefined, context: ExtensionContext, projectDirectory: string | undefined, signal: AbortSignal | undefined, create: ShallowForkWriter | undefined): ChildStartOptions {
		const fork = spec.forkContext;
		return {
			signal,
			sessionFile: attachment?.file,
			restoreSettings: Boolean(attachment),
			settings: attachment ? { teammate: compactName(spec.name), model: spec.model, thinking: spec.thinking } : undefined,
			createShallowFork: create && (fork === true || (typeof fork === "object" && !fork.deep))
				? () => create(context, projectDirectory !== canonicalProjectDirectory(context.cwd) ? projectDirectory : undefined)
				: undefined,
		};
	}

	pi.registerMessageRenderer(teamMessageType, clickToggledTeamMessages((message, options, theme) => renderTeamMessage(message, options, theme, getMarkdownTheme(), sessionTeammateRoster), teamMessageKey));
	if (!childRuntimeConfig) offerTeamRows(pi, sessionTeammateRoster);

	pi.registerCommand("team", {
		description: "Open a read-only team overview",
		handler: async (_args, context) => {
			// The editor pulse already requests a TUI redraw, including the overlay.
			await openTeamOverview(context, () => ownedTeamSnapshots(owner, editorRows?.workingPulse));
		},
	});

	pi.on("session_shutdown", async () => {
		editorRows?.stop();
		editorRows = undefined;
		const ownedTeams = [...teams.values()].filter((team) => team.owner === owner);
		for (const team of ownedTeams) await shutdownTeam(team, team.interrupted);
		closeCallbackServerIfUnused();
	});

	/** Restarts a team's interrupted teammates idle, in their own conversations and saved transports, without delivering anything. Without Herdr, a team with a pane teammate stays as saved. */
	async function reattachTeam(initial: TeamManifest, initialNames: string[], inPanes: string[], parentSession: NonNullable<TeamState["parentSession"]>): Promise<Reattachment | undefined> {
		const reattachment: Reattachment = { teamName: initial.name, teamId: initial.id, reattached: [], working: [], inPanes };
		const needsHerdr = (members: TeamManifestMember[], names: string[]): boolean => members.some(({ name, showOnHerdrPane }) => showOnHerdrPane && names.includes(name));
		const herdrRefusal = (error: unknown): Reattachment => ({ ...reattachment, error: (error as Error).message, remedy: "Start main inside Herdr to reattach it, or run team_resume to bring it back in the background." });
		let team: TeamState | undefined;
		let lease: ReturnType<typeof claimTeamLease> | undefined;
		let herdrParentPaneId: string | undefined;
		try {
			herdrParentPaneId = needsHerdr(initial.members, initialNames) ? await validateHerdrAvailability() : undefined;
		} catch (error) {
			return herdrRefusal(error);
		}
		try {
			await ensureCallbackServer();
			lease = claimTeamLease(initial.id, parentSession.id);
			const crashed = lease.abandoned?.mainSessionId === parentSession.id;
			const current = crashed ? lease.abandoned!.manifest : readTeamManifest(initial.id);
			if (!crashed && current.state !== "dormant") return undefined;
			const { interrupted, inPanes: currentPanes } = reattachmentPlan(current, parentSession.id, crashed);
			reattachment.inPanes = currentPanes;
			if (!interrupted?.teammates.length) return currentPanes.length ? reattachment : undefined;
			const pending = pendingImportError(current);
			if (pending) return { ...reattachment, error: pending };
			try {
				if (!herdrParentPaneId && needsHerdr(current.members, interrupted.teammates)) herdrParentPaneId = await validateHerdrAvailability();
			} catch (error) {
				return herdrRefusal(error);
			}
			for (const member of current.members.filter(({ name }) => interrupted.teammates.includes(name))) {
				checkedPiCliArgs(member, member.piCliArgs ?? []);
				validateExtensionPaths(member.extensionPaths ?? []);
			}
			team = restoreTeamState(owner, pi, workingChanged, parentPiCommand, current, lease);
			team.parentSession = parentSession;
			teams.set(team.id!, team);
			const participantNames = [...team.members.keys()];
			sessionTeammateRoster.push(...participantNames.filter((name) => !sessionTeammateRoster.includes(name)));
			const emptyRestarts: TeammateState[] = [];
			// A managing teammate can get a message, and call team_resume, before its teams are back.
			for (const name of interrupted.teammates) team.members.get(name)!.lifecycleStart = "resume";
			for (const name of interrupted.teammates) {
				const teammate = team.members.get(name)!;
				const sessionFile = sessionFileForResume(teammate);
				prepareTeammateStart(teammate, teammate.transport);
				await startTeammate(team, teammate, participantNames, herdrParentPaneId, { sessionFile, restartEmpty: sessionFile === undefined, reattached: true });
				if (!sessionFile) emptyRestarts.push(teammate);
				team.statuses.set(name, status("idle", interrupted.working.includes(name) ? "Reattached; was working when main stopped" : "Reattached"));
			}
			persistActiveTeamManifest(team);
			// Uninitialized teammates get their first team briefing staged without a turn.
			const uninitialized = interrupted.teammates.map((name) => team!.members.get(name)!).filter((teammate) => teammate.needsBriefing || emptyRestarts.includes(teammate));
			await kickoffTeammates(team, uninitialized, true, { emptyRestarts });
			return { ...reattachment, reattached: interrupted.teammates, working: interrupted.working };
		} catch (error) {
			if (team) await shutdownTeam(team);
			return { ...reattachment, error: error instanceof Error ? error.message : String(error) };
		} finally {
			for (const teammate of team?.members.values() ?? []) teammate.lifecycleStart = undefined;
			if (lease && !team) releaseTeamLease(lease);
			closeCallbackServerIfUnused();
		}
	}

	// A main session that starts again reattaches the teammates its quit, reload or crash cut off. A crash leaves the team active under a dead lease.
	// A managing teammate does the same when main's restart brought it back. Any other start of it leaves its teams stopped, for good.
	async function reattachOnStartup(event: SessionStartEvent, context: ExtensionContext): Promise<void> {
		const mainSessionId = context.sessionManager?.getSessionId?.();
		const projectDirectory = context.sessionManager?.getCwd?.() ?? context.cwd;
		if ((event.reason !== "startup" && event.reason !== "reload") || !mainSessionId || !projectDirectory) return;
		const reattaches = !childRuntimeConfig || (childRuntimeConfig.reattached && event.reason === "startup");
		const reattachments: Reattachment[] = [];
		// Main can run teams of other projects.
		for (const manifest of listTeamManifests().manifests) {
			const lease = manifest.state === "active" ? readTeamLeaseState(manifest.id) : undefined;
			const crashed = lease?.state === "stale" && lease.mainSessionId === mainSessionId;
			const saved = manifest.interrupted?.mainSessionId === mainSessionId && Boolean(manifest.interrupted.byTeammate) === Boolean(childRuntimeConfig);
			if (!crashed && !saved) continue;
			if (!reattaches) {
				// Claiming a crashed team's dead lease marks it dormant.
				const claimed = claimTeamLease(manifest.id, mainSessionId);
				writeTeamManifest({ ...readTeamManifest(manifest.id), interrupted: undefined });
				releaseTeamLease(claimed);
				continue;
			}
			const pending = pendingImportError(manifest);
			if (pending) {
				reattachments.push({ teamName: manifest.name, teamId: manifest.id, reattached: [], working: [], inPanes: [], error: pending });
				continue;
			}
			const { interrupted, inPanes } = reattachmentPlan(manifest, mainSessionId, crashed);
			if (interrupted?.teammates.length) {
				const result = await reattachTeam(manifest, interrupted.teammates, inPanes, mainSession(context)!);
				// A managing teammate may have resumed this team itself while an earlier one was coming back.
				if (result && !(result.error && teams.has(manifest.id))) reattachments.push(result);
				continue;
			}
			if (inPanes.length > 0) reattachments.push({ teamName: manifest.name, teamId: manifest.id, reattached: [], working: [], inPanes });
		}
		// A managing teammate may already be working on a message from main, so its notice joins that run.
		if (reattachments.length > 0) pi.sendMessage({ customType: reattachedMessageType, content: composeReattachmentMessage(reattachments), display: true }, childRuntimeConfig ? { triggerTurn: false } : { deliverAs: "nextTurn" });
	}

	const registerSpawn = (context: ExtensionContext, create: ShallowForkWriter | undefined): void => {
		const modelGuidance = formatScopedModelGuidance(context.scopedModels.map(({ model }) => model));
		registerSharedTool(
		pi,
			defineTool({
				name: "team_spawn",
				label: "Team Spawn",
				description: "Spawn a versatile team of agents. It can also be used as a regular background agent spawn in a one-person team. You are automatically part of the team as main. Do not include yourself in teammates. Use `team_resume` to continue an existing team, or `team_add_teammates` to grow one.",
				...teamRowRenderers("team_spawn", sessionTeammateRoster),
				parameters: Type.Object({
					teamName: Type.String({ description: "Name for the new team" }),
					commonPrompt: Type.String({ description: "Shared instructions for all teammates, delivered in the custom startup briefing" }),
					teammates: Type.Array(teammateSchema(modelGuidance, Boolean(create)), { description: "Teammates to spawn" }),
					showOnHerdrPanes: Type.Optional(Type.Boolean({ description: "Open visible Herdr panes for the team. Overrides individual teammate Herdr settings when explicitly supplied. Defaults to false.", default: false })),
					startIdle: Type.Optional(Type.Boolean({ default: false, description: "Stage each teammate's briefing without starting work. Otherwise, start work once everyone is ready. Set true when only a few teammates should start first, then message those teammates." })),
				}, { additionalProperties: false }),
				async execute(_toolCallId, params, signal, _onUpdate, context) {
					signal?.throwIfAborted();
					const teamName = compactName(params.teamName);
					const showOnHerdrPanes = Boolean(params.showOnHerdrPanes);
					const availableModels = context.modelRegistry.getAvailable();
					const teammateSpecs = params.teammates.map((teammate) => prepareTeammateDefinition({ ...teammate, showOnHerdrPane: params.showOnHerdrPanes ?? teammate.showOnHerdrPane ?? false }, availableModels));
					const herdrParentPaneId = showOnHerdrPanes || teammateSpecs.some((teammate) => teammate.showOnHerdrPane) ? await validateHerdrAvailability() : undefined;
					const rawProjectDirectory = context.sessionManager?.getCwd?.() ?? context.cwd;
					const projectDirectory = rawProjectDirectory ? canonicalProjectDirectory(rawProjectDirectory) : undefined;
					const attachments = resolveAttachments(teammateSpecs, context, projectDirectory!);
					const teammateNames = teammateSpecs.map((teammate) => compactName(teammate.name));
					const duplicateNames = teammateNames.filter((name, index) => teammateNames.indexOf(name) !== index);
					if (duplicateNames.length > 0) throw new Error(`Duplicate teammate name(s): ${[...new Set(duplicateNames)].join(", ")}`);
					if ([teamName, ...teammateNames].includes("main")) throw new Error('"main" is reserved');

					validateTeammateModels(teammateSpecs.filter((spec) => spec.model !== undefined) as Array<Teammate & { model: string }>, availableModels);
					const forksContext = teammateSpecs.some((teammate) => Boolean(teammate.forkContext));
					const mainSessionFile = forksContext ? context.sessionManager.getSessionFile() : undefined;
					if (forksContext && !mainSessionFile) throw new Error("forkContext requires a saved main session. Use a saved main session or retry with forkContext: false.");
					const originMainSessionId = context.sessionManager?.getSessionId?.();
					const teamId = originMainSessionId && projectDirectory ? `${originMainSessionId}-${teamName}` : undefined;
					const runtimeTeamId = teamId ?? teamName;
					if (teams.has(runtimeTeamId)) throw new Error(`Team already exists: ${runtimeTeamId}`);
					const lease = teamId ? claimTeamLease(teamId, originMainSessionId) : undefined;
					try {
						if (teamId && teamManifestExists(teamId)) {
							// TODO: Consider resuming here if all supplied spawn settings can be preserved.
							throw new Error(`Team already exists: ${teamId}. Use team_resume.`);
						}
					} catch (error) {
						if (lease) releaseTeamLease(lease);
						throw error;
					}
					sessionTeammateRoster.push(...teammateNames.filter((teammateName) => !sessionTeammateRoster.includes(teammateName)));
					try {
						await ensureCallbackServer();
					} catch (error) {
						if (lease) releaseTeamLease(lease);
						throw error;
					}

					const team: TeamState = {
						owner,
						ownerPi: pi,
						workingChanged,
						parentPiCommand,
						id: teamId,
						name: teamName,
						projectDirectory,
						showOnHerdrPanes,
						teamPrompt: params.commonPrompt,
						mainSessionFile,
						parentSession: mainSession(context),
						members: new Map(),
						statuses: new Map([["main", status("available", "Main agent")]]),
						created: new Date().toISOString(),
						lease,
						log: [],
						nextLogSequence: 1,
					};

					teams.set(runtimeTeamId, team);
					let moves: TeamLease[] = [];
					try {
						for (const [index, spec] of teammateSpecs.entries()) {
							const teammate = createTeammateState(spec, attachments[index], projectDirectory);
							team.members.set(teammate.name, teammate);
							team.statuses.set(teammate.name, status("idle", "Spawned"));
						}
						if (attachments.some(Boolean)) {
							const manifest = createTeamManifest(team);
							moves = reserveSessionImports(manifest, attachments.filter((attachment) => attachment !== undefined), Boolean(childRuntimeConfig));
							team.manifest = manifest;
						}
						for (const [index, teammateSpec] of teammateSpecs.entries()) {
							const teammate = team.members.get(compactName(teammateSpec.name))!;
							await startTeammate(team, teammate, teammateNames, herdrParentPaneId, initialTeammateStart(teammateSpec, attachments[index], context, projectDirectory, signal, create));
						}
						signal?.throwIfAborted();

						if (teamId && originMainSessionId && projectDirectory) {
							const manifest = createTeamManifest(team);
							writeTeamManifest(manifest);
							team.manifest = manifest;
						}
					} catch (error) {
						await shutdownTeam(team, undefined, true);
						closeCallbackServerIfUnused();
						throw error;
					} finally {
						finishMoves(moves, [...team.members.values()].map(({ sessionId }) => sessionId));
					}
					await kickoffTeammates(team, [...team.members.values()], Boolean(params.startIdle));
					const records = [...team.members.values()].map((teammate) => ({ ...teammateRecord(teammate), ...(teammate.session ? { contextRestored: teammate.contextRestored } : {}) }));
					return toolResult({ ...lifecycleResult(team), teammates: records.map(withoutBrief) }, { teammates: records });
				},
			}),
		);
	};

	registerSharedTool(
		pi,
		defineTool({
			name: "team_list",
			label: "Team List",
			description: childRuntimeConfig
				? "List the active teams in the selected project that this managing teammate's Pi session created, newest first, as short rows. Pass projectDirectory to select another project, includeDormantTeams to include dormant teams, or team for one team's full records."
				: "List active teams in the selected project, newest first, as short rows. Pass projectDirectory to select another project, includeDormantTeams to include dormant teams, or team for one team's full records.",
			renderShell: "self",
			renderCall: (_args, theme, context) => renderTeamToolCall("team_list", {}, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_list", result, options, theme, context, undefined, sessionTeammateRoster),
			parameters: Type.Object({
				team: Type.Optional(Type.String({ minLength: 1, description: "Team name or persistent ID in the selected project. Returns that team's full records, active or dormant, without paging." })),
				projectDirectory: projectDirectorySchema,
				includeDormantTeams: Type.Optional(Type.Boolean({ default: false, description: "Also list dormant teams. Defaults to false: active teams only." })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Max teams to return, default 20, maximum 100" })),
				cursor: Type.Optional(Type.String({ description: "nextCursor from the previous team_list result. Keep the same projectDirectory and includeDormantTeams when paging." })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, _signal, _onUpdate, context) {
				const projectDirectory = selectedProject(context, "team_list", params.projectDirectory);
				const managerSessionId = childRuntimeConfig ? context.sessionManager?.getSessionId?.() : undefined;
				if (childRuntimeConfig && !managerSessionId) throw new Error("team_list requires a persistent managing teammate Pi session");
				const listing = listTeamManifests(projectDirectory);
				const manifests = listing.manifests.filter(
					(manifest) => !managerSessionId || manifest.originMainSessionId === managerSessionId,
				);
				const unreadable = listing.unreadable.length > 0 ? { unreadableManifests: listing.unreadable } : {};
				const viewRow = (manifest: TeamManifest): JsonRecord => teamListViewRow(manifest, context.sessionManager?.getSessionId?.());
				if (params.team) {
					if (params.cursor) throw new Error("Pass either team or cursor to team_list, not both.");
					const manifest = resolveTeamIdentifier(manifests, params.team);
					if (!manifest) throw new Error(`Unknown team ${JSON.stringify(params.team)} in project ${JSON.stringify(projectDirectory)}. Call team_list with the same projectDirectory and includeDormantTeams: true to see every team in that project.`);
					return toolResult({ ...unreadable, teams: [fullTeamListRow(manifest)] }, { teams: [viewRow(manifest)] });
				}
				const includeDormantTeams = Boolean(params.includeDormantTeams);
				const after = params.cursor === undefined ? undefined : decodeTeamListCursor(params.cursor);
				if (after && after.projectDirectory !== projectDirectory) throw new Error("Keep the same projectDirectory when paging team_list with cursor.");
				if (after && after.includeDormantTeams !== includeDormantTeams) throw new Error("Keep the same includeDormantTeams when paging team_list with cursor.");
				const listed = manifests
					.filter((manifest) => includeDormantTeams || manifest.state === "active")
					.sort(newestCreatedFirst)
					.filter((manifest) => !after || newestCreatedFirst(manifest, after) > 0);
				const page = listed.slice(0, params.limit ?? defaultTeamListLimit);
				const last = page.at(-1);
				const hiddenDormantTeams = includeDormantTeams ? 0 : manifests.filter((manifest) => manifest.state === "dormant").length;
				return toolResult({
					...unreadable,
					teams: page.map(compactTeamListRow),
					...(listed.length > page.length && last ? { nextCursor: encodeTeamListCursor({ createdAt: last.createdAt, id: last.id, projectDirectory, includeDormantTeams }) } : {}),
					...(hiddenDormantTeams > 0 ? { dormantTeamsHidden: hiddenDormantTeams, instruction: "Pass includeDormantTeams: true to list dormant teams too." } : {}),
				}, { teams: page.map(viewRow) });
			},
		}),
	);

	registerSharedTool(
		pi,
		defineTool({
			name: "team_resume",
			label: "Team Resume",
			description: childRuntimeConfig
				? "Resume all or selected stopped teammates from a team in the selected project that your Pi session created, optionally changing their model, thinking level, extensions or Pi CLI options. Pass projectDirectory to select another project. Already-running teammates remain as they are."
				: "Resume all or selected stopped teammates from a team in the selected project, optionally changing their model, thinking level, extensions or Pi CLI options. Pass projectDirectory to select another project. Already-running teammates remain as they are.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_resume", args, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_resume", result, options, theme, context, undefined, sessionTeammateRoster),
			parameters: Type.Object({
				team: Type.String({ description: "Team name or persistent ID in the selected project" }),
				projectDirectory: projectDirectorySchema,
				teammates: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Teammate names or Pi session IDs within this team. Omit to resume all stopped teammates." })),
				showOnHerdrPanes: Type.Optional(Type.Boolean({ default: false, description: "Open visible Herdr panes for selected teammates. Defaults to false." })),
				startIdle: Type.Optional(Type.Boolean({ default: false, description: "Start resumed teammates idle." })),
				resumptionPrompt: Type.Optional(Type.String({ description: "A message sent after the resumed teammate's dated grounding. Unless you set `startIdle`, the teammate starts work on it. Refused if a selected teammate is already running." })),
				teammateUpdates: Type.Optional(Type.Array(teammateUpdateSchema(), { minItems: 1, description: "Settings to change for resumed teammates before they restart, as in team_update_teammates. Omitted settings keep their saved values." })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, signal, _onUpdate, context) {
				signal?.throwIfAborted();
				const projectDirectory = selectedProject(context, "team_resume", params.projectDirectory);
				const manifest = resolveTeamIdentifier(resumableTeamManifests(context, "team_resume", projectDirectory), params.team);
				if (!manifest) throw new Error(`Unknown team ${JSON.stringify(params.team)} in project ${JSON.stringify(projectDirectory)}. Call team_list with the same projectDirectory and includeDormantTeams: true, then pass a listed teamId or unique teamName in the team parameter.`);
				const selectMembers = (current: TeamManifest): string[] => {
					const pending = pendingImportError(current);
					if (pending) throw new Error(pending);
					return resolveTeammates(current.members, params.teammates ?? current.members.map((member) => member.teammateId)).map(({ name }) => name);
				};
				selectMembers(manifest);
				const showOnHerdrPanes = Boolean(params.showOnHerdrPanes);
				const herdrParentPaneId = showOnHerdrPanes ? await validateHerdrAvailability() : undefined;
				const existingTeam = teams.get(manifest.id);
				if (existingTeam && existingTeam.owner !== owner) throw new Error(`Team ${manifest.id} is already owned by another main session`);
				while (existingTeam?.removal) await existingTeam.removal;
				signal?.throwIfAborted();
				const mainSessionId = context.sessionManager?.getSessionId?.();
				if (!existingTeam && !mainSessionId) throw new Error("team_resume requires a persistent main session");
				const lease = existingTeam ? undefined : claimTeamLease(manifest.id, mainSessionId!);
				let team: TeamState;
				let requestedNames: string[];
				let updates: Map<string, PreparedTeammateUpdate>;
				try {
					// Re-read under the lease in case a dormant removal committed after the first selection.
					const current = existingTeam?.manifest ?? readTeamManifest(manifest.id);
					requestedNames = selectMembers(current);
					const runningPromptTarget = params.teammates && params.resumptionPrompt !== undefined ? requestedNames.find((name) => existingTeam?.members.get(name)?.alive) : undefined;
					if (runningPromptTarget) throw new Error(`Teammate "${runningPromptTarget}" is running, so it would not receive resumptionPrompt. Nothing was resumed. Send it the instructions with team_send_message, and leave it out of teammates.`);
					if (existingTeam) requestedNames.forEach((name) => requireNoLifecycleStart(existingTeam.members.get(name)!));
					updates = params.teammateUpdates ? resolveTeammateUpdates(current.members, params.teammateUpdates as TeammateUpdate[], context.modelRegistry.getAvailable()) : new Map();
					for (const name of updates.keys()) {
						if (existingTeam?.members.get(name)?.alive) throw new Error(`Teammate "${name}" is running. Use team_update_teammates to change a live teammate.`);
						if (!requestedNames.includes(name)) throw new Error(`Teammate "${name}" is not selected for this resume. Add it to teammates, or omit teammates to resume every stopped teammate.`);
					}
					for (const member of current.members.filter((member) => requestedNames.includes(member.name) && !existingTeam?.members.get(member.name)?.alive)) {
						const settings = updates.get(member.name)?.settings;
						if (!settings) checkedPiCliArgs(member, member.piCliArgs ?? []);
						// A failed resume in a running team leaves its new paths on the teammate, ahead of the manifest.
						const saved = existingTeam?.members.get(member.name) ?? member;
						validateExtensionPaths(settings?.extensionPaths ?? saved.extensionPaths ?? []);
					}
					if (lease) await ensureCallbackServer();
					team = existingTeam ?? restoreTeamState(owner, pi, workingChanged, parentPiCommand, current, lease!);
					if (lease) {
						team.parentSession = mainSession(context);
						teams.set(team.id!, team);
					}
				} catch (error) {
					if (lease) releaseTeamLease(lease);
					closeCallbackServerIfUnused();
					throw error;
				}

				const teammates = requestedNames.map((name) => team.members.get(name)!).filter((teammate) => !teammate.alive);
				const alreadyLiveTeammates = [...team.members.values()].filter((teammate) => teammate.alive);
				let starts: Array<{ teammate: TeammateState; sessionFile: string | undefined }>;
				try {
					starts = teammates.map((teammate) => ({ teammate, sessionFile: sessionFileForResume(teammate) }));
				} catch (error) {
					if (!existingTeam) {
						await shutdownTeam(team);
						closeCallbackServerIfUnused();
					}
					throw error;
				}
				const participantNames = [...team.members.keys()];
				sessionTeammateRoster.push(...participantNames.filter((name) => !sessionTeammateRoster.includes(name)));

				// Reserve the whole batch before registration of any one member yields.
				for (const { teammate } of starts) teammate.lifecycleStart = "resume";
				try {
					for (const { teammate, sessionFile } of starts) {
						prepareTeammateStart(teammate, showOnHerdrPanes ? "herdr" : "rpc");
						await startTeammate(team, teammate, participantNames, herdrParentPaneId, {
							sessionFile,
							restartEmpty: sessionFile === undefined,
							signal,
							settings: updates.get(teammate.name)?.settings,
						});
						team.statuses.set(teammate.name, status("idle", "Resumed"));
					}
					signal?.throwIfAborted();
					persistActiveTeamManifest(team);
				} catch (error) {
					if (!existingTeam) {
						await shutdownTeam(team);
						closeCallbackServerIfUnused();
						throw error;
					}
					for (const { teammate } of starts) {
						if (teammate.transport === "herdr") {
							changeWorking(team, teammate, () => { teammate.alive = false; });
							await closeHerdrPane(teammate);
						} else {
							await stopRpcTeammate(teammate);
						}
						team.statuses.set(teammate.name, status("stopped", "Resume failed"));
					}
					throw error;
				} finally {
					for (const { teammate } of starts) teammate.lifecycleStart = undefined;
				}

				await kickoffTeammates(team, starts.map(({ teammate }) => teammate), Boolean(params.startIdle), { instructions: params.resumptionPrompt, emptyRestarts: starts.filter(({ sessionFile }) => sessionFile === undefined).map(({ teammate }) => teammate), settings: updates });
				const records = [...team.members.values()].map((teammate) => {
					const resumed = starts.find((start) => start.teammate === teammate);
					return { ...teammateRecord(teammate), ...(resumed ? { contextRestored: resumed.sessionFile !== undefined } : {}) };
				});
				return toolResult({
					...lifecycleResult(team),
					teammates: records.map((record) => "contextRestored" in record ? record : shortTeammateRow(record)),
					alreadyActiveTeammates: alreadyLiveTeammates.filter((teammate) => teammateSummary(teammate).active).map(teammateReference),
					status: formatStatus(team),
				}, { teammates: records });
			},
		}),
	);

	const registerAdd = (create: ShallowForkWriter | undefined): void => registerSharedTool(
		pi,
		defineTool({
			name: "team_add_teammates",
			label: "Team Add",
			description: "Add teammates to an active team you own. Existing teammates continue their work.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_add_teammates", args, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_add_teammates", result, options, theme, context, getMarkdownTheme(), sessionTeammateRoster),
			parameters: Type.Object({
				team: Type.Optional(Type.String({ description: "Team name or persistent ID. Can omit when exactly one owned active team exists." })),
				teammates: Type.Array(teammateSchema("", Boolean(create)), { minItems: 1, description: "Teammate definitions to add, optionally using or moving a stopped session." }),
				startIdle: Type.Optional(Type.Boolean({ default: false, description: "Start added teammates idle." })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, signal, _onUpdate, context) {
				signal?.throwIfAborted();
				const ownsSelectedTeam = !params.team || resolveTeamIdentifier([...teams.values()].filter((team) => team.owner === owner), params.team);
				const stoppedTeam = ownsSelectedTeam ? undefined : resolveTeamIdentifier(resumableTeamManifests(context, "team_add_teammates").filter((manifest) => manifest.state === "dormant"), params.team!);
				if (stoppedTeam) throw new Error(`Team "${stoppedTeam.name}" (team ID: ${stoppedTeam.id}) is stopped. Resume it with team_resume before adding teammates.`);
				const team = resolveTeam(owner, params.team);
				if (!team || !team.manifest || !team.lease || team.manifest.state !== "active") {
					throw new Error(`team_add_teammates requires a running team owned by this main session: ${params.team}`);
				}

				const availableModels = context.modelRegistry.getAvailable();
				const teammateSpecs = params.teammates.map((teammate) => prepareTeammateDefinition(teammate, availableModels));
				const herdrParentPaneId = teammateSpecs.some((teammate) => teammate.showOnHerdrPane) ? await validateHerdrAvailability() : undefined;
				const teammateNames = teammateSpecs.map((teammate) => compactName(teammate.name));
				const duplicateNames = teammateNames.filter(
					(name, index) => teammateNames.indexOf(name) !== index || team.members.has(name),
				);
				if (duplicateNames.length > 0) {
					throw new Error(`Duplicate teammate name(s): ${[...new Set(duplicateNames)].join(", ")}`);
				}
				if (teammateNames.includes("main")) throw new Error('"main" is reserved');
				validateTeammateModels(teammateSpecs.filter((spec) => spec.model !== undefined) as Array<Teammate & { model: string }>, availableModels);

				const forksContext = teammateSpecs.some((teammate) => Boolean(teammate.forkContext));
				const mainSessionFile = forksContext ? context.sessionManager.getSessionFile() : undefined;
				if (forksContext && !mainSessionFile) throw new Error("forkContext requires a saved main session. Use a saved main session or retry with forkContext: false.");
				if (mainSessionFile) team.mainSessionFile = mainSessionFile;

				const attachments = resolveAttachments(teammateSpecs, context, team.projectDirectory!);
				const addedTeammates = teammateSpecs.map((spec, index) => createTeammateState(spec, attachments[index], team.projectDirectory));
				let moves: TeamLease[] = [];
				if (attachments.some(Boolean)) {
					const manifest = { ...team.manifest, members: [...registeredManifestMembers(team), ...addedTeammates.filter((teammate) => teammate.session).map(manifestMemberFromTeammate)] };
					moves = reserveSessionImports(manifest, attachments.filter((attachment) => attachment !== undefined), Boolean(childRuntimeConfig));
					team.manifest = manifest;
				}
				for (const teammate of addedTeammates) {
					teammate.firstLogSequence = team.nextLogSequence;
					team.members.set(teammate.name, teammate);
					team.statuses.set(teammate.name, status("idle", "Spawned"));
				}
				const participantNames = [...team.members.keys()];
				sessionTeammateRoster.push(...teammateNames.filter((name) => !sessionTeammateRoster.includes(name)));

				try {
					for (const [index, teammate] of addedTeammates.entries()) await startTeammate(team, teammate, participantNames, herdrParentPaneId, initialTeammateStart(teammateSpecs[index], attachments[index], context, team.projectDirectory, signal, create));
					signal?.throwIfAborted();
					persistActiveTeamManifest(team);
				} catch (error) {
					for (const teammate of addedTeammates) {
						if (teammate.transport === "herdr") await closeHerdrPane(teammate).catch((closeError: Error) => appendTeamLog(team, { team: team.name, teammate: teammate.name, direction: "runtime", kind: "error", summary: preview(closeError.message) }));
						else await stopRpcTeammate(teammate);
					}
					for (const teammate of addedTeammates) {
						if (teammate.session && teammate.processRecord?.registered) {
							teammate.importPending = undefined;
							changeWorking(team, teammate, () => { teammate.alive = false; });
							continue;
						}
						team.members.delete(teammate.name);
						team.statuses.delete(teammate.name);
					}
					persistActiveTeamManifest(team);
					throw error;
				} finally {
					finishMoves(moves, [...team.members.values()].map(({ sessionId }) => sessionId));
				}

				await kickoffTeammates(team, addedTeammates, Boolean(params.startIdle));
				return toolResult({
					...lifecycleResult(team),
					teammates: [...team.members.values()].map((teammate) => ({ ...teammateSummary(teammate), ...(addedTeammates.includes(teammate) && teammate.session ? { sessionFile: teammate.sessionFile, contextRestored: teammate.contextRestored } : {}) })),
					status: formatStatus(team),
				}, { addedTeammates: addedTeammates.map(teammateRecord) });
			},
		}),
	);

	pi.on("session_start", (_event, context) => {
		const shallowFork: { create?: ShallowForkWriter } = {};
		pi.events.emit("shallow-fork", shallowFork);
		registerSpawn(context, shallowFork.create);
		registerAdd(shallowFork.create);
	});
	// A manager can receive work before its own teammates finish reattaching.
	pi.on("session_start", reattachOnStartup);

	registerSharedTool(
		pi,
		defineTool({
			name: "team_update_teammates",
			label: "Team Update",
			description: "Change the model, thinking level, extensions or Pi CLI options of live teammates in a team you own. Each keeps its conversation and identity. An idle teammate restarts on its own session at once; a busy one keeps working and is updated when its run settles. A managing teammate is never held: while it works or any of its own teammates work, the call fails and says what to ask it. Use team_resume to change stopped teammates.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_update_teammates", args, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_update_teammates", result, options, theme, context, undefined, sessionTeammateRoster),
			parameters: Type.Object({
				team: Type.Optional(Type.String({ description: "Team name or persistent ID. Can omit when exactly one owned active team exists." })),
				teammates: Type.Array(teammateUpdateSchema(), { minItems: 1, description: "Settings to change, one item per teammate. Omitted settings keep their current values." }),
				interrupt: Type.Optional(Type.Boolean({ default: false, description: "Interrupt busy teammates and update them at once. Otherwise a busy teammate is updated when its run settles." })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, _signal, _onUpdate, context) {
				const ownsSelectedTeam = !params.team || resolveTeamIdentifier([...teams.values()].filter((team) => team.owner === owner), params.team);
				const stoppedTeam = ownsSelectedTeam ? undefined : resolveTeamIdentifier(resumableTeamManifests(context, "team_update_teammates").filter((manifest) => manifest.state === "dormant"), params.team!);
				if (stoppedTeam) throw new Error(`Team "${stoppedTeam.name}" (team ID: ${stoppedTeam.id}) is stopped. Use team_resume with teammateUpdates to change its teammates as they resume.`);
				const team = resolveTeam(owner, params.team);
				while (team.removal) await team.removal;
				const members = [...team.members.values()].filter((teammate) => teammate.sessionId).map((teammate) => ({
					...teammateReference(teammate), canManageOwnTeams: teammate.canManageOwnTeams,
					piCliArgs: teammate.piCliArgs, heldUpdate: teammate.processRecord?.heldUpdate?.requested,
				}));
				const updates = resolveTeammateUpdates(members, params.teammates as TeammateUpdate[], context.modelRegistry.getAvailable());
				const targets = [...updates.keys()].map((name) => team.members.get(name)!);
				for (const teammate of targets) {
					requireNoLifecycleStart(teammate);
					if (!teammate.alive) throw new Error(`Teammate "${teammate.name}" is stopped. Use team_resume with teammateUpdates to change its settings as it resumes.`);
					const workingTeammates = activeManagedTeammates(team, teammate);
					if (workingTeammates.length > 0) throw new Error(`Teammate "${teammate.name}" has active teammates: ${workingTeammates.join(", ")}. Ask it to soft-pause them, because you want to reload its process without cutting them off. Once it reports them all idle, call team_update_teammates again.`);
					if (teammate.canManageOwnTeams && teammateSummary(teammate).active && !params.interrupt) throw new Error(`Teammate "${teammate.name}" manages teams and is working, so its update is not held. Ask it to pause, then call team_update_teammates again, or pass interrupt: true to stop its run.`);
				}

				const held = new Set<TeammateState>();
				// Reserve every target against removal, including later members and interrupt delivery waits.
				for (const teammate of targets) teammate.pendingSettingsUpdates += 1;
				try {
					for (const teammate of targets) {
						requireCurrentTeammate(team, teammate);
						requireNoLifecycleStart(teammate);
						const record = teammate.processRecord!;
						const update = updates.get(teammate.name)!;
						if (teammateSummary(teammate).active && !params.interrupt) {
							record.heldUpdate = update;
							held.add(teammate);
							continue;
						}
						if (teammateSummary(teammate).active) await queueDelivery(team, "main", teammate, interruptForUpdateNotice(update.requested), true, false);
						record.heldUpdate = undefined;
						await restartWithSettings(team, teammate, update);
					}
				} finally {
					for (const teammate of targets) teammate.pendingSettingsUpdates -= 1;
				}
				return toolResult({
					...teamIdentity(team),
					teammates: targets.map((teammate) => ({ ...teammateRecord(teammate), held: held.has(teammate) })),
					status: formatStatus(team),
					...(held.size > 0 ? { instruction: "Held teammates keep working. Each restarts with its new settings when its run settles, and you get a message then. Its saved settings change at that point. Shutting down the team first drops a held update." } : {}),
				});
			},
		}),
	);

	registerSharedTool(
		pi,
		defineTool({
			name: "team_reload_teammates",
			label: "Team Reload",
			description: "Reload the Pi process of live teammates in a team you own, with their settings unchanged, for example after their extensions changed on disk. Each comes back in its pane if it has one. The call is rejected while a selected teammate is working, unless you pass `interrupt: true`. It is also rejected while a selected teammate's own teammates are working, even with `interrupt: true`. The error then says what to tell that teammate. A reloaded teammate comes back idle, unless you use `resumptionPrompt`, or message it later otherwise.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_reload_teammates", args, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_reload_teammates", result, options, theme, context, undefined, sessionTeammateRoster),
			parameters: Type.Object({
				team: Type.Optional(Type.String({ description: "Team name or persistent ID. Can omit when exactly one owned active team exists." })),
				teammates: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Teammate names or Pi session IDs within this team." }),
				interrupt: Type.Optional(Type.Boolean({ default: false, description: "Interrupt busy teammates and reload them at once. Otherwise the call is rejected while a selected teammate is busy." })),
				resumptionPrompt: Type.Optional(Type.String({ description: "A message sent after the reloaded teammate's dated grounding. Specify it to start the reloaded teammate's turn after it is reloaded." })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, _signal, _onUpdate, context) {
				const ownsSelectedTeam = !params.team || resolveTeamIdentifier([...teams.values()].filter((team) => team.owner === owner), params.team);
				const stoppedTeam = ownsSelectedTeam ? undefined : resolveTeamIdentifier(resumableTeamManifests(context, "team_reload_teammates").filter((manifest) => manifest.state === "dormant"), params.team!);
				if (stoppedTeam) throw new Error(`Team "${stoppedTeam.name}" (team ID: ${stoppedTeam.id}) is stopped. Use team_resume to restart its teammates.`);
				const team = resolveTeam(owner, params.team);
				while (team.removal) await team.removal;
				const members = [...team.members.values()].filter((teammate) => teammate.sessionId).map((teammate) => ({ ...teammateReference(teammate), teammate }));
				const targets = resolveTeammates(members, params.teammates).map(({ teammate }) => teammate);
				for (const teammate of targets) {
					requireNoLifecycleStart(teammate);
					if (!teammate.alive) throw new Error(`Teammate "${teammate.name}" is stopped. Nothing was reloaded. Use team_resume to restart it.`);
					const workingTeammates = activeManagedTeammates(team, teammate);
					if (workingTeammates.length > 0) throw new Error(`Teammate "${teammate.name}" has active teammates: ${workingTeammates.join(", ")}. Nothing was reloaded. Ask it to soft-pause them, because you want to reload its process without cutting them off. interrupt: true does not override this. Once it reports them all idle, call team_reload_teammates again.`);
					if (!teammateSummary(teammate).active) continue;
					if (!params.interrupt) throw new Error(`Teammate "${teammate.name}" is working or has messages waiting. Nothing was reloaded. Wait until it is idle, or pass interrupt: true to stop its run and reload it now.`);
					const heldUpdate = teammate.processRecord?.heldUpdate;
					if (heldUpdate) throw new Error(`Teammate "${teammate.name}" has a held settings update (${describeSettings(heldUpdate.requested)}). Nothing was reloaded. A reload keeps settings unchanged, so call team_update_teammates with interrupt: true to apply the update now, or wait for its run to settle.`);
				}

				// Every restart starts in this tick, right after the checks: a target's later messages queue behind its own restart and reach its new Pi, so no target is interrupted without `interrupt`.
				const interrupted = new Set(targets.filter((teammate) => teammateSummary(teammate).active));
				// Reserve every target against removal until every restart settles.
				for (const teammate of targets) teammate.pendingSettingsUpdates += 1;
				let settled: PromiseSettledResult<RestartOutcome>[];
				try {
					settled = await Promise.allSettled(targets.map((teammate) => {
						const notice = interrupted.has(teammate) ? queueDelivery(team, "main", teammate, "Main interrupted your run to reload your Pi process. Your conversation continues after the restart.", true, false) : Promise.resolve();
						return Promise.allSettled([reloadTeammate(team, teammate, params.resumptionPrompt), notice]).then(([reload, delivery]) => {
							if (reload.status === "rejected") throw reload.reason;
							if (delivery.status === "rejected") throw delivery.reason;
							return reload.value;
						});
					}));
				} finally {
					for (const teammate of targets) teammate.pendingSettingsUpdates -= 1;
				}
				const failed = settled.find((outcome) => outcome.status === "rejected");
				if (failed) throw failed.reason;
				const outcomes = new Map(targets.map((teammate, index) => [teammate, (settled[index] as PromiseFulfilledResult<RestartOutcome>).value]));
				const interruptedNote = interrupted.size > 0 ? " Interrupted teammates were told their run was stopped; tell each one what to continue." : "";
				const instruction = params.resumptionPrompt !== undefined
					? "Reloaded teammates started work on resumptionPrompt, in their own conversations with their settings unchanged."
					: `Reloaded teammates are idle, in their own conversations with their settings unchanged. Use team_send_message to start work.${interruptedNote}`;
				return toolResult({
					...teamIdentity(team),
					teammates: targets.map((teammate) => ({ ...teammateSummary(teammate), interrupted: interrupted.has(teammate), contextRestored: outcomes.get(teammate)!.contextRestored })),
					status: formatStatus(team),
					instruction,
				}, { facts: teammateViews(team) });
			},
		}),
	);

	registerSharedTool(
		pi,
		defineTool({
			name: "team_remove_teammates",
			label: "Team Remove",
			description: "Remove teammates from a team you own, running or stopped. A removed teammate's conversation stays in its Pi session file, but the team can no longer message or resume it. An idle background teammate is stopped first. The call removes no one while a selected teammate is working or has queued messages, runs in a Herdr pane, is still starting, or manages running teams; the error says what to do first.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_remove_teammates", args, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_remove_teammates", result, options, theme, context, undefined, sessionTeammateRoster),
			parameters: Type.Object({
				team: Type.Optional(Type.String({ description: "Team name or persistent ID. Can omit when exactly one owned active team exists." })),
				teammates: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Teammate names or Pi session IDs within this team." }),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, signal, _onUpdate, context) {
				signal?.throwIfAborted();
				const mainSessionId = context.sessionManager?.getSessionId?.();
				const ownsSelectedTeam = !params.team || resolveTeamIdentifier([...teams.values()].filter((team) => team.owner === owner), params.team);
				const dormantTeams = (): TeamManifest[] => resumableTeamManifests(context, "team_remove_teammates")
					.filter(({ state, originMainSessionId }) => state === "dormant" && (!mainSessionId || originMainSessionId === mainSessionId));
				const stoppedTeam = ownsSelectedTeam ? undefined : resolveTeamIdentifier(dormantTeams(), params.team!);
				if (stoppedTeam) {
					if (!mainSessionId) throw new Error("team_remove_teammates requires a persistent main session to change a stopped team");
					const lease = claimTeamLease(stoppedTeam.id, mainSessionId);
					try {
						const current = readTeamManifest(stoppedTeam.id);
						if (current.state === "dormant" && current.originMainSessionId === mainSessionId) return removeFromDormantTeam(current, params.teammates);
					} finally {
						releaseTeamLease(lease);
					}
				}
				const team = resolveTeam(owner, params.team);
				while (team.removal) await team.removal;
				signal?.throwIfAborted();
				const members = [...team.members.values()].map((teammate) => ({ ...teammateReference(teammate), teammate }));
				const selected = resolveTeammates(members, params.teammates).map(({ teammate }) => teammate);
				const pendingWakes = await removeFromRunningTeam(team, selected);
				const removed = selected.map((teammate) => ({ ...teammateReference(teammate), sessionFile: teammate.sessionFile! }));
				return toolResult({ ...teamIdentity(team), removed, teammates: [...team.members.values()].map(teammateSummary), status: formatStatus(team), ...pendingWakes, instruction: removalInstruction });
			},
		}),
	);

	registerSharedTool(
		pi,
		defineTool({
			name: "team_send_message",
			label: "Team Send",
			description: childRuntimeConfig
				? "Message teammates in your parent team or teams you own, or your parent team's main. `interrupt` does not apply to main."
				: "Message teammates in teams you own.",
			promptSnippet: "Message your teammates.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_send_message", args, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_send_message", result, options, theme, context, getMarkdownTheme(), sessionTeammateRoster),
			parameters: Type.Object({
				targets: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: targetDescription }),
				message: Type.String({ description: "Message to send" }),
				interrupt: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String({ minLength: 1 }))], { description: interruptDescription })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, signal, _onUpdate, context) {
				const parent = childRuntimeConfig ? await parentTeam(childRuntimeConfig, signal) : undefined;
				const candidates = [...ownedTargetTeams(owner), ...(parent ? [parent] : [])];
				const unknownTarget = findUnknownTarget(candidates, params.targets);
				if (unknownTarget !== undefined) throw new Error(unknownTargetMessage(unknownTarget, candidates, dormantTeammateMatches(context, unknownTarget)));
				const selected = resolveTargets(candidates, params.targets);
				const interrupted = interruptedTeammateIds(candidates, selected, params.interrupt);
				const selections = selected.map((selection) => selection.team === parent ? { ...selection, teammates: selection.teammates.filter((teammate) => teammate.name !== childRuntimeConfig!.teammateName) } : selection);
				if (selected.some((selection) => selection.team === parent) && selections.every((selection) => selection.teammates.length === 0 && !selection.main)) throw new Error(onlySenderSelectedError);
				const statuses: JsonRecord[] = [];
				const recipients: Array<{ name: string; contextPercent?: number }> = [];
				let instruction = "Do not wait for replies. Teammates will message you back.";
				for (const selection of selections) {
					if (selection.team === parent) {
						if (selection.teammates.length === 0 && !selection.main) continue;
						const result = await sendToParentTeam(childRuntimeConfig!, selection, params.message, interrupted, signal);
						if (selections.length === 1) instruction = String(result.instruction);
						statuses.push(...result.teams as JsonRecord[]);
						recipients.push(...selection.teammates.map((teammate) => ({ name: teammate.name })));
						continue;
					}
					const team = teams.get(selection.team.teamId)!;
					for (const recipient of selection.teammates) enqueueDelivery(team, "main", team.members.get(recipient.name)!, params.message, interrupted.has(recipient.teammateId));
					statuses.push({ ...teamIdentity(team), status: formatStatus(team) });
					recipients.push(...selection.teammates.map((recipient) => agentContext(team.members.get(recipient.name)!)));
				}
				return toolResult({ published: true, teams: statuses, instruction }, { agentContext: recipients });
			},
		}),
	);

	registerSharedTool(
		pi,
		defineTool({
			name: "team_status",
			label: "Team Status",
			description: childRuntimeConfig
				? "Omit `team` to set or read parent-team status. Set `team` to set or read an owned team's status."
				: "Set your own status for a team and/or read team statuses.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_status", args, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_status", result, options, theme, context, undefined, sessionTeammateRoster),
			parameters: Type.Object({
				team: Type.Optional(Type.String({ description: childRuntimeConfig ? "Owned team name or ID. Omit to use the parent team." : "Team name or ID. Omit to read all teams, or to set your status when exactly one owned team exists." })),
				// TODO: make gerund and phrase optionality a XOR.
				gerund: Type.Optional(Type.String({ description: "One-word gerund for your status." })),
				phrase: Type.Optional(Type.String({ description: "Short, action-oriented status phrase." })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, signal) {
				if (childRuntimeConfig && !params.team) {
					return parentTeamStatus(childRuntimeConfig, {
						...(params.gerund === undefined ? {} : { gerund: params.gerund }),
						...(params.phrase === undefined ? {} : { phrase: params.phrase }),
					}, signal);
				}
				if (!params.team && params.gerund === undefined && params.phrase === undefined) {
					const ownedTeams = [...teams.values()].filter((team) => team.owner === owner);
					const statuses = ownedTeams.map((team) => ({ ...teamIdentity(team), status: formatStatus(team) }));
					return toolResult({ teams: statuses }, { teams: statuses.map((entry, index) => ({ ...entry, teammates: teammateViews(ownedTeams[index]!) })) });
				}
				const team = resolveTeam(owner, params.team);
				updateStatus(team, "main", params.gerund, params.phrase);
				logStatusDeclaration(team, "main", params.gerund, params.phrase);
				return toolResult({ ...teamIdentity(team), status: formatStatus(team) }, { teammates: teammateViews(team), working: workingTeammates(team).length });
			},
		}),
	);

	registerSharedTool(
		pi,
		defineTool({
			name: "get_context_window_usage",
			label: "Context Window Usage",
			renderShell: "self",
			renderCall: (_args, theme, context) => renderContextUsageCall(theme, context),
			renderResult: (result, options, theme, context) => renderContextUsageResult(result, options, theme, context, childRuntimeConfig?.teammateName ?? "main", sessionTeammateRoster),
			description: "Get context-window use of selected teammates. Your own window's use is always included.",
			parameters: Type.Object({
				targets: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: `${targetDescription} Omit or pass an empty list for only your own usage.` })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params, signal, _onUpdate, context) {
				const selections = resolveTargets(ownedTargetTeams(owner), params.targets ?? []);
				const reports = await Promise.all(
					selections.flatMap(({ team, teammates }) => teammates.map(async (teammate) => formatContextWindowReport(
						`Teammate ${teammate.name} (Pi session ID: ${teammate.teammateId}) on team ${team.teamName} (team ID: ${team.teamId}) has`,
						await getTeammateContextUsage(teams.get(team.teamId)!.members.get(teammate.name)!, signal),
					))),
				);
				reports.push(formatContextWindowReport("You have", requireKnownContextUsage(context.getContextUsage())));
				return { content: [{ type: "text" as const, text: reports.join("\n") }], details: {} };
			},
		}),
	);

	// TODO: main could use more automatic meta/discoverability information in the return payload. To help orient around what has been read already, what hasn't been read, inside and outside the filtered space, how long is the log, etc.
	registerSharedTool(
		pi,
		defineTool({
			name: "team_log",
			label: "Team Log",
			description: "Inspect paged event logs for selected teammates or teams you own.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_log", args, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_log", result, options, theme, context, undefined, sessionTeammateRoster),
			parameters: Type.Object({
				targets: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: `${targetDescription} Omit for all teams you own.` })),
				kind: Type.Optional(
					Type.Array(Type.String({ minLength: 1 }), {
						minItems: 1,
						description: "Filter to any of these normalized event kinds",
					}),
				),
				search: Type.Optional(Type.String({ description: "Case-insensitive substring search over summary, teammate, direction, kind, and details" })),
				since: Type.Optional(Type.String({ description: "ISO timestamp filter; only entries at or after this time" })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Max rows to return, default 20, maximum 100" })),
				cursor: Type.Optional(Type.String({ description: "Opaque cursor from the previous response. Keep the same targets and filters when paging." })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params) {
				const candidates = ownedTargetTeams(owner);
				const selections = resolveTargets(candidates, params.targets ?? candidates.map((team) => team.teamId));
				const entries = selections.flatMap((selection) => {
					const team = teams.get(selection.team.teamId)!;
					const names = new Set(selection.teammates.map((teammate) => teammate.name));
					return team.log.filter((entry) => selection.wholeTeam || names.has(entry.teammate!)).map((entry) => ({ ...entry, team: selection.team.teamId }));
				});
				const filtered = filterTeamLog(entries, {
					kind: params.kind,
					search: params.search,
					since: params.since,
				});
				const page = pageTeamLog(filtered, { limit: params.limit, cursor: params.cursor });
				const selectedTeams = selections.map((selection) => ({
					teamName: selection.team.teamName,
					teamId: selection.team.teamId,
					roster: selection.team.teammates.map((teammate) => teammate.name),
					entries: page.entries.filter((entry) => entry.team === selection.team.teamId),
					totalMatched: filtered.filter((entry) => entry.team === selection.team.teamId).length,
				}));
				const tables = selectedTeams.map((team) => renderTeamLogPage({ team: `${team.teamName} (team ID: ${team.teamId})`, entries: team.entries, totalMatched: team.totalMatched, returned: team.entries.length, limit: page.limit }));
				const text = [...tables, `Total: ${page.returned} of ${page.totalMatched} matching events.${page.nextCursor ? ` nextCursor="${page.nextCursor}"` : ""}`].join("\n\n");

				return {
					content: [{ type: "text" as const, text }],
					details: {
						teams: selectedTeams,
						entries: page.entries,
						totalMatched: page.totalMatched,
						returned: page.returned,
						nextCursor: page.nextCursor,
						filters: {
							targets: params.targets,
							kind: params.kind,
							search: params.search,
							since: params.since,
							limit: page.limit,
							cursor: params.cursor,
						},
					},
				};
			},
		}),
	);

	registerSharedTool(
		pi,
		defineTool({
			name: "team_shutdown",
			label: "Team Shutdown",
			description: "Stop a team and kill its teammate processes.",
			renderShell: "self",
			renderCall: (args, theme, context) => renderTeamToolCall("team_shutdown", args, theme, context, sessionTeammateRoster),
			renderResult: (result, options, theme, context) => renderTeamToolResult("team_shutdown", result, options, theme, context, undefined, sessionTeammateRoster),
			parameters: Type.Object({
				team: Type.Optional(Type.String({ description: "Team name or ID. Can omit when exactly one owned active team exists." })),
			}, { additionalProperties: false }),
			async execute(_toolCallId, params) {
				const team = resolveTeam(owner, params.team);
				const teammates = [...team.members.values()].map(teammateReference);
				const stoppedContext = [...team.members.values()].map(agentContext);
				const droppedUpdates = [...team.members.values()].flatMap((teammate) => {
					const heldUpdate = teammate.processRecord?.heldUpdate;
					return heldUpdate ? [{ ...teammateReference(teammate), settings: describeSettings(heldUpdate.requested) }] : [];
				});
				const errors = await shutdownTeam(team);
				closeCallbackServerIfUnused();
				if (errors.length > 0) throw new Error(`Failed to close Herdr teammate pane(s): ${errors.join("; ")}`);
				return toolResult({
					...teamIdentity(team), stopped: true, teammates,
					...(droppedUpdates.length > 0 ? { droppedUpdates, instruction: "These held settings updates were not applied. Pass them in teammateUpdates when you resume the team." } : {}),
				}, { agentContext: stoppedContext });
			},
		}),
	);
}
