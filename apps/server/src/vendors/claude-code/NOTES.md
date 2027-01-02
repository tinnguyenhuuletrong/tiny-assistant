# Claude Code: notes

What tiny relies on, and what we saw. Recorded with **Claude Code 2.1.353**, checked with **2.1.358**. `wire.ts` has the
types, `cli.ts` the process; both follow the Claude Agent SDK, which tiny used until 0.3.358.

## How tiny runs it

- One `claude` process per chat, kept open between turns (`session.ts`, `../live.ts`), started by
  `cli.ts`. A new one resumes by session id (`resume`). Before that
  tiny waits until the old one is gone: it writes the session and its cost as it ends.
- Resuming on every message, as tiny did before, lost what the CLI left running (background commands, wakeups,
  schedules, the folder of its last `cd`), and the first `result` after a resume was sometimes one of its own.
- Every turn begins with `system init`. One without a message of tiny's is Claude Code's own (a background command
  ended, a wakeup came due): tiny runs a `selfStarted` turn for it.
- `interrupt` ends the turn and keeps background work. Messages it still has queued would run next, so tiny interrupts
  until `still_queued` is empty.
- Killed outright (`kill -9`), tiny ends no CLI: an idle `claude` goes at once, one with background work about 30 s
  later. Each is noted in `<dataDir>/running/` while it runs, and the next tiny ends what is left (`../leftovers.ts`).
- Live changes: `setModel`, `applyFlagSettings({ effortLevel })`, `setMcpServers`. Giving a server of the same name again
  keeps its old tools, so tiny sends none first, then the new set. Folder, Chrome, and project files need a new process.
- Background work comes from `background_tasks_changed`, the full list each time; schedules from the Stop hook's
  `session_crons`. How each task goes comes as `task_started`, `task_progress`, and `task_notification`, also for a
  subagent the turn waits for and for plain foreground commands (`work.ts` leaves the latter out).
- A subagent's messages carry `parent_tool_use_id`, the id of the call that started it: its tool calls and results, no
  text (that needs `forwardSubagentText`). Of a subagent that it starts itself only the `task_*` frames come, not its
  messages (seen with 2.1.358).
- The result of a subagent's call wraps its report in notes for the model ("[Subagent hand-back]", `agentId`, usage).
  `summary` of its `task_notification` is the same report without them, not shortened.
- `stopTask` (the control request `stop_task` with `task_id`) ends one subagent or command, in the background or not,
  with a `task_notification` of status `stopped`. A last rejected tool result of it may still follow.
- Questions come through `canUseTool`: `AskUserQuestion` (the answers by question text), `ExitPlanMode`, and steps the
  permission mode does not allow.
- A session that is gone: a `result` with the error "No conversation found", or the process ends saying so.
- Input is streamed (an async iterable of user messages), each with a `uuid`. The first is the turn's message; more
  come from `TurnInput.steering` while the turn runs.
- Every frame of a turn carries `user_message_uuids`: the messages the turn has taken in so far. A message sent
  mid-turn is shown in the transcript when a frame first lists it (`steered`), so it lands right after the step it
  came during.
- A `result` ends one Claude Code turn. If a message sent mid-turn is not in the result's `user_message_uuids` (it came
  too late), Claude Code runs it as another turn on the same input: tiny reads on, and the tiny turn ends at the result
  that has answered them all. Usage is summed; cost is Claude Code's running total.
- Ended in the middle of a turn and resumed, Claude Code still has the turn. SIGTERM or SIGKILL: the cut-off call has a
  result that says so ("This command was cut off", or that its outcome is unknown), and Claude goes on with the next
  message. After an `interrupt` the result says that the user rejected the call, so tiny sends none when it stops
  (`Engine.stopping`), and starts `claude` out of reach of the terminal's Ctrl+C, which does the same. `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` is not used: it dropped the cut-off call, and the command
  ran twice.
- Slash commands (`/compact`) work as streamed messages.
- `setup: minimal`: `settingSources: ["project", "local"]` and `strictMcpConfig`. The CLI still loads its 8 built-in
  plugins and 20 skills (about 20k tokens of context, against 28k with a full user setup).

## Fixtures

`record.ts` runs two real turns on Haiku in an empty folder and writes `fixtures/*.jsonl`: each line is `{ "in": ... }`
(a user message tiny sent) or `{ "out": ... }` (a message of Claude Code). Paths, the account, its connectors, and skill lists are
removed. The tests replay them through the whole engine (`test/steering.test.ts`), mapping the recorded uuids to the
ones the engine sends.

- `echo-turn`: a Bash call (`echo tiny-fixture`) and the answer `OK`.
- `steer-turn`: `sleep 8 && echo first`; a message sent while it runs asks for `echo second` too. One result answers
  both.
