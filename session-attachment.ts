import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getAgentDir, SessionManager, type FileEntry } from "@earendil-works/pi-coding-agent";
import { latestReminderRecords } from "./reminder-records.ts";
import { canonicalProjectDirectory, foreignSessionIdRefusal, registeredSessionLocation, uncertainSessionIdRefusal } from "./team-registry.ts";

export interface SessionAttachment {
	id: string;
	file?: string;
	previousTeam?: string;
}

const standardSessionFilename = /^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_(.+)\.jsonl$/;
const sessionHeaderScanLimit = 1024 * 1024;

function sessionDirectoryEntries(directory: string, mayBeMissing: boolean): fs.Dirent[] | undefined {
	try {
		return fs.readdirSync(directory, { withFileTypes: true });
	} catch (error) {
		return mayBeMissing && (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
	}
}

function readStoredSessionHeader(file: string): { id: string; cwd: unknown } {
	const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	try {
		const buffer = Buffer.allocUnsafe(4096);
		const decoder = new StringDecoder("utf8");
		let pending = "";
		// Read only through the first nonblank line; Pi's own header scan caps at 1 MiB.
		for (let scanned = 0; scanned <= sessionHeaderScanLimit;) {
			const count = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, sessionHeaderScanLimit + 1 - scanned), null);
			scanned += count;
			if (scanned > sessionHeaderScanLimit) break;
			const lines = (pending + (count ? decoder.write(buffer.subarray(0, count)) : decoder.end())).split("\n");
			pending = count ? lines.pop()! : "";
			const firstLine = lines.find((line) => line.trim());
			if (firstLine) {
				const header = JSON.parse(firstLine) as FileEntry | null;
				if (header?.type === "session" && typeof header.id === "string") return header;
				break;
			}
			if (count === 0) break;
		}
		throw new Error("Invalid Pi session header");
	} finally {
		fs.closeSync(descriptor);
	}
}

function storedSessionProject(cwd: unknown): string {
	if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error("Invalid Pi session cwd");
	try {
		return canonicalProjectDirectory(cwd);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return path.resolve(cwd);
		throw error;
	}
}

function resolveBareSessionFile(id: string, projectDirectory: string): string | undefined {
	SessionManager.inMemory(projectDirectory, { id });
	const store = path.join(getAgentDir(), "sessions");
	// Pi encodes cwd in this directory name. Different projects can encode to the same name.
	const localDirectory = `--${projectDirectory.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	const directories = sessionDirectoryEntries(store, true);
	const folders = new Set(directories?.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name));
	let uncertain = directories === undefined;
	let foreign = false;
	for (const folder of new Set([localDirectory, ...folders])) {
		const directory = path.join(store, folder);
		const entries = sessionDirectoryEntries(directory, !folders.has(folder));
		uncertain ||= entries === undefined;
		for (const entry of entries ?? []) {
			if (!entry.name.endsWith(".jsonl") || !(entry.isFile() || entry.isSymbolicLink())) continue;
			const file = path.join(directory, entry.name);
			let header: ReturnType<typeof readStoredSessionHeader> | undefined;
			try {
				header = readStoredSessionHeader(file);
				if (header.id !== id) continue;
				if (storedSessionProject(header.cwd) === projectDirectory) return file;
				foreign = true;
			} catch {
				const candidateId = header?.id ?? standardSessionFilename.exec(entry.name)?.[1];
				uncertain ||= candidateId === undefined || candidateId === id;
			}
		}
	}
	if (foreign) throw new Error(foreignSessionIdRefusal);
	let registryLocation: ReturnType<typeof registeredSessionLocation>;
	try {
		registryLocation = registeredSessionLocation(id, projectDirectory);
	} catch {
		throw new Error(uncertainSessionIdRefusal);
	}
	if (registryLocation === "foreign") throw new Error(foreignSessionIdRefusal);
	if (uncertain) throw new Error(uncertainSessionIdRefusal);
	return undefined;
}

/** Resolves an exact project ID or existing absolute JSONL without opening a writable session. */
export function resolveSessionAttachment(selector: string, projectDirectory: string): SessionAttachment {
	try {
		const file = path.isAbsolute(selector) ? selector : resolveBareSessionFile(selector, projectDirectory);
		if (!file) return { id: selector };
		const entries = fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as FileEntry);
		const header = entries[0];
		if (header?.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string") throw new Error(`Session at ${file} has no valid Pi session header.`);
		if (canonicalProjectDirectory(header.cwd) !== projectDirectory) throw new Error(`Session ${header.id} at ${file} belongs to project ${header.cwd}, not ${projectDirectory}. Cross-project attachment is not supported (#39).`);
		const session = SessionManager.inMemory(projectDirectory, undefined, entries);
		// #19: use the extracted reminder package's records/API when reminders move out.
		const pending = [...latestReminderRecords(session.getEntries(), header.id).values()].filter((record) => record.state === "pending");
		if (pending.length > 0) throw new Error(`Session ${header.id} at ${file} has ${pending.length} pending reminder(s): ${pending.map((record) => `${record.id} (${record.slug})`).join(", ")}. Resolve them in the original session before attaching.`);
		const breadcrumb = session.getEntries().find((entry) => entry.type === "custom" && entry.customType === "pi-simple-team-teammate" && (entry.data as { sessionId?: string })?.sessionId === header.id);
		const provenance = breadcrumb?.type === "custom" ? breadcrumb.data as { teamId: string; parentSessionId: string } : undefined;
		return { id: header.id, file: fs.realpathSync(file), ...(provenance ? { previousTeam: `team ${provenance.teamId}, main ${provenance.parentSessionId}` } : {}) };
	} catch (error) {
		throw new Error(`Cannot attach session ${selector} in project ${projectDirectory}: ${error instanceof Error ? error.message : String(error)}`);
	}
}
