# Changelog

<!-- Pi shows new entries after an update: what's new for the user (improvements, fixes, breaking changes), in one to three short lines. Add yours at the top, under "## Unreleased"; the release writes the version number. -->

## Unreleased

- With [Shallow Fork](https://github.com/giladbarnea/pi-shallow-fork) loaded by main, forked teammates start with just the current context. Ask for a deep fork to keep the full history.

## 2.0.67

- Team List and `/team` dim what doesn't run, and Team List says when a team runs in another session.
- A stopped teammate that read "Dormant" or "Ended without shutting down" now reads "Stopped" or "Stopped unexpectedly".
- Team Status now counts the teammates that really work, as `/team` does.
- A failed run, and a teammate that stopped unexpectedly, now show in red.
- Resuming a teammate of a large team adds far less to your agent's context: the reply leaves out the other teammates' briefs. `team_list` with `team` still has them.
- `schedule_wake` now tells agents that a fork doesn't inherit their wakes. This comes from [Pi Wake](https://github.com/giladbarnea/pi-wake), which is included.

## 2.0.66

- The included communication skills are updated to [`soft-skills`](https://www.npmjs.com/package/soft-skills) 2.1.52. An agent that asks for a review now gives the reviewer only the task and the two commits, without hints about what to look at. The reviewer first asks whether the work could be simpler. Agents load the `peer-review` skill by themselves.

## 2.0.65

- Breaking: `send_main_message` is removed. A teammate now reaches main with `team_send_message` and the target `main`, alone or together with other teammates. Change instructions of yours that name the old tool.

## 2.0.64

- The included communication skills are updated to [`soft-skills`](https://www.npmjs.com/package/soft-skills) 2.1.51. `ai-to-leader` now asks agents to load it at the start of every session, and to write messages that are easier to skim. One small skill is new: `soft-skills` leads agents to the files that the others share.
- A left click now expands and collapses the message of a finished `wake_when` check. Ctrl+O still switches all of them. This comes from [Pi Wake](https://github.com/giladbarnea/pi-wake), which is included.

## 2.0.63

- Fixed: an update of Simple Team no longer stops running `wake_when` checks. Checks that an earlier version started can still be stopped, also by this update. This comes from [Pi Wake](https://github.com/giladbarnea/pi-wake), which is included.

## 2.0.62

- In `/team`, you can now zoom into Status. Enter opens a teammate: its current call, its last message each way, its brief and its session ID.
- The zoomed Status also shows who works and who is idle.
- Teams of other projects: pass `projectDirectory` to `team_list` and `team_resume`. Teammates keep working in their own project.
- A teammate can join another team and keep its conversation: pass its session ID or file as `session` in `team_spawn` or `team_add_teammates`, once its old team is stopped. Removed teammates, teammates of expired teams and conversations of other projects can join too.
- Fixed: when main restarts, a teammate that manages teams of its own now gets those teams back too, and is told which teammates were working.
- Fixed: Team List no longer calls teammates live after the Pi that ran their team has ended.

## 2.0.61

- Fixed: in a teammate's session, Team rows copied from main and "Team Reattached" no longer show as raw text. The same goes for messages to main when you open that session on its own.
- Fixed: a teammate that is sent a message while it reloads or updates now gets its restart notice first, and then the message.
- Inside a Code Mode row, wake calls now have their usual look, with [Pretty Codemode](https://github.com/giladbarnea/pi-pretty-codemode). This comes from [Pi Wake](https://github.com/giladbarnea/pi-wake), which is included.
