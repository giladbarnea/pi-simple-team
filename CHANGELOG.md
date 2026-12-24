# Changelog

<!-- Pi shows new entries after an update: what's new for the user (improvements, fixes, breaking changes), in one to three short lines. Add yours at the top, under "## Unreleased"; the release writes the version number. -->

## Unreleased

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
