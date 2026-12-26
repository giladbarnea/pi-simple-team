---
updated: 2026-11-14
status: working
---

# pi-simple-team implementation notes

`pi-simple-team` treats each teammate as a normal Pi session with a durable team attachment. A child RPC process or Herdr pane supplies its temporary live runtime.

The social model stays flat inside each team. Normal teammates get communication, status, context-window, and wake tools. Main gets team lifecycle, communication, status, log, and context-window tools.

A teammate with `canManageOwnTeams: true` keeps its parent-team tools and also gets the main tool set. It acts as main only for teams created by its own Pi session.

There is no inbox, polling loop, explicit done primitive, or message broker. The only extra IPC is authenticated localhost HTTP: one parent callback server, plus one delivery server per child.

The implementation uses child CLI processes rather than Pi SDK sessions. Children stay alive while idle. Ordinary delivery uses `pi.sendMessage` with `deliverAs: "steer"` and `triggerTurn: true`. Idle resumption instructions use `triggerTurn: false` to record context without starting work. Interrupt delivery aborts the active turn before the message lands.

Spawn, resume, and add start the affected batch after all members register and the manifest is saved. `kickoffTeammates` shares the ordinary publication queue and waits for all delivery outcomes. It reports partial starts without tearing down work that already started. `startIdle` suppresses execution for all three lifecycle tools while still staging their custom briefings. `team-briefing.ts` supplies startup definitions and coordination guidance without a system-prompt override or roster hook. Initialized restores inherit that briefing. Empty restarts and registered imports whose initial briefing never arrived receive their definitions before work. Resume appends its identity/time briefing. `resume-message.ts` selects unambiguous model activity from the restored branch and composes that briefing, followed by optional new instructions.

`teammateId` is the Pi session ID. Every input identifying an existing teammate accepts its name or ID in the same field. Messages, context usage, and logs use one `targets` list that also accepts whole teams. The shared resolver handles ambiguity and overlapping selections.

Lifecycle results return complete rosters. `team_list` with `team` returns full teammate records. Spawn returns them without the briefs. Resume returns them for the teammates it started, and `team_list`'s short row for the others. Add returns lightweight name/ID/live/active records. `live` identifies a running runtime, while `active` identifies running or queued work. Runtime events and delivery counts determine activity. `started` reflects the whole team's activity, including pre-existing work during idle or no-op resume.

Message results acknowledge publication and push later failures to the original sender. Descriptions explain invocation; lifecycle and message results carry post-call instructions.

## Durable team attachments

A team ID is `{origin-main-session-id}-{team-name}`. Version-2 manifests store current teammate fields under `pi-simple-team/teams-v2` in the Pi agent directory. The extension does not read old manifests or translate old field names. Pi session files remain unchanged.

Each active team holds an atomic lease. This lease enforces one extension-managed live runtime per teammate session.

Every child reports its session identity when it registers its delivery server. Spawn, add, and resume complete only after that registration.

Pi can report a session file before creating it. A user or assistant message materializes the file. Custom-only idle staging does not.

Resume uses an existing session file and its stored model. It passes the saved thinking level, which a forked session file does not record. A missing materialized file fails, while a never-materialized session restarts empty.

`team_shutdown` stops runtimes, releases the lease, and leaves a dormant manifest. Registry access removes dormant manifests 30 days after shutdown.

Manifest expiry never deletes Pi session files. Pi session JSONL files remain the canonical conversation history.

The process-local `team_log` is not durable. The extension persists no separate parent-runtime log.

`team_add_teammates` creates new sessions for a running team owned by the current main session. Individual teammates can request Herdr panes. Its shared `session` selector can reuse stopped conversations; see ARCHITECTURE.md’s import contract.

`session-attachment.ts` resolves exact IDs/paths and reads import eligibility without Pi’s writable file loader. Pi Wake's `records` export selects the same reminder state for preflight and normal restoration. `reserveSessionImports` checks retained registry ownership under one short mutex and writes pending destination membership before launch; lifecycle persistence keeps that marker until briefing succeeds or the registered RPC process is confirmed stopped. It returns the leases of the stopped teams that teammates move from, and `finishMoves` takes those that joined off the old manifests and releases the leases. `needsBriefing` separately tracks undelivered initial instructions, so ordinary resume can initialize a retained import without resetting its attachment.

`team_update_teammates` restarts a live teammate, background or Herdr pane, through `startTeammate`, which ends the previous process or closes its pane first. Between the two, `SessionManager` appends the model and thinking-level changes. A busy teammate's update waits on its process record until `handleChildEvent` sees its `agent_settled`, so it ends with that process; a managing teammate is never held. The call fails early while the manager works or while a teammate in one of its running teams (active manifest, lease held by a living process) is active. After the restart, the teammate receives its new settings and the teams the restart stopped, through the same message path as `team_resume`, which adds the settings to its resumption message. The restart queues behind the teammate's pending deliveries, so later messages reach the new runtime after the restart's own messages, and it keeps the teammate's status. `team_shutdown` and the end notice report a held update that never applied. `team_reload_teammates` takes the same restart path with no settings. It validates every target first and never holds: a busy target, or one with a held update, fails the call. After the restart the teammate receives the `team_resume` grounding with any `resumptionPrompt`.

Herdr creates a pane through `pane split`, labels it, then starts the parent Pi command through `pane run`. Command arguments are shell-quoted independently. This matches Herdr's current separation between pane creation and agent startup.

RPC and Herdr children start the same Pi as main. A Bun standalone Pi runs its own executable. Otherwise children start the CLI script of the Pi package that loaded the extension, whose `env node` shebang finds the runtime at each start. `process.argv[1]` is not Pi in a Bun standalone executable or an SDK host, so only its Bun embedded-entry marker is read.

Unless discovery is disabled, child Pi processes load discovered extensions like a plain `pi` launch. Both transports explicitly load `pi-simple-team` and the saved `extensionPaths`. `PI_SIMPLE_TEAM_RUNTIME_PATH` names the explicit `pi-simple-team`, so a discovered copy at another path registers nothing.

`validatePiCliArgs` checks token shape, dedicated-input conflicts, and the [launch and team-tool rules](ARCHITECTURE.md#cli-options-stay-with-the-teammate) at tool intake, before session reservation or a restart. A later launch checks saved arguments again. Simple Team converts accepted model, thinking, and session flags into its own settings or attachment handling. Both transports append the remaining tokens to the launch command in order, with Herdr quoting each token. Nonempty `piCliArgs` appear in full teammate records and the v2 manifest beside `extensionPaths`. A settings notice says that the Pi CLI options changed without repeating their values.

A normal child stops registration after the parent-team tools. An managing child continues through manager registration in the same extension runtime.

Teammate sessions remain in Pi's normal session storage for their project directory. The extension stores their reported IDs and absolute file paths without moving them.

Teammate model names should use explicit provider/model IDs. Fuzzy model strings can resolve differently in child processes than intended.

## Recursive team ownership

Live management uses the extension runtime's private owner symbol. An managing teammate therefore cannot send to, inspect, add to, log, or stop teams owned by its parent or a sibling runtime.

The manifest registry is project-wide, so durable discovery adds a second boundary. In an managing runtime, `team_list` and `team_resume` accept only manifests whose `originMainSessionId` matches the managing teammate's Pi session ID.

`team_send_message` resolves names and IDs across parent-team peers, the parent team's main and owned teams, then routes each selection through its runtime. An unknown target fails before any delivery: the error names matching dormant teammates of resumable current-project teams and requires `team_resume`, or points to `team_list` when none match. `team_status` uses the parent callback when `team` is omitted and an owned team when `team` is set. `get_context_window_usage` reports the managing session when `targets` is omitted and owned teammates when targets are present.

The capability travels through the child environment and persists on `TeamManifestMember`.

RPC shutdown does not force-kill an managing teammate. The parent waits for process exit, which occurs after the managing session stops descendant teams, marks their manifests dormant, and releases their leases.

## Rendering

Tool-specific TUI logic lives in `render.ts`; reusable display primitives live in `render-support/`. `index.ts` only wires `renderShell: "self"` + `renderCall`/`renderResult` per tool and one `registerMessageRenderer`. The team tools share one visual grammar:

- **Header stat-line**: `● <Label> <target> · stat · stat` — bullet, bold label, accent target, dim-dot-separated semantically colored stats. Errors render as `● <call> · <error's first line>` with the bullet and error in red; the rest of the error shows under the label only when expanded.
- **Tree body**: `├─`/`└─` rows with padded columns — teammate names accent, status words colored via `statusWordToken` (working→success, waiting→warning, free-form activity words→accent), timestamps dim. `team_log` rows add a per-kind glyph (`✓`/`✗`/`→`/`◆`/`▲`/`○`) and rebuild tool_start/tool_end summaries from entry details instead of the LLM-facing prose.
- **Timestamps**: one grammar per column. Status `updated` renders as the clock time it was set, in Pi Wake's style (`4:49pm`, with the date when not today), computed once so the row never redraws. List `updated`/`expires`, the `/team` Messages panel's `sentAt`, and dashboard `Created` render as elapsed relative time through `relativeTime`/`futureTime` in `teamlog.ts`. Storage is ISO and `relativeTimeText` converts at render time. `team_log` rows, in the tool result and the `/team` log widget alike, use `logRowTime`: short elapsed time under an hour (`now`, `1m`, `44m`), then absolute `HH:MM:SS`, with day dividers.
- **Speech = quote bar**: any message payload renders behind a `▌` bar — muted for outgoing `team_send_message` previews, accent for incoming teammate messages. Both show 3 body lines when collapsed, and their headers show the message's word count. A collapsed Markdown body renders only enough of the message's start to fill those lines, so markup closed further down stays literal (#76); when the message was cut, the hint says "more lines" without a count.
- **Teammate fact rows**: every teammate row, in every view and in the `/team` overlay, comes from one `FactTable` in `teammate-facts.ts`. `FACT_ORDER` fixes the left-to-right order (name, status, model, context, fork, manager, thinking, herdr). Each fact has a ladder of forms (`full`, `short`, `bare`, `icon`), and `SHRINK_STEPS` is the state machine that narrows a whole column at a time until the row fits: shorten labels, drop their icons, keep icons alone, then hide facts. ASCII glyphs always use the text-only form. The model fact and Team Log spawn rows show Pi's model name from the session's `ctx.modelRegistry` (the user's models.json `name`, else the built-in name; `model-names.ts`), falling back to the ID, then its tail, when Pi does not know the model. Manifests, agent-facing results and Pi arguments keep the ID. Status phrases sit on their own row under the facts, with the time right-aligned, and an empty row separates members.
- **Dim names**: in Team List, Team Status, Team Resume and `/team`, a dim name means that the team or teammate does not run (`notRunning` in `teammate-facts.ts`). Rows that report an action, such as Team Shutdown and Team Remove, keep their names bright. In Team Log, a dim name only repeats the actor of the row above.
- **Red**: a failed run and a crash are red in every view: the notice's diamond and bar, the Team Log row, and the status text (`hasFailed` in `teammate-facts.ts`). A crash is a process that ended without a stop by main and without shutting down in order (`crashed` in its `ProcessRecord`). An orderly stop is not red, also after a signal. The marks travel in result details only, so agents' results don't carry them.
- **Runtime facts**: each teammate reports its actual model, thinking level, and `context.getContextUsage().percent` (see the `team_spawn` section of ARCHITECTURE.md). Main keeps the latest facts on the teammate and in its manifest. The gauge and percent share one heat color from `render-support/heat.ts`, the same ramp as the `custom-footer` extension.
- **Compression**: collapsed views clip each row at the render width; ctrl+o (expanded) switches to wrapping (fact rows still shrink instead), and prefixed lines re-apply their quote bar to wrapped continuations (`TeamLine`). Expanded Team Spawn and Team Add also render the common prompt and each system prompt as Markdown. Collapsed Team List lists teammates inline, and adds each one's short model name on the rows where all of them fit. Expanded Team List gives each teammate its own fact row.

Teammate→main messages no longer go through `pi.sendUserMessage` (which disguised them as user-typed messages). They are `pi.sendMessage` custom messages (`customType: "pi-simple-team"`, `deliverAs: "steer"` + `triggerTurn: true` preserves the old busy/idle delivery semantics) rendered as a `◆ from → main · team · time` header over the quoted body. The LLM-facing content string is unchanged.

Main's reattach notice (`customType: "pi-simple-team-reattached"`) renders as one header, `● Team Reattached · <team> <teammates> · N was working · ctrl+o to read`, with each teammate in its roster hue and the full notice quoted under Ctrl+O. The renderer reads the notice's own text, so older notices draw the same, and any other text falls back to Pi's default box. A failed reattachment draws in the error look: a red bullet, the failure's first line in red when collapsed, and its paragraphs in red in the quoted text.

In fullscreen Pi, a left click on a team message or a reattach notice toggles that one message, as Pi's tool rows do. Pi leaves a custom message's clicks to the component its renderer returns (earendil-works/pi#10524), so `clickToggledTeamMessages` wraps the renderer in a `MouseRegion`. A message shows expanded when Ctrl+O has expanded everything or the message was clicked. A Ctrl+O change clears every clicked flag, so Ctrl+O stays the master switch.

Renderers only shape the TUI. Most tools return JSON text to the LLM; `team_log` returns a formatted text page with structured details. `test/render.test.ts` covers the builders.

Resume renders the complete roster, including pre-existing active work and still-stopped teammates. Logs group selected teams by name and ID. One global limit and a timestamp/team-ID/sequence cursor keep cross-team pages complete.

Useful Pi docs consulted:

- `/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/docs/rpc.md`
- `/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/docs/extensions.md`
- `/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/examples/extensions/structured-output.ts`
- `/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/examples/extensions/send-user-message.ts`
