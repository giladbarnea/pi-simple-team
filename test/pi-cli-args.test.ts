import assert from "node:assert/strict";
import { test } from "bun:test";
import { validatePiCliArgs } from "../pi-cli-args.ts";

test("Pi CLI options extract settings and leave ordered pass-through arguments", () => {
	assert.deepEqual(validatePiCliArgs([
		"-e", "one file.ts", "--model", "local/probe", "--thinking", "high", "--extension", "two.ts",
		"--session-id", "session-1", "--exclude-tools", "plannotator_inbox",
	], {}, false), {
		model: "local/probe", thinking: "high", session: "session-1", args: ["-e", "one file.ts", "--extension", "two.ts", "--exclude-tools", "plannotator_inbox"],
	});
});

const teammateTools = "get_context_window_usage,team_send_message,send_main_message,team_status";
const managerTools = "team_spawn,team_list,team_add_teammates,team_resume,team_update_teammates,team_log,team_shutdown";

for (const canManageOwnTeams of [false, true]) {
	const plain = canManageOwnTeams ? `${teammateTools},${managerTools}` : teammateTools;
	const check = (args: string[]) => validatePiCliArgs(args, {}, canManageOwnTeams);
	const allowed = (args: string[]): void => assert.deepEqual(check(args).args, args);
	const refused = (args: string[], reason: RegExp): void => assert.throws(() => check(args), reason, JSON.stringify(args));
	const role = canManageOwnTeams ? "manager" : "teammate";

	test(`${role}: --no-tools always fails but --no-builtin-tools passes`, () => {
		refused(["--no-tools"], /--no-tools disables required team tool/);
		refused(["-nt"], /-nt disables required team tool/);
		allowed(["--no-builtin-tools", "-nbt"]);
	});

	test(`${role}: exclusions apply literal names and Pi's * patterns`, () => {
		for (const entry of ["team_status", "team_*", "*_message", "*", "team**sta*us"]) refused(["-xt", ` read, ${entry}, `], /-xt disables required team tool/);
		allowed(["--exclude-tools", " plannotator_inbox, team_?tatus, team_[s]tatus, TEAM_*, , "]);
		if (canManageOwnTeams) refused(["--exclude-tools", "*_spawn"], /required team tool team_spawn/);
		else allowed(["--exclude-tools", "*_spawn"]);
		for (const tool of plain.split(",")) refused(["--exclude-tools", tool], new RegExp(`required team tool ${tool}`));
	});

	test(`${role}: plain --tools lists cover every required tool`, () => {
		refused(["--tools", "team_send_message"], /required team tool get_context_window_usage/);
		refused(["-t", "read,bash"], /required team tool/);
		allowed(["-t", ` read, ${plain}, `]);
		allowed(["--tools", " get_*, team_*, *_message, "]);
		allowed(["--tools", "*"]);
		if (canManageOwnTeams) refused(["--tools", teammateTools], /required team tool team_spawn/);
		else allowed(["--tools", teammateTools]);
	});

	test(`${role}: tool modifiers take exact names and cannot remove required tools`, () => {
		refused(["--tools", "-team_status,+read"], /--tools disables required team tool team_status/);
		for (const entry of ["-team_*", "+team_*", "-", "+"]) refused(["-t", entry], /exact tool names|requires one separate value/);
		allowed(["-t", "-plannotator_inbox, +team_status, +read, "]);
		if (canManageOwnTeams) refused(["-t", "-team_shutdown"], /required team tool team_shutdown/);
		else allowed(["-t", "-team_shutdown"]);
	});

	test(`${role}: --tools cannot mix allowlist and modifier entries`, () => {
		for (const list of ["read,+bash", "-read,bash"]) refused(["--tools", list], /cannot be mixed/);
	});

	test(`${role}: every repeated filter or selection occurrence is checked`, () => {
		allowed(["--tools", plain, "-t", "+read", "--exclude-tools", "plannotator_inbox", "-xt", "other_tool"]);
		refused(["--tools", "read", "-t", plain], /--tools disables required team tool/);
		refused(["--tools", plain, "-t", "-team_status"], /-t disables required team tool/);
		refused(["-xt", "team_status", "--exclude-tools", "plannotator_inbox"], /-xt disables required team tool/);
		refused(["--exclude-tools", "plannotator_inbox", "-xt", "team_*"], /-xt disables required team tool/);
	});
}

test("dedicated flags pass alone, but conflict with the corresponding input", () => {
	const cases = [
		["--model", "local/probe", "model"], ["--provider", "local", "model"], ["--thinking", "high", "thinking"],
		["--session", "/session.jsonl", "session"], ["--session-id", "session-1", "session"],
	] as const;
	for (const [flag, value, input] of cases) {
		assert.deepEqual(validatePiCliArgs([flag, value], {}, false), { args: [], [flag === "--provider" ? "provider" : input]: value });
		assert.throws(() => validatePiCliArgs([flag, value], { [input]: input === "model" ? "local/other" : value }, false), new RegExp(`Use ${input} or ${flag}, not both`));
	}
	assert.deepEqual(validatePiCliArgs(["--provider", "local"], { model: "probe" }, false), { args: [], provider: "local" });
	assert.deepEqual(validatePiCliArgs(["--thinking", "low", "--thinking", "high"], {}, false), { args: [], thinking: "high" });
	assert.throws(() => validatePiCliArgs(["--session", "s", "--session-id", "t"], {}, false), /not both/);
});

test("Simple Team's launch controls and inline credentials are always refused", () => {
	for (const flag of ["--mode", "--print", "-p", "--no-session", "--fork", "--continue", "-c", "--resume", "-r", "--session-dir", "--export", "--list-models", "--help", "-h", "--version", "-v", "--api-key"]) {
		for (const token of [flag, `${flag}=example`]) assert.throws(() => validatePiCliArgs([token], {}, false), new RegExp(`cannot set ${flag}`));
	}
});

test("only well-shaped option tokens and recognized separate values pass", () => {
	for (const args of [[""], ["--"], ["@prompt.md"], ["install"], ["--name alice"], ["-z"], ["--skill="], ["--models=local/*"], ["--no-skills=yes"], ["--offline\0"], ["--name", "hi\0"], ["--name", ""], ["--name"], ["--tools", "-p"], ["--name", "--verbose"], ["--custom", "value"], ["--thinking", "fast"]]) {
		assert.throws(() => validatePiCliArgs(args, {}, false), Error, JSON.stringify(args));
	}
	const allowed = ["--models", "local/*", "--custom", "--custom-value=two words", "--no-skills", "--skill", "/a skill", "--no-extensions", "-e", "one.ts", "--extension", "two.ts", "-e", "one.ts"];
	assert.deepEqual(validatePiCliArgs(allowed, { model: "local/probe" }, false), { args: allowed });
	assert.deepEqual(validatePiCliArgs([], {}, false), { args: [] });
});
