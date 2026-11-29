import { childToolNames, type Teammate, type ThinkingLevel } from "./teammate.ts";

const sessionOptions = ["--session", "--session-id"];
const settingsOptions = new Set(["--model", "--provider", "--thinking", ...sessionOptions]);
const valueOptions = new Set([
	...settingsOptions, "--models", "--system-prompt", "--append-system-prompt", "--name", "-n",
	"--tools", "-t", "--exclude-tools", "-xt", "--extension", "-e", "--skill", "--prompt-template", "--theme", "--use-theme", "--tui-mode",
]);
const ownedOptions = new Set([
	"--mode", "--print", "-p", "--no-session", "--fork", "--continue", "-c", "--resume", "-r", "--session-dir",
	"--export", "--list-models", "--help", "-h", "--version", "-v",
]);
const switchOptions = new Set([
	"--no-tools", "-nt", "--no-builtin-tools", "-nbt", "--no-extensions", "-ne", "--no-mcp", "--no-skills", "-ns",
	"--no-prompt-templates", "-np", "--no-themes", "--no-context-files", "-nc", "--verbose", "--approve", "-a", "--no-approve", "-na", "--offline",
]);
const managerToolNames = ["team_spawn", "team_list", "team_add_teammates", "team_resume", "team_update_teammates", "team_log", "team_shutdown"];
const cliThinkingLevels = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"] satisfies ThinkingLevel[]);

type DedicatedInputs = Pick<Teammate, "model" | "thinking" | "session">;
export interface ValidatedPiCliArgs extends DedicatedInputs {
	args: string[];
	provider?: string;
}

/** @example matchesToolPattern("team_*", "team_status") // true */
function matchesToolPattern(pattern: string, tool: string): boolean {
	const [prefix, ...remaining] = pattern.split("*");
	if (remaining.length === 0) return tool === prefix;
	const suffix = remaining.pop()!;
	if (!tool.startsWith(prefix) || !tool.endsWith(suffix)) return false;
	const end = tool.length - suffix.length;
	let cursor = prefix.length;
	for (const part of remaining) {
		if (!part) continue;
		const found = tool.indexOf(part, cursor);
		if (found === -1) return false;
		cursor = found + part.length;
	}
	return cursor <= end;
}

/** @example validateToolOption("--exclude-tools", "plannotator_inbox", childToolNames) // undefined */
function validateToolOption(option: string, value: string, requiredTools: readonly string[]): void {
	const entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
	if (option === "--exclude-tools" || option === "-xt") {
		const hidden = requiredTools.find((tool) => entries.some((entry) => matchesToolPattern(entry, tool)));
		if (hidden) throw new Error(`${option} disables required team tool ${hidden}.`);
		return;
	}
	const modifiers = entries.filter((entry) => entry.startsWith("+") || entry.startsWith("-"));
	if (modifiers.length > 0 && modifiers.length !== entries.length) throw new Error(`${option}: plain names and +name/-name entries cannot be mixed.`);
	if (modifiers.some((entry) => entry.length === 1 || entry.includes("*"))) throw new Error(`${option}: +name/-name entries require exact tool names, not patterns.`);
	const hidden = modifiers.length > 0
		? requiredTools.find((tool) => modifiers.includes(`-${tool}`))
		: requiredTools.find((tool) => !entries.some((entry) => matchesToolPattern(entry, tool)));
	if (hidden) throw new Error(`${option} disables required team tool ${hidden}.`);
}

/** Validates argv and separates settings that Simple Team owns. Throws on conflicts or unusable argv.
 * @example validatePiCliArgs(["--thinking", "high", "--no-skills"], {}, false) // { args: ["--no-skills"], thinking: "high" }
 */
export function validatePiCliArgs(args: readonly string[], dedicatedInputs: DedicatedInputs, canManageOwnTeams: boolean): ValidatedPiCliArgs {
	const requiredTools = canManageOwnTeams ? [...childToolNames, ...managerToolNames] : childToolNames;
	const result: ValidatedPiCliArgs = { args: [] };
	let sessionOption: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const token = args[index];
		const [option] = token.split("=", 1);
		if (token.includes("\0")) throw new Error(`piCliArgs argument ${index + 1} contains NUL.`);
		if (option === "--api-key") throw new Error("piCliArgs cannot set --api-key; use configured auth.");
		if (ownedOptions.has(option)) throw new Error(`piCliArgs cannot set ${option}; Simple Team owns the launch.`);
		if (option === "--no-tools" || option === "-nt") throw new Error(`${option} disables required team tool ${requiredTools[0]}.`);
		if (!valueOptions.has(option) && !switchOptions.has(option) && !/^--[^-=\s][^=\s]*$/.test(option)) throw new Error(`piCliArgs argument ${index + 1} must be an option; got ${JSON.stringify(token)}.`);
		if (token !== option && (valueOptions.has(option) || switchOptions.has(option))) throw new Error(`${option} does not support the = spelling.`);
		if (!valueOptions.has(option)) {
			result.args.push(token);
			continue;
		}
		const value = args[++index];
		const toolList = option === "--tools" || option === "-t";
		const dashValue = toolList && /^-[^-\s]/.test(value ?? "") && !valueOptions.has(value) && !switchOptions.has(value) && !ownedOptions.has(value);
		if (!value || value.includes("\0") || (value.startsWith("-") && !dashValue)) throw new Error(`${option} requires one separate value in piCliArgs.`);
		if (toolList || option === "--exclude-tools" || option === "-xt") validateToolOption(option, value, requiredTools);
		if (!settingsOptions.has(option)) {
			result.args.push(option, value);
			continue;
		}
		const input = option === "--model" || option === "--provider" ? "model" : option === "--thinking" ? "thinking" : "session";
		const dedicated = dedicatedInputs[input];
		if (dedicated !== undefined && (option !== "--provider" || dedicated.includes("/"))) throw new Error(`Use ${input} or ${option}, not both.`);
		if (option === "--provider") {
			result.provider = value;
		} else if (option === "--thinking") {
			if (!cliThinkingLevels.has(value)) throw new Error(`Invalid --thinking level: ${JSON.stringify(value)}.`);
			result.thinking = value as ThinkingLevel;
		} else if (input === "session") {
			if (sessionOption && sessionOption !== option) throw new Error(`Use ${sessionOption} or ${option}, not both.`);
			sessionOption = option;
			result.session = value;
		} else {
			result.model = value;
		}
	}
	return result;
}
