---
updated: 2026-12-22
status: current
audience: AI agents and maintainers
---

# Architecture

A teammate is first a durable Pi session. A team attachment and an optional live runtime make that session a teammate.

```text
Team attachment
└─ Member
   ├─ Pi session identity and JSONL file
   ├─ Team prompt, teammate prompt, roster, and recursive-team capability
   ├─ Optional teams owned by this member's Pi session
   └─ Optional RPC process or Herdr pane
```

The Pi session owns the conversation. The attachment owns team membership and configuration. The runtime owns only the current process or pane.

**One Pi session can have at most one live runtime.** Pi does not lock session files against concurrent writers.

**The transport is an implementation detail.** Whether a teammate runs as a background RPC process or in a Herdr pane should not matter to main, just as RPC versus the Pi SDK does not matter to a user of this extension. Tool signatures, results, statuses, log rows and runtime notices are the same for both. This is a direction, not a guarantee: where the transports differ in what main can observe, close the gap in the runtime, and state any remaining difference.

## The registry persists attachments, not conversations

Persistent team manifests live under:

```text
~/.pi/agent/pi-simple-team/teams-v2/
```

A team ID has this form:

```text
{origin-main-session-id}-{team-name}
```

The manifest stores the team ID, display name, canonical project directory, prompts, transport settings, member session identities, and each member's team-management capability. It also stores lifecycle timestamps and whether each session file has ever materialized.

Version-2 manifests store the current teammate fields directly: `systemPrompt`, `forkContext`, `canManageOwnTeams`, `teammateId`, optional `extensionPaths` and `piCliArgs`, and the last reported runtime facts: `model`, `thinking`, and `contextPercent`. The new directory separates the current format from old manifests. There are no old-name aliases or storage adapters. Pi session files remain untouched. A `teammateId` is the Pi session ID.

`team_list` reads only manifests whose canonical project directory matches the selected project: `projectDirectory`, or the current project without it. Symlinked paths resolve to the same project. A manifest that fails validation never blocks work: other projects ignore it, and `team_list` in its own project reports it under `unreadableManifests`. It still holds its team ID: `team_spawn` refuses any team ID whose manifest file exists, readable or not.

Pi session JSONL files are the canonical conversation history for main and teammates. The registry stores no messages or tool results.

The in-memory `team_log` records events only for the current parent runtime. The extension persists no separate parent-runtime log or durable `team_log`.

## A lease prevents two parent runtimes from owning one team

An active team has an atomic lease beside its manifest. The lease identifies the main session, process, and random ownership token.

A second parent runtime cannot claim a live lease. This keeps the extension from starting two runtimes for the same teammate sessions.

A dead lease owner makes the lease stale. The next claim replaces the stale lease and marks an abandoned active manifest dormant.

The lease protects extension-managed runtimes. Users must still avoid opening a live teammate session through another Pi process.

## Team lifecycle operations change attachments and runtimes

### `team_spawn` creates a live attachment

`team_spawn` validates the roster and model patterns, claims the team lease, then starts each teammate.

RPC is the default transport. Each teammate can request `showOnHerdrPane`. An explicitly supplied team-wide `showOnHerdrPanes` value overrides individual choices; omission preserves them.

RPC teammates start with `pi --mode rpc`. Children load discovered extensions like a plain `pi` launch, plus `pi-simple-team` and their explicit `extensionPaths`. Only the explicitly loaded `pi-simple-team` copy registers. Those paths must exist and be absolute. A new list is checked when it is supplied, and a saved list when its own teammate is reattached or resumed, so a stale path on a stopped teammate blocks nobody else. They persist with the member attachment and load on every RPC or Herdr resume.

With [Shallow Fork](https://github.com/giladbarnea/pi-shallow-fork) loaded in main, main writes a shallow fork and the teammate opens the file with `--session`. Explicit deep forks and forks without Shallow Fork still use Pi's `--fork`. The manifest records only whether the teammate was forked, not which kind of fork it was.

A normal child registers only parent-team member tools. A child with `canManageOwnTeams: true` also registers manager tools in the same runtime.

Every child runs the same runtime regardless of transport: it starts a local delivery server, then registers that server and its session identity through the parent callback. Startup completes only after registration.

The team environment marks only the process that main starts. On first load, that process claims the teammate identity for its process ID, so Pi reloads and session replacements keep it. Subprocesses inherit the environment but not the claim. A `pi` process that a teammate starts therefore runs as an ordinary main session and cannot register as the teammate.

Registration also carries the child's runtime facts: the model and thinking level it actually runs with, and its context usage. The child reports them again after each turn, compaction, model change, thinking change, and branch change. It also reports them after it records an idle delivery, before it acknowledges that delivery, so a lifecycle result already shows the new usage. The parent stores these facts on the teammate, where they replace the requested model and thinking level. Pi can clamp the thinking level to the model, for example to `off` for a model that cannot reason. Every record and view reads the stored facts. A compaction makes the usage unknown, which clears the stored percent.

The parent records every teammate session ID and absolute session file path before it writes the active manifest. After every teammate registers, the parent publishes startup briefings through their delivery queues. `startIdle: true` stages those briefings without starting work. A partial kickoff failure reports which teammates started and keeps the team available for inspection.

The spawn result returns `teamName`, `teamId`, `started`, the complete roster with a record per teammate, and post-call instructions. Spawn, resume, and `team_list` with `team` share those records, but spawn leaves out the briefs (`systemPrompt`) for the model, which has just written them; the terminal row gets them. Each includes resolved configuration, `name`, `teammateId`, `sessionFile`, `live`, and `active`.

`live` identifies a running runtime. `active` identifies running or queued work. Runtime events and pending delivery counts determine activity independently of teammate-written status prose. `started` is true when any teammate has active work. Idle or no-op lifecycle calls therefore still report existing active work. Lifecycle results and instructions describe the resulting team.

The child reports each run's settlement with its last turn's outcome. A run that settles on a provider error sets the teammate's status to `error` with the provider's message and logs an `error` row, the same channel as a failed delivery. Pi retries before settlement, so a retried attempt that then succeeds is not a failed run. A cancelled run leaves the status and log untouched, even when Pi recorded its last turn as an error. The next completed run restores the status the failure replaced, unless the teammate has set its own status since. A failed run also pushes a notice to the team owner, through the same channel as a delivery-failure notice.

A background teammate's process exit pushes the same kind of notice when the process had registered, the parent did not stop it, and it was not a self-quit (exit code 0 after a `quit` shutdown). Each process keeps its own record of these facts.

A restart of a background teammate never leaves two processes on it. `startTeammate` first ends a background process that is still running, even one that already reported its shutdown, and waits for its exit. For a teammate that can manage its own teams, that wait has no time limit, because such a process is never force-killed. A restart of a Herdr pane teammate closes its previous pane by its ID first. Main has no handle on the pane's process, so that process can outlive the close. Each start also gets a process id, which main passes in `PI_SIMPLE_TEAM_PROCESS` and the process sends with every callback. Main refuses a callback whose id is not the teammate's current one, so a replaced process, such as an earlier pane's Pi, changes nothing for its successor. The notice waits 2 seconds and is dropped if the team is stopping or gone by then. `shutdownTeam`, and main's own shutdown for every owned team, mark the team as stopping first. A signal that reaches main and its teammates together, such as a closed terminal, therefore sends nothing.

A Herdr pane teammate gets the same notices through other signals, because main has no process handle for it and no exit code. Its process holds one raw socket to main, the lifeline, for its whole life, across session replacements in the pane. The register response offers the lifeline port to pane teammates only. The process's first line on it names the teammate and its process id, and main refuses a lifeline whose id is not current. A lifeline that closes without a `quit` shutdown first is a process that died: a crash, a kill, or a terminal that vanished under a working Pi. Main marks the teammate stopped and sends the exit notice. A `quit` shutdown that carries a signal is a pane that closed, or an outside SIGHUP or SIGTERM. Nobody can tell who sent the signal or why, so that notice is neutral, and its cause line names the likely source of each signal. Main records each process's end once: a quit callback that arrives after the lifeline closed changes nothing, and a lifeline close after a quit callback changes nothing. A `quit` without a signal is a self-quit and sends nothing. A pane that main closes is marked as stopped first and sends nothing. Herdr's own pane events are not used: they cannot report a Pi that dies while its pane stays open, and they carry no reason.

`team-briefing.ts` puts the saved common and individual definitions into `<team-system-message>` and `<your-specific-system-message>` tags, followed by identity and coordination guidance. The custom message is the only team-instruction delivery path. Neither transport installs a team-specific system prompt. Cancellation during startup stops prepared members before automatic kickoff. Concurrent creators await the same parent callback-server readiness promise.

The tags are ordinary custom-message content. They do not rewrite inherited system messages or override host instructions. This avoids Pi's custom-start omission for team instructions only; it does not repair missing generic Pi project, skill, or cwd prompt sections. Previously saved sessions without a custom briefing are not migrated.

### `team_add_teammates` grows only a running owned team

`team_add_teammates` requires an active team lease owned by the current main session. The team selector can be omitted when exactly one owned active team exists. New teammates can use RPC or individual Herdr panes.

A teammate definition can attach a stopped session as described below. Existing teammates continue their work. New teammates start as one ready batch unless `startIdle` is true. The result includes the complete roster as lightweight name/ID/live/active records and the whole team's statuses.

Every delivered message includes the parent's current team-status map. New participant names therefore reach existing members in ordinary messages, without a roster hook or system-prompt rewrite.

### Spawn/add can reuse a stopped conversation

Their shared optional `session` field follows `pi --session-id`: an exact ID in the team's project resumes or creates that ID. An absolute JSONL path must already exist and be valid. It can belong to another project, where Pi then runs the teammate. It conflicts with `forkContext`. Omitted model/thinking restore Pi’s settings; explicit changes use the existing stopped-session update path. Each accepted import receives the full current team briefing. Returned records include its actual identity/file and `contextRestored`. A never-materialized import keeps its requested ID on restart.

Preflight reads JSONL without Pi’s writable loader, so a refusal cannot repair a newline, migrate history or change settings. A live main lease, an unresolved earlier import, an unavailable saved project or a pending same-session reminder blocks import. Reminder selection is shared with normal restoration: latest records across all entries, not just the active branch. Completed reminders and records copied from another session do not block. A managing teammate can take only teammates that its own session started: the origin main of the team that lists the session, or else the session's own teammate breadcrumb, must name it. Its refusal reveals no foreign team metadata.

A teammate of a stopped team moves. The import claims the old team's lease as `team_resume` does, so a running team refuses with the same error, and holds it until the new team's start ends. A teammate that joined the new team then leaves the old manifest. One that could not start stays in the old team.

A short registry mutex checks and reserves the whole import batch in the destination manifest before child launch. `importPending` remains until the new briefing is accepted. When a start fails or is cancelled, main ends every new process, or closes its pane. An import that never registered then releases its reservation, and its conversation gets back the model and thinking level it had. Already-registered imports keep their attachments after a later sibling fails and recover through `team_resume`, receiving their missing initial briefing before work. If main itself dies during a start, the import stays reserved, does not expire and cannot resume or auto-reattach. Closing a Herdr pane is not proof that its process exited, the same risk that `team_resume` takes. This is not a general writer lock: callers must stop source processes, including ordinary Pi sessions or surviving panes Simple Team cannot see.

### `team_shutdown` makes the team dormant

`team_shutdown` waits for every RPC process to exit and closes every Herdr pane. It then marks the manifest dormant and releases the lease.

Shutdown preserves each Pi session and its team attachment. The parent also follows this path when its Pi session shuts down.

A dormant manifest expires 30 days after shutdown. The next registry access removes the expired manifest and lease only.

Expiration never removes or changes a Pi session JSONL file.

### `team_resume` starts all or selected stopped members

`team_resume` discovers the team through the selected project's registry entries. Its teammates start in the team's own project. Main's restart looks for its interrupted teams in every project. A team whose project folder is gone starts nobody, and main is told. It resumes all stopped members unless the caller selects teammates by name or Pi session ID.

Resume uses RPC by default. The caller must explicitly request Herdr panes.

A persisted member starts with `pi --session <stored-session-file> --thinking <saved-level>`. Pi restores the session's model. Pi records a `--thinking` flag only in a new session, so a fork keeps main's recorded level. Resume therefore passes the saved thinking level.

Selective resume creates a valid partially running team. A later resume can start the remaining stopped members.

Resumed teammates start work by default. Each restarted teammate receives one custom briefing with its existing team identity, current time, and last recorded model activity on its restored branch. Both times include a timezone. The briefing gives current team instructions precedence over earlier team assignments, then includes `resumptionPrompt` when supplied. It leaves saved common and individual definitions and previous transcript entries unchanged. A restored conversation inherits its existing tagged briefing rather than repeating those definitions.

The child reports the latest assistant response, tool result, or model-attributed summary timestamp during registration. Metadata, cache warming, and trailing user or custom inputs without recorded consumption do not count. A branch without such evidence reports no prior model activity.

With `startIdle: true`, the runtime records the briefing through `pi.sendMessage` with `triggerTurn: false`, even without new instructions. A later ordinary message starts work using that context. Already-running members receive no resume briefing.

Resume returns the complete roster, including already-live and still-stopped teammates, plus whole-team status. Only actually resumed teammates have a record, with their brief, and `contextRestored`; the others have the short row that `team_list` uses. `alreadyActiveTeammates` identifies pre-existing live teammates that have work at return time, including when `startIdle` is true.

## CLI options stay with the teammate

Use a dedicated tool input when one exists. `piCliArgs` covers options the tool API does not otherwise support. Spawn and add accept it on each teammate, as one argument per string. Resume and live update replace the saved list, keep it when omitted, or clear it with `[]`. The list lives beside `extensionPaths` in the v2 manifest and survives automatic reattachment. A manifest without it means no extra options.

Simple Team rejects `--mode`, `--print`/`-p`, `--no-session`, `--fork`, `--continue`/`-c`, `--resume`/`-r`, `--session-dir`, `--export`, `--list-models`, `--help`/`-h`, and `--version`/`-v` because they take over launch or attachment. It rejects `--api-key` because the list is saved. `--model` and `--thinking` cannot duplicate their dedicated inputs, and `--provider` cannot accompany a provider-qualified `model` input. `--session` and `--session-id` select a session only on spawn or add, and cannot accompany the `session` input. `--models` is allowed. `-e`/`--extension` values reach Pi as CLI arguments; Simple Team neither stores them in `extensionPaths` nor applies its path checks to them.

The tool guard also refuses `--no-tools`/`-nt` and checks every occurrence of `--tools`/`-t` and `--exclude-tools`/`-xt`. An allowlist must include every required team tool, and an exclusion list must not match any. Both accept Pi's `*` patterns. Modifiers use exact names and cannot remove a required tool or mix with plain entries. Managing teammates also need the team lifecycle and inspection tools. `--no-builtin-tools` is allowed because the team tools come from the extension.

## Session materialization controls resume behavior

Pi assigns an idle child a session ID and session file path before it creates the JSONL file. A user or assistant message materializes that file. Custom-only idle staging does not.

If the file exists, resume uses it. If the file once materialized but is now missing, resume fails instead of replacing conversation history.

If the teammate never materialized its provisional file, resume starts a new empty session and replaces the provisional identity. An empty restart, or a registered import whose first team briefing never arrived, stages the initial tagged briefing before the dated resume grounding.

## Recursive management stays session-scoped

An managing teammate has two roles in one Pi session. It remains a member of its parent team and acts as main for teams it creates.

```text
main session ownership
├─ Team A
│  └─ A1, an managing teammate
├─ Team B
└─ Team C

A1 session ownership
├─ Team A1.1
├─ Team A1.2
└─ Team A1.3
```

The existing private owner symbol confines all live operations to teams created through that extension runtime. This covers sends, statuses, context reports, logs, additions, and shutdowns.

Durable discovery needs an extra boundary because the registry is project-wide. In an managing teammate, `team_list` and `team_resume` filter manifests by `originMainSessionId` equal to that teammate's Pi session ID. The teammate therefore cannot discover or resume its parent team, sibling teams, or teams owned by unrelated sessions.

`team_send_message` resolves targets across the parent team and owned teams, then routes each selection through its corresponding runtime. Parent-team metadata comes from the existing `team_context` callback. `team_status` uses the parent callback when `team` is omitted and an owned team when `team` is set. `get_context_window_usage` reports the managing teammate when `targets` is omitted and inspects owned teammates when targets are set.

The capability is part of the durable member attachment and returns on resume.

When a parent stops an overseeing RPC teammate, it waits for that process to exit without a force-kill deadline. Process exit confirms that the teammate's `session_shutdown` handler stopped descendant teams and released their leases.

Main's restart brings a managing teammate's teams back too, by the same code and with the same notice. When the teammate's Pi quits or reloads, it always saves who was running, because it cannot tell who stopped it. The list is marked as a teammate's. Main starts a reattached teammate with `PI_SIMPLE_TEAM_REATTACHED=1`, and only then does the teammate reattach the teams of a marked list. Any other start as a teammate, such as `team_resume` or a reload, leaves them stopped and drops the list. Opening the teammate's conversation outside its team, such as with `pi --session`, starts nobody and leaves the list for main's restart.

Closing a Herdr pane signals the managing teammate and its background teammates at the same moment, and kills what still runs half a second later. So the list is taken before any other shutdown work, and from then on the manifest is written only with the outcome. A managing teammate that is killed first leaves an active manifest under a dead lease, which its next start treats as a crash.

## Runtime communication remains parent coordinated

The parent extension runtime owns live team state, status maps, delivery queues, and the process-local event log.

All parent-child IPC is authenticated localhost HTTP. Child tools and lifecycle events call the parent callback server. The parent sends messages and context-window queries to each child's registered delivery server.

The transport decides only how a child process starts and stops: `pi --mode rpc` plus SIGTERM, or a Herdr pane plus pane close. Herdr startup uses `pane split`, then `pane rename` and `pane run` with a safely quoted Pi command. The pane is tracked before launch so startup failures can close it. Message delivery, events, and queries are identical across transports.

Teammate messages are pushed into recipient sessions. An ordinary message starts an idle teammate's turn. The child handles interrupt deliveries itself: it aborts its active turn, waits to settle, then takes the message. `interrupt` can select all recipients or a subset using the same names and IDs as `targets`.

Message tools return `published: true`, whole-team status, and post-call instructions. `team_send_message` groups status under each selected team's name and ID. A message to main travels through a callback of its own, `send_main_message`, which is not a tool. Every running main answers it, so a teammate started from updated files also reaches a main that still runs older code. Publication does not promise completed delivery. A later failure is pushed to the original sender. If that notification also fails, it is logged without recursively generating another notification.

Kickoff, resumption instructions, and ordinary messages share the publication log and per-recipient queues. This preserves complete messages and prevents peer messages from overtaking a queued kickoff.

## Team and teammate selection follows one rule

`team-selection.ts` resolves names and IDs for messaging, context usage, logs, resume subsets, and interruption subsets. An ambiguous name reports usable IDs. Callers replace the name in the same field. Selection never grants access to another runtime's teams.

Messages, context usage, and logs share `targets`. A team selects its teammates. A teammate selects itself. In a teammate's `team_send_message`, `main` selects the main agent; selecting the team does not include it. Lists can cross permitted teams, and overlaps count once. Messaging validates the whole target list and interrupt subset before publishing anything.

`team_log` applies one global row limit across selected teams. Its opaque cursor contains the timestamp, team ID, and local sequence. This preserves pagination when different teams have the same sequence numbers. The result groups tables by team name and ID.

## The `/team` dashboard reads owner-bound live snapshots

`index.ts` registers `/team` only in the parent runtime. Its handler passes `openTeamOverview()` a source bound to that extension runtime's private owner symbol.

`ownedTeamSnapshots(owner, pulse)` is the view and data boundary. It filters the module-level team map by owner, then builds a `TeamSnapshot` with each owned team's metadata, roster, statuses, teammate facts, log, and a dossier per teammate: its brief, session ID, when it last started or stopped working, and the first log row that can be about it. Only `/team` reads dossiers; no tool result carries them. When a team has working teammates, the `working` field carries their names, based on the same `isWorking` predicate as the editor row, and the current pulse frame. Views derive the count from the names. Team Status counts the same way, through `workingTeammates`, for its terminal row only. A teammate's own Team Status gets that count, and who crashed, in the callback's `view` part, which its agent does not see. The ownership check prevents one Pi session's dashboard from exposing another session's teams.

`team-ui.ts` owns the read-only presentation layer. It defines `TeamSnapshot`, accepts only a `TeamSnapshotSource`, and never imports or changes `TeamState`. The view cannot send messages, change statuses, or reach teammate processes.

The overlay calls its snapshot source on every render. Its 500 ms timer requests regular refreshes while the overlay is open and is cleared on close. The header's working pulse uses the editor row's current frame: the editor's existing 320 ms timer already requests TUI redraws, so the overlay needs no pulse timer of its own.

With no snapshots, the command renders an empty state. One snapshot opens directly. Multiple snapshots render a picker before the dashboard: one block per team, its name and age, then a row per teammate with its status phrase and time. Each phrase starts two cells after its teammate's name, in `error` when the teammate failed or crashed, as in the Status panel, otherwise `muted`. Working teammates show the pulse in a column reserved before every teammate name, and stopped teammates' names are dim. The picker scrolls by team block, keeps the selected block whole when it fits, and formats only the visible rows; its layout is cached by team names and sizes.

The 90% overlay has one outer frame and fixed bordered regions for metadata, status, messages, and the non-message log. Region heights depend on the terminal height, not incoming data, so updates cannot move the boundaries. The dashboard itself does not scroll.

Up and Down focus Status, Messages or Log; Enter zooms the focused widget under a breadcrumb. Inside a zoom, Up and Down select rows, Page Up/Down scroll by screen, and the fullscreen TUI also accepts wheel scrolling. The newest selected row follows arrivals; an older row stays selected by log sequence. Enter expands a message as Markdown or a Log row as retained detail; a tool call has separate Input and Output sections, labeled in the Log margin, and several calls can stay open. Esc returns to the dashboard and drops all expansions. Esc on the dashboard closes the overlay. Selection keys honor the same `tui.select.*` bindings as the team picker.

The zoomed Status lists every teammate in roster order, starting at the first; a team of one opens by itself. Enter opens a teammate into labeled details in the Log's margin look, and several can stay open. Up and Down stop only at texts with more to show. The right edge shows the working pulse or the idle time, and nothing for a stopped teammate. The current call, the call counts and the last messages come from the log: they cover what it still holds, and start empty when main restarts. The dossier does not. Rows about a removed teammate of the same name don't count. A call that a killed process left open is no longer the current one once the next process starts. A message counts as received when the teammate's process has accepted it. The startup briefing never shows as a received message: its individual part is the brief, and the team's shared instructions, which it also holds, show only in Messages.

`team-zoom-status.ts` owns the zoomed Status. It reads the log once per change, and keeps all column layout in its last methods. A panel under 60 columns, which means a terminal of up to 72, takes the narrow layout: the details start at the selection bar's column, each label sits on a line of its own, and the model, context and other facts move from the teammate's row to a row of their own. `team-zoom.ts` owns the Messages and Log zoom layout and caches each open section's prepared text and current-width wrapping. `team-viewport.ts` resolves sequence-based selection and draws only the visible slice.

The status region shows at most the five most recently updated participants. It fits only whole participants, after each feed gets its own minimum height. Messages keeps a sender row, one body row, and an omission marker. Team Log keeps one row. It aligns the name, status word, and phrase columns, then right-aligns timestamps.

The message region turns `send` and `main_message` entries into message views. It chooses the newest message groups that fit and keeps those groups in chronological order. If one message exceeds its region, the view retains its outer lines around an omission marker.

The log region excludes messages and their delivery entries: `send`, `deliver`, `ack`, and `main_message`. This separation prevents message activity from duplicating the message view. The region folds all retained non-message entries, then shows the newest rows that fit in chronological order. The log's own 1000-entry retention is the only cap.

Messages and Log rows cut horizontal overflow from the middle; the Status panel cuts phrases at the end to leave room for timestamps. The overlay renders only retained prose as Markdown, with each side of a middle cut rendered separately. Fenced message code and technical Log details such as tool arguments, results, and runtime summaries stay literal. Unchanged fragments reuse the previous frame's rendering.

The dashboard shows only live teams owned by the current parent runtime. Dormant attachments become visible after `team_resume` restores them into that runtime.

## Relevant implementation entrypoints

- `index.ts`: team lifecycle tools, live state, owner-scoped dashboard snapshots, transport startup, and message delivery
- `team-ui.ts`: `/team` selection, live refresh, and bounded dashboard rendering
- `team-zoom-status.ts`: the zoomed Status and the facts it draws from the log
- `team-registry.ts`: manifests, project discovery, expiry, and leases
- `child-tools.ts`: child callbacks and teammate tools
- `shared-renderers.ts`: registers each tool and shares its renderers with Pretty Codemode, so nested calls in Code Mode draw like direct ones
- `team-briefing.ts`: tagged custom startup instructions
- `resume-message.ts`: recorded activity selection and dated resume grounding
- `model-preflight.ts`: model-pattern availability checks
- `team-selection.ts`: shared name/ID resolution and selection
- `teammate.ts`: shared teammate configuration and result records
