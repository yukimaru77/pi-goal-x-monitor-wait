# pi-goal-x (session goal)

Adds `/goal` to [pi](https://pi.dev). A pi session has at most one goal. While it is active, the agent keeps working on it: every run that ends normally is followed by a continuation, until an independent auditor accepts the completion or the goal is cleared.

## Commands

| Command | What it does |
| --- | --- |
| `/goal <objective>` | Set this session's goal and start working on it. An existing goal is replaced. |
| `/goal` | Show the current goal. |
| `/goal-direct <objective>` | Same as `/goal <objective>`, for launchers that use this name. |
| `/goal-clear` | Remove the goal. The agent stops continuing it. |

User messages are always taken as they are. Pressing Esc stops the current run; the goal stays active and the next message continues it.

## How it works

- The goal is stored as an entry of the pi session, with the session id. Other sessions in the same checkout, and forks of the session, do not see it.
- Every model request carries the objective at its head, so the goal survives compaction.
- The agent completes the goal with `update_goal({ status: "complete", completion_summary })`. A read-only auditor session on the same model inspects the repository and must end its report with `<approved/>`; otherwise the goal stays active and the report goes back to the agent.

## Waiting for a background command: `GOAL_WAIT`

When only a background `exec_command` session (the patched pi-codex-tools; see `exec_list`) can advance the goal, the agent ends its final reply with `GOAL_WAIT`. The first `GOAL_WAIT` only asks the agent to confirm that nothing independent can advance; a second one in a row enters the wait. Without a running background session, no wait is entered and the agent is told why.

While waiting, no continuation is sent. A user message or the session's `monitor-event` notification ends the wait; that message starts the next run, so no extra run is added. The wait survives reloading the session.

## Goals from pi-goal-x 0.32 and earlier

Older versions kept goals in `.pi/goals/active_goal_*.md`, shared by all sessions of a checkout, with states such as paused, blocked or interrupted. When a session without a new goal entry starts, it reads the goal it focused, or failing that the goal its scheduler claimed, and continues it as active (or waiting, if it was saved waiting). Completed goals and goals owned by another session are not taken over. The files are left unchanged.

## Test

```bash
npm test
```

The tests load pi's packages from the pi installation next to the running `node` (override with `PI_SDK_ROOT`).
