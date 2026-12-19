# Claude Code: notes

What tiny relies on, and what we saw. Tested with **Claude Code 2.1.353** and the Agent SDK **0.3.348** (pinned).

## How tiny runs it

- One `claude` process per turn, started by the Agent SDK's `query()`, resumed by session id (`resume`).
- Input is streamed (an async iterable of user messages), each with a `uuid`. The first is the turn's message; more
  come from `TurnInput.steering` while the turn runs.
- Every frame of a turn carries `user_message_uuids`: the messages the turn has taken in so far. A message sent
  mid-turn is shown in the transcript when a frame first lists it (`steered`), so it lands right after the step it
  came during.
- A `result` ends one Claude Code turn. If a message sent mid-turn is not in the result's `user_message_uuids` (it came
  too late), Claude Code runs it as another turn on the same input: tiny reads on, and the tiny turn ends at the result
  that has answered them all. Usage is summed; cost is Claude Code's running total.
- Streaming input keeps the CLI waiting for more, so tiny ends it (`close()`) when the turn is over.
- Slash commands (`/compact`) work as streamed messages.
- `setup: minimal`: `settingSources: ["project", "local"]` and `strictMcpConfig`. The CLI still loads its 8 built-in
  plugins and 20 skills (about 20k tokens of context, against 28k with a full user setup).

## Fixtures

`record.ts` runs two real turns on Haiku in an empty folder and writes `fixtures/*.jsonl`: each line is `{ "in": ... }`
(a user message tiny sent) or `{ "out": ... }` (an SDK message). Paths, the account, its connectors, and skill lists are
removed. The tests replay them through the whole engine (`test/steering.test.ts`), mapping the recorded uuids to the
ones the engine sends.

- `echo-turn`: a Bash call (`echo tiny-fixture`) and the answer `OK`.
- `steer-turn`: `sleep 8 && echo first`; a message sent while it runs asks for `echo second` too. One result answers
  both.
