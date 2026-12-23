---
last_updated: 2026-12-07T18-00
---

# Development

This is a Pi extension. Read ~/.pi/AGENTS.md to study Pi.
Read all the root docs. Understand the developer’s request. Then dispatch a Luna (or similarly "flash"-level model) with thinking=high to retrieve a list of all the Pi docs relevant to this extension’s architecture and user’s request. 

## CICD

This extension is published to npm automatically on push to main. If the repository version matches npm, the workflow advances one patch. An explicitly higher version is preserved. An older version fails before publication. Version-specific release notes live in `releases/<version>.md`. Pi.dev references the npm package.

The publish jobs run `npm ci` first so the npm tarball bundles `soft-skills` and Pi Wake. Run `npm ci` before path-loading this checkout.

## Product design

**> Everything comes down to design, user experience, empowering the user with actual productivity added value, and instilling trust as they use the extension more.** Every development, product and design decision has to be justified by that touchstone.

The extension has gained mild popularity recently with a few thousand monthly downloads, so keep commits and user-facing vectors high quality. User-facing vectors, in no particular order, are (i’m basically breaking down what “product design” means to this project):
- the packaged docs
- TUI-rendered design. well-designed here means information hierarchy, progressive disclosure, transparency and a feeling of control, visual beauty, all while not generating cognitive load — quiet the opposite (*relieving* cognitive pressure).
- usability and UX. no learning curve, "just works", delightful. this is driven by a combination of making the main agent responsible for doing all the team actions (happy path does not give the user any commands or buttons to do that), and the packaged ai-to-delegated and ai-to-leader skills which teach all the AI’s involved to communicate effectively, which is the only way to unleash the power of the underlying architecture and inherent advantage of a live team over, say, parallel siloed sub-agents.
- the psychological relief of users when they realize they can let go of the petty tiny details they otherwise need to watch, manage and tweak. these details users wish they could forget about are implementation details, actual code, finding bugs manually (or the anxiety of not knowing whether there are bugs their AI agent missed and signed off the work as having "no bugs"), fixing bugs manually (or the anxiety of not trusting their AI agent to successfully fix the bugs). the things in this project that drive this psychological relief is a combination of lifting the user one level up in the delegation hierarchy + gaining the user’s trust that they actually can sit back and relax because the prompts (skills) + very nature of a real-time internally communicating team + the agent-facing tool design actually work and deliver what they promise, consistently.

### Keep related tools predictable

Design the tool API as one cohesive interface. Related operations should share names, parameter shapes, defaults, behavior, and result structures wherever their purposes align. A caller who knows one operation should not need to relearn shared concepts for another. Differences must serve the operation's purpose, not its implementation.

See [API review feedback](thoughts/26-09-13-team-tool-api/feedback.md) and [shared API rules](thoughts/26-09-13-team-tool-api/revision-playbook.md) for earlier reasoning about API consistency.

### Hold every view to the same bar

At every point and view, we consistently ensure that:
1. All the relevant and helpful information about the entities in view is available
2. But not any information beyond relevant and helpful
3. Usability is great: it's intuitive to use and extract the added value it offers
4. It's beautiful: the visual, content and information design is thought-of, balanced and precise
5. Meta-item: items 1–4 are done well AND in a way that's unsurprising to a user that has used and viewed other states of the extension (consistency for least-surprise)

## Testing

Reproduce / baseline tests run first thing.

**Automatic testing:**
We do high quality TDD. Load related skills.
Not everything can be tested programmatically, though. We lean on manual tests for that reason.

Run `bun test` or `npm test` for the default suite. The parent repository's Pi compatibility automation discovers `npm test`. The suite uses a fresh Pi agent directory and removes it on exit.

Opt-in real-Pi checks require `HOME` and `PI_CODING_AGENT_DIR` set to the same explicit sandbox, as shown below. The lifecycle and idle-context checks use local model endpoints. The small RPC connectivity check uses `openai-codex/gpt-5.6-luna` with low thinking and needs credentials provisioned inside that sandbox.

Never let tests inherit live `PI_SIMPLE_TEAM_*` routing or credentials. The settlement regression uses Pi 1.10.0 or newer with local model responses and no discovered extensions:

```sh
sandbox=$(mktemp -d)
env -i PATH="$PATH" HOME="$sandbox" PI_CODING_AGENT_DIR="$sandbox" PI_SIMPLE_TEAM_TEST_REAL_PI=1 bun test test/settlement.test.ts
rm -rf "$sandbox"
```

It covers cancellation, retries, provider failure, interruption, queued delivery, and append-only resume through the real child callback and parent log. `test/herdr-pane-ends.test.ts` runs a real interactive Pi in a private pseudo-terminal through the Herdr launch path, without a Herdr server. It needs the macOS `script` command and is skipped elsewhere. Startup checks assert tagged common and individual instructions in actual first model requests for spawn, add, forks, and idle staging.

For this API, verify the readiness barrier, `startIdle` on spawn/resume/add, and `resumptionPrompt` without saved-definition or transcript rewrites. Verify that deferred delivery errors reach the sender, and that explicit team-wide Herdr settings override individual choices. The Herdr fixture must match the installed `pane split` / `pane run` contract.

Verify that every teammate selector accepts a name or Pi session ID without changing the call shape. Test two same-named teammates across teams, overlapping targets, invalid interruption subsets, and cross-team log pagination. Lifecycle results must include the complete roster. Idle/no-op resume must report existing and queued work accurately, independently of status prose.

The registrations in `index.ts` and `child-tools.ts` define the tool API. Check the description, promptSnippet, parameter descriptions, and success instructions for all three roles when changing a tool.

**Manual (behavior) testing:**
Launch Pi in a tmux session and prompt the main agent as your use-case requires.

Basic sanity flow — use it as a skeleton for testing the behavior you want.
1. Use cheap & competent models with `high` thinking levels. As of Aug 2026, an example is gpt-5.6-luna. Peek at `jq '{defaultModel, defaultThinkingLevel, enabledModels}' ~/.pi/agent/settings.json` to get user’s favorite model IDs.
2. In tmux: `/abs/path/to/pi --model <fullmodelid> --thinking high --no-extensions --extension /abs/path/to/here/`
3. Central levers should pass sanity from both main and teammate’s sides:
   3.a. Tell main to output “hello”.
   3.b. Tell it to spawn a team of two <cheap&competent model>, with the parameters you want to test. Tell it to use the various team tools, talk with its teammates, tell the teammates to do the same (use team tools, talk among, talk back). Both main and team should do no-op filesystem CRUDs and bash runs. Just for a little while — we only want to press each button once to know that things work fine.
   3.c. You watch that tmux for errors or crashes.

### Recursive team flow

1. Spawn a team with one normal teammate and one teammate with `canManageOwnTeams: true`.
2. Verify the normal teammate has only parent-team member tools and the wake tools.
3. Ask the managing teammate to create a child team with at least one live teammate.
4. Verify it can send messages, read statuses and logs, inspect context use, add a teammate, and stop its child team.
5. Create a dormant parent or sibling team in the same project.
6. Verify the managing teammate cannot list, resume, message, inspect, add to, or stop that foreign team.
7. Stop the parent team while the child team runs. Verify the child process exits, its manifest becomes dormant, and its lease becomes unclaimed.
8. Resume the managing teammate. Verify `canManageOwnTeams` and access to its own dormant teams return.

### `/team` dashboard flow

1. Run `/team` before any team exists. Verify the 90% overlay shows the empty state and closes with Esc.
2. Spawn one team with active teammates. Have them update statuses, exchange messages, and produce enough non-message events to fill the dashboard.
3. Run `/team` again. Verify it skips team selection and opens the only team directly.
4. Keep the dashboard open while the team works. Verify the snapshot refreshes without reopening, and no bordered region moves.
5. Verify the outer border and fixed status, message, and log widgets. Confirm the newest fitting messages and log entries remain chronological.
6. Use long names, status phrases, messages, and log entries. Verify middle truncation, aligned status columns, and right-aligned timestamps.
7. Press scrolling keys and resize the terminal. Verify the regions never scroll, jump, or exceed the overlay bounds.
8. Press Up and Down. Verify the focus marker moves only between the status, message and log widgets and no region moves.
9. Press Enter on each widget. Verify it expands under the team header, shows older content than the dashboard, and keeps refreshing live.
10. In the zoomed status, open two teammates with Enter. Verify the right edge shows the pulse while a teammate works and its idle time after, and that Down stops at a long brief, which Enter shows whole. With a team of one, verify that its teammate is already open.
11. In the zoomed log, select a tool call with Up/Down and press Enter, then open a second call the same way. Verify both stay open with their input and output, and Enter on one call's header collapses only that call.
12. Press Esc in a zoomed widget. Verify it returns to the dashboard. Press Esc again and verify the overlay closes.
13. Spawn a second team and reopen `/team`. Verify the picker lists both teams with each teammate's status, pulses before working teammates only, and opens the selected dashboard.
