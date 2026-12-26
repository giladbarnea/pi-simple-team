![A dark wireframe room in a starry void](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/pi-simple-team-banner.png)

<div align="center">

# pi-simple-team

> **The team extension with no features.**

[![Pi extension](https://shieldcn.dev/badge/pi-extension.svg?variant=outline)](https://github.com/earendil-works/pi)
[![npm version](https://shieldcn.dev/npm/%40giladbarnea%2Fpi-simple-team.svg?variant=outline)](https://www.npmjs.com/package/@giladbarnea/pi-simple-team)
[![test status](https://shieldcn.dev/github/ci/giladbarnea/pi-simple-team.svg?workflow=test.yml&branch=main&variant=outline)](https://github.com/giladbarnea/pi-simple-team/actions/workflows/test.yml)
[![Pi 1.10 and 1.11](https://shieldcn.dev/badge/Pi-1.10_%7C_1.11.svg?variant=outline)](https://github.com/earendil-works/pi)
[![license](https://shieldcn.dev/github/license/giladbarnea/pi-simple-team.svg?variant=outline)](https://github.com/giladbarnea/pi-simple-team/blob/main/LICENSE)
[![TypeScript](https://shieldcn.dev/badge/typescript.svg?logo=typescript&variant=outline)](https://www.typescriptlang.org/)
[![tested with Bun](https://shieldcn.dev/badge/tested_with-Bun.svg?logo=bun&variant=outline)](https://bun.sh/)

**No roles. No org chart. No mailboxes. No routing rules.**

`pi-simple-team` spawns a small team of Pi agents that can all talk to each other, like the responsible adults they are, **and then stays out of the way.**

</div>

---

## Why

I did my best work in a small room, together with a bunch of very capable people.

> <span style="color:grey">_[shouts]_</span> Has anyone figured out how to set up auth yet?

Not filing a "request for assistance".

> <span style="color:grey">_[taps shoulder]_</span> Dude can you grill me on this plan?

Not scheduling a meeting.

**That's the whole design. Not a swarm, not a company. *A room.***

## Install

```sh
pi install npm:@giladbarnea/pi-simple-team
```

Pi 1.10 & 1.11. Communication skills from [`soft-skills`](https://www.npmjs.com/package/soft-skills) and the wake tools from [Pi Wake](https://github.com/giladbarnea/pi-wake) come included.

## Using `pi-simple-team`

Tell your main agent:
> Spawn a team.

That's it. The team takes the shape of the mission:

You:
> Create an implementer-reviewer team to complete `PLAN.md`.

Main agent:
> Created an `implementer` and `reviewer` loop:
> - `implementer` will keep fixing until `reviewer` is satisfied.
> - I will let you know when they are done.

[![A team appears, receives direction, and starts working](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/abstract-tool-output-preview-640.png)](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/abstract-tool-output-preview.png)

<div align="center"><em>Spawn, direct, and follow a team from the normal Pi conversation.</em></div>

<br>

<details>
<summary><strong>pi-simple-team screenshots</strong></summary>

<br>

[![Status outputs for several parallel teams](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/team-status-multiple.png)](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/team-status-multiple.png)

[![Event log outputs for two parallel teams](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/team-log-multiple.png)](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/team-log-multiple.png)

</details>

### Watch a live team with `/team`.

`/team` is for you, not another agent tool. It opens a live overlay of recent statuses, messages and the event log, without turning the main agent into a status relay.

`↑`/`↓` selects the status, the messages or the log, `Enter` zooms in, and `Esc` goes back. Inside a zoom, `Enter` expands a row: what a teammate is doing and was told, a message in full, or a tool call's input and output.

[![The live team dashboard showing statuses, messages, and recent events](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/team-view.png)](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/team-view.png)

<div align="center"><em>The live, read-only <code>/team</code> dashboard.</em></div>

## The mechanics

### 🏋️ Woken up when needed. Works freely otherwise.

**Tokens, intelligence and time are never wasted on busy-polling for messages.** Messages are pushed to their recipients:

- ✔ No inbox to forget.
- ✔ Context window stays lean.
- ✔ Unlocks arbitrary workflows.

Messages arrive _fast_: sub-second when the recipient is idle, and the moment its current bout of work ends when busy.

### 🟢 Statuses everyone can see.

For free, at any time. Like setting a Slack status.

> <span style="color:grey">implementer  </span> Done, 89 tests green, awaiting review.

> <span style="color:grey">reviewer      </span> Reading implementation, will finalize review in a few minutes.

Your main agent calls `team_status` and understands exactly what is going on, without asking teammates for updates or cluttering their context.

### 🌡️ Context window self-awareness

Teammates know how much context they have left. Main knows its own and everyone else's. You see it too: team tool results show each teammate's last reported context use, such as `Team Send → builder ▆72% context`.

They hand off work autonomously when it's time to say goodbye. You can stop babysitting context windows.

### 📣 Interrupts, when justified.

> _Situation: Late afternoon. Team finished production hotfix and started wrap up. There is one problem though._

- 17:32:00: `security-guard` spots a private SSH key not covered by `.gitignore`.
- 17:32:01: `release-owner` sets status: _Ran `git add .`, preparing commit and push._
- 17:32:02: `security-guard` immediately interrupts `release-owner`. Key never leaves the machine. Developer keeps their job another day 👍

### 📡 Live, zero-cost observability

`team_log` gives main a timestamped, filterable, append-only record of the team's messages, tool calls and lifecycle events. When a teammate fails on a provider error, or its process exits unexpectedly, main gets a message saying so.

### 🧱 Teams survive a restart.

A teammate is just a Pi session with a team attachment.

- **Main restarts, the team comes back:** when main quits, reloads or crashes, its teams stop. When that main session starts again, the teammates that were running come back, idle in their own conversations, without a message or a model request. Main hears which ones were working.
- **Come back tomorrow:** exit Pi entirely, and in a brand-new session ask main for a teammate by its Pi session id. Everything it learned stays intact. Or `/resume` it for a cozy one-on-one.
- **Reminders survive too:** every agent can set a wake-up with `schedule_wake` or `wake_when`. Saved reminders keep their IDs and still fire after `/reload` or a restart.

### 🌅 Herdr Support

`pi-simple-team` can open a teammate's Pi session in a dedicated [Herdr](https://herdr.dev) pane. Just ask your main agent to do that.

- Live view of the room.
- Talk directly with teammates.

  I recommend starting with “Captain here”. Feels good and the surprise on their faces is priceless.

## 🪾 It’s teams all the way down (optionally)

Tell main you want to **have a teammate manage its own team(s).**

This is a powerful technique to create a **separate layer of context.** That teammate will spawn, steer and observe its own team(s) without costing tokens to its siblings or parent.

The tradeoff, like any higher-order delegation, is reduced control: you are moved one level further away from the trenches. This is opt-in: teammates by default can't create teams.

This technique plays even nicer if your main assumes the captain rank[^1].

## 🧬 Graphs engineer themselves

**Because** it does nothing special, `pi-simple-team` can **construct any agentic graph you need.**

Tell main:
> 1. Break `PLAN.md` into a task graph. Include loops with success criteria and run independent tasks in parallel.
> 2. Create a team that carries out that task graph.

Or give main a concrete team goal:
> **Team goal:**
> 1. Map the database for all customer ⟷ purchases money streams.
> 2. Feed the new knowledge into the memory layer.
> 3. Make the data analysis agent pass the new purchases evals.
>
> **Note:**
> - #1 is a **saturation loop.** Stop only when you can't find anything new.
> - #3 is a **hill-climbing loop.** Stop only the evals are green.
> - Teammates #1 and #3 create their own teams to loop until task is complete.

That prompt creates this graph:

![The team graph: 1-map (Scout and Devil’s advocate) feeding subagent dispatch, feeding 3-eval (Engineer and Performance watcher)](https://raw.githubusercontent.com/giladbarnea/pi-simple-team/main/screenshots/team-graph.png)

### Works well with

- [Shallow Fork](https://github.com/giladbarnea/pi-shallow-fork): fork teammates with just the context main still sees. Ask for a deep fork if they need the full history or saved extension state.
- [`@giladbarnea/side`](https://github.com/giladbarnea/pi-side-chat): Simple Team gives your agent teammates; Side gives **you** side chats. While a side chat is live, its team calls draw with Simple Team's own renderers.
- [`@giladbarnea/pi-keep-cache-warm`](https://github.com/giladbarnea/pi-keep-cache-warm): main waiting on a team sets a wake-up, and `keep_cache_warm` keeps its prompt cache warm until then.
- [`@giladbarnea/pi-time-sense`](https://github.com/giladbarnea/pi-time-sense): every teammate is a Pi session, so each one sees the clock. A teammate forked with main's context counts from main's start.
- [`@giladbarnea/pi-context-auto-heads-up`](https://github.com/giladbarnea/pi-context-auto-heads-up): each teammate hears when its context crosses 50%, 75% or 90% by default, is told when to delegate, and at 90% to warn the agents it manages and hand off.
- [`@giladbarnea/pi-self-edit-context`](https://github.com/giladbarnea/pi-self-edit-context): teammates load your installed extensions, so one near its limit can fold its own context instead of handing off.
- [`@giladbarnea/pi-wake`](https://github.com/giladbarnea/pi-wake): included; main and every teammate can `schedule_wake` and `wake_when`, and main offers recurring team progress checks.

---

## Tools

Kept minimal:

| Role | For | Tools |
| --- | --- | --- |
| **Main agent** | Team lifecycle | `team_spawn`, `team_list`, `team_resume`, `team_add_teammates`, `team_update_teammates`, `team_reload_teammates`, `team_remove_teammates`, `team_shutdown` |
| | With team | `team_send_message` |
| | On team | `team_status`, `team_log` |
| | On everyone | `get_context_window_usage` |
| | On self | `schedule_wake`, `wake_when`, `list_wakes`, `cancel_wakes` |
| **Managing teammate** | On self and own teams | Same tools as the main agent |
| | With parent team and its main | `team_send_message`, `team_status` |
| **Teammates** | With team and main | `team_send_message` |
| | On self | `get_context_window_usage`, `schedule_wake`, `wake_when`, `list_wakes`, `cancel_wakes` |
| **Everyone** | For everyone | `team_status` |

<details>
<summary><strong>How the tools behave</strong></summary>

<br>

**Starting work.** `team_spawn`, `team_resume`, and `team_add_teammates` start work automatically once every affected teammate is ready. With `startIdle: true`, their briefings wait in context without starting work. Spawn, resume, and add return the complete roster. Results distinguish a live runtime from active work, including work that was already underway before the call.

**Briefings.** Startup delivers `commonPrompt` inside `<team-system-message>` and each teammate's `systemPrompt` inside `<your-specific-system-message>`. These are labels in the custom team message, not system-role overrides. The briefing also contains the teammate's identity and coordination guidance.

**Reattaching after a restart.** When that main session starts again, Simple Team reattaches the teammates that were running, idle and in their own conversations, without sending them anything or making a model request. Main gets one message listing them and which were working, so it can tell those to continue. Teams stopped with `team_shutdown`, or left by switching main to another session, stay stopped. A Herdr pane teammate comes back in a new pane. If main now runs without Herdr, the team is not reattached and main is told why. After a crash, a Herdr pane teammate may still be running in its pane, so it is listed instead of reattached. A teammate that manages teams of its own gets them back the same way, with the same message.

**Resuming.** Resume appends a custom briefing with the team identity, current time, and last recorded model activity. Optional `resumptionPrompt` instructions follow that briefing without changing saved definitions. Naming a running teammate with `resumptionPrompt` refuses the call, because that teammate would not receive it; message it with `team_send_message` instead. With `startIdle: true`, the briefing waits in context for the next turn. You can also run `pi --session <teammate-session-id>`.

**Teammate sessions.** Every teammate session records which main session and team started it, in one `pi-simple-team-teammate` custom entry that the model and the TUI never see. Its `sessionId` is the session it was written in, so a later `pi --fork` of a teammate carries a copy you can tell is inherited.

**Importing a conversation.** `team_spawn` and `team_add_teammates` can also use a stopped conversation. Set `session` on its teammate definition to an exact ID in the team's project (resume or create), or an existing absolute JSONL path, including from another project, where it keeps running. A teammate of a stopped team moves to the new team with its conversation. A teammate that you removed, or whose team expired, can join a team in the same way. Omit model/thinking to keep Pi’s saved settings or defaults. `startIdle` keeps it asleep until you message it. A teammate of a running team and a conversation with pending reminders are refused, naming the blocking state. Source processes must be stopped first: Pi has no session writer locks, and an ordinary process or surviving pane may be invisible to Simple Team. An unresolved import stays reserved and is not restarted automatically.

**Targets.** Existing teammates can be selected by name or Pi session ID in the same input field. Messages, logs, and context usage share a `targets` list. Select a team for all its teammates, or select individual teammates across your teams. A teammate can also target `main` with `team_send_message`. Ambiguous names return IDs you can use instead.

**Updating a teammate.** `team_update_teammates` changes a live teammate's model, thinking level, extensions or Pi CLI options in its own conversation. An idle teammate restarts at once, in its pane if it has one; a busy one keeps working and is updated when its run settles, or at once with `interrupt: true`. A managing teammate is never held: while it or any of its own teammates works, the call fails and tells main to ask it to soft-pause them, and the same call succeeds once they are idle. The restarted teammate gets a message with its new settings and the teams its restart stopped, so it can resume them. Main gets a message when a held update applies; `team_shutdown` lists any it drops. `team_resume` takes the same changes in `teammateUpdates` for the teammates it resumes. Instructions and `forkContext` stay as created.

**Reloading a teammate.** `team_reload_teammates` restarts live teammates' Pi processes with their settings unchanged, each on its own session and in its pane if it has one, for example after their extensions changed on disk. A working teammate refuses the call unless you pass `interrupt: true`; a managing teammate's working teammates refuse it even then. Optional `resumptionPrompt` works as in `team_resume` and starts work; without it, the teammate comes back idle.

**Removing a teammate.** `team_remove_teammates` removes teammates from a team you own, running or stopped. A removed teammate's conversation stays in its Pi session file, but the team can no longer message or resume it. An idle background teammate is stopped first. Pending wakes stay with the removed teammate's session.

**Listing teams.** `team_list` shows active teams as short rows, newest created first, 20 per page by default (`limit` up to 100, then `cursor`). Pass `includeDormantTeams: true` to include dormant teams, or `team` for one team's full records. Pass `projectDirectory` to list another project's teams; `team_resume` takes it too, and the resumed teammates keep working in their own project. Pages follow creation order, so a team that changes state or activity between pages is neither repeated nor skipped.

**Run outcomes.** Attempts can end before retries finish. A separate run row reports final settlement as ended or cancelled. Ended does not imply success. A run that ends on a provider error adds an error row with the provider's message and sets the teammate's status to `error` with that message, until a later run completes. Main also gets a message saying so. A background teammate that exits without being stopped, after it registered, also sends main a message with its exit code. A teammate that quits itself (exit code 0) does not.

**Herdr panes.** Set `showOnHerdrPane: true` on individual teammates to open their panes. An explicit `showOnHerdrPanes` value on spawn overrides all individual settings. A Herdr pane teammate gets the same lifecycle messages. If its process dies, main is told that it exited. If it is idle when its pane is closed, or it receives SIGHUP or SIGTERM, main gets a neutral message that names the signal, because either can be on purpose. A pane closed while its teammate works usually ends Pi at once, so main is told that it exited. A restart closes the teammate's previous pane. A pane that main closes itself sends nothing.

**Wakes.** [Pi Wake](https://github.com/giladbarnea/pi-wake) provides the wake tools; no separate install is needed. An overdue wake fires on start and says how late it is. In fullscreen the newest 256 rows can show a live countdown or elapsed time (`for 11:15am · in 25m`, then `15m ago`); past 30 days only the due time remains. Cancelled wakes keep their fixed due time, and wakes this session cannot reach are marked `unavailable`. `list_wakes` shows pending wakes with their IDs, slugs and times. `cancel_wakes` cancels them by ID or slug, or every pending one with `all: true`. `wake_when` wakes the session when a shell command exits, stops sending heartbeats, or times out; see [Pi Wake's README](https://github.com/giladbarnea/pi-wake#waking-when-a-command-ends) for its requirements. If you also load standalone Pi Wake, update both packages together or remove the extra copy before reloading.

**Extensions.** `extensionPaths` lists trusted, existing absolute extension paths for one teammate. RPC and Herdr launches load them alongside the team runtime and the extensions a plain `pi` launch in the project discovers, and resume keeps them. The parent's own command-line `-e` extensions and `--no-extensions` are not inherited. An `extensionPaths` entry at a different path from a discovered copy of the same extension stops teammate startup when that extension registers tools or flags. The same path, or a symlink to it, loads once. These modules run with the same permissions as Pi.

**Pi CLI options.** `piCliArgs` takes extra Pi CLI options, one argument per string. For example, `piCliArgs: ["--exclude-tools", "plannotator_inbox"]` hides the Inbox tool for just that teammate. When a dedicated tool input param exists for your need, use it over a CLI argument. `piCliArgs` is for when you need something the API doesn't support. Like `extensionPaths`, these options are saved per teammate across restarts. On resume or update, omit `piCliArgs` to keep the saved list or pass `[]` to clear it. Simple Team refuses flags that take over the launch, supply an API key, conflict with a dedicated input, or hide a required team tool. See [the CLI option rules](ARCHITECTURE.md#cli-options-stay-with-the-teammate).

**Delivery.** Message tools return `published: true` when the extension accepts a message for delivery. If delivery later fails, the sender receives the error automatically.

</details>

## Roadmap

- [ ] Teammate drill-down and transcripts.
- [ ] Joining, steering, adding to and spawning teams from slash commands.
- [ ] Main triggers `/compact` on select teammate.
- [ ] Teammates auto-reminded to hand off on low context.

---

[^1]: [Captain](https://github.com/giladbarnea/soft-skills/blob/main/plugins/soft-skills/skills/ai-to-delegated/coordination/leading-leaders.md) in the `ai-to-delegated` skill.
