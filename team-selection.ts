export interface SelectableTeam {
	teamName: string;
	teamId: string;
	teammates: Array<{ name: string; teammateId: string }>;
	/** Set for the team a teammate belongs to: there, it can also target main. */
	main?: boolean;
}

export interface TeamSelection {
	team: SelectableTeam;
	teammates: SelectableTeam["teammates"];
	wholeTeam: boolean;
	main: boolean;
}

export interface DormantTeammateMatch {
	teamId: string;
	teammateId: string;
}

export const targetDescription = "Team or teammate names or IDs. A team selects all its teammates. Names must be unique in your available teams. Use IDs to resolve duplicate names. Overlapping selections count once.";
export const onlySenderSelectedError = "These targets select no teammate other than yourself. Target main to message main.";
export const interruptDescription = "True interrupts all selected recipients. A list uses the same names or IDs as targets and must select only message recipients. False or omitted interrupts none.";

/** @example resolveNamedId([{ name: "scout", id: "session-1" }], "session-1", "teammates").name // "scout" */
function resolveNamedId<Reference extends { name: string; id: string }>(candidates: readonly Reference[], identifier: string, parameter: string): Reference {
	const name = identifier.trim();
	const matches = candidates.filter((candidate) => candidate.id === name || candidate.name === name);
	const choices = (matches.length > 0 ? matches : candidates).map(({ name, id }) => ({ name, id }));
	if (matches.length !== 1) throw new Error(`${matches.length === 0 ? "Unknown" : "Ambiguous"} target ${JSON.stringify(identifier)}. Available choices: ${JSON.stringify(choices)}. Pass the intended ID in ${parameter}.`);
	return matches[0];
}

/** @example resolveTeammates([{ name: "scout", teammateId: "session-1" }], ["scout", "session-1"]).length // 1 */
export function resolveTeammates<Member extends { name: string; teammateId: string }>(teammates: readonly Member[], identifiers: readonly string[]): Member[] {
	const candidates = teammates.map((teammate) => ({ name: teammate.name, id: teammate.teammateId, teammate }));
	return [...new Set(identifiers.map((identifier) => resolveNamedId(candidates, identifier, "teammates").teammate))];
}

function targetCandidates(teams: readonly SelectableTeam[]) {
	return teams.flatMap((team) => [
		{ name: team.teamName, id: team.teamId, team, teammates: team.teammates, wholeTeam: true, main: false },
		...team.teammates.map((teammate) => ({ name: teammate.name, id: teammate.teammateId, team, teammates: [teammate], wholeTeam: false, main: false })),
		...(team.main ? [{ name: "main", id: "main", team, teammates: [], wholeTeam: false, main: true }] : []),
	]);
}

/** @example findUnknownTarget([{ teamName: "review", teamId: "team-1", teammates: [] }], ["review", "scout"]) // "scout" */
export function findUnknownTarget(teams: readonly SelectableTeam[], identifiers: readonly string[]): string | undefined {
	const candidates = targetCandidates(teams);
	return identifiers.find((identifier) => !candidates.some((candidate) => candidate.id === identifier.trim() || candidate.name === identifier.trim()));
}

/**
 * Recovery guidance for a target that matches no available team or teammate, given the stored dormant teammates it matches.
 * @example unknownTargetMessage("scout", [], [{ teamId: "team-1", teammateId: "session-1" }]).split("\n")[1] // "Team: team-1"
 */
export function unknownTargetMessage(identifier: string, teams: readonly SelectableTeam[], dormantMatches: readonly DormantTeammateMatch[]): string {
	const name = JSON.stringify(identifier);
	if (dormantMatches.length === 1) return [
		`Teammate ${name} belongs to a dormant team.`,
		`Team: ${dormantMatches[0].teamId}`,
		`Teammate: ${dormantMatches[0].teammateId}`,
		"Resume this teammate with team_resume, then retry team_send_message.",
	].join("\n");
	if (dormantMatches.length > 1) return [
		`Teammate ${name} matches more than one dormant teammate. Choose one:`,
		...dormantMatches.map((match) => `Team: ${match.teamId}, Teammate: ${match.teammateId}`),
		"Resume the intended teammate with team_resume, then retry team_send_message.",
	].join("\n");
	const choices = targetCandidates(teams).map(({ name, id }) => ({ name, id }));
	return `Unknown target ${name}. Available choices: ${JSON.stringify(choices)}. No active target matches. Use team_list to find active teams, with includeDormantTeams: true for dormant teams; resume the intended teammate before retrying.`;
}

/** @example resolveTargets([{ teamName: "review", teamId: "team-1", teammates: [{ name: "scout", teammateId: "session-1" }] }], ["review", "session-1"])[0].teammates.length // 1 */
export function resolveTargets(teams: readonly SelectableTeam[], identifiers: readonly string[]): TeamSelection[] {
	const candidates = targetCandidates(teams);
	const selected = new Map<string, TeamSelection>();
	for (const identifier of identifiers) {
		const match = resolveNamedId(candidates, identifier, "targets");
		const selection = selected.get(match.team.teamId) ?? { team: match.team, teammates: [], wholeTeam: false, main: false };
		selection.teammates.push(...match.teammates.filter((teammate) => !selection.teammates.includes(teammate)));
		selection.wholeTeam ||= match.wholeTeam;
		selection.main ||= match.main;
		selected.set(match.team.teamId, selection);
	}
	return [...selected.values()];
}

/** @example interruptedTeammateIds([], [], false).size // 0 */
export function interruptedTeammateIds(teams: readonly SelectableTeam[], recipients: readonly TeamSelection[], interrupt?: boolean | string[]): Set<string> {
	const recipientIds = new Set(recipients.flatMap((selection) => selection.teammates.map((teammate) => teammate.teammateId)));
	if (interrupt === true) return recipientIds;
	const interrupted = resolveTargets(teams, Array.isArray(interrupt) ? interrupt : []).flatMap((selection) => selection.teammates);
	const invalid = interrupted.filter((teammate) => !recipientIds.has(teammate.teammateId));
	if (invalid.length > 0) throw new Error(`interrupt must select only message recipients. Not selected by targets: ${JSON.stringify(invalid)}.`);
	return new Set(interrupted.map((teammate) => teammate.teammateId));
}
