/** Main requests one of `low` to `max`. Pi can run a teammate at `off` or `minimal` when the model supports less. */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const childToolNames = ["get_context_window_usage", "team_send_message", "team_status"] as const;

export interface Teammate {
	name: string;
	systemPrompt: string;
	model?: string;
	session?: string;
	thinking?: ThinkingLevel;
	forkContext?: boolean | { deep: boolean };
	canManageOwnTeams?: boolean;
	showOnHerdrPane?: boolean;
	extensionPaths?: string[];
	piCliArgs?: string[];
}

/** Settings main can change for an existing teammate. Its instructions and fork choice only matter at creation. */
export type TeammateUpdate = { teammate: string } & Partial<Pick<Teammate, "model" | "thinking" | "extensionPaths" | "piCliArgs">>;

export type TeammateRecord = Required<Omit<Teammate, "extensionPaths" | "piCliArgs" | "session" | "forkContext">> & {
	forkContext: boolean;
	extensionPaths?: string[];
	piCliArgs?: string[];
	session?: string;
	teammateId: string;
	sessionFile: string;
	live: boolean;
	active: boolean;
	contextPercent?: number;
};
