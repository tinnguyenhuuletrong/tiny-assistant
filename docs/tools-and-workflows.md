# Tools and workflows

Two ways to add code to your assistant, both in TypeScript, both reloaded from your assistant folder as you edit:

- **A tool** is something the AI can call: look up a price, query your database, send a message.
- **A workflow** is a job you start, which drives the AI and your code through steps: each step is saved, so a crash
  or a restart resumes it; it can undo what it did, and wait days for your answer.

## Tools

A tool is a pi-durable tool. Each call runs as its own durable task, its output streams to every client, and the model
gets the result:

```ts
// assistant/tools/now.ts
import { defineTool, obj, opt, str } from "tiny-assistant/define";

export default defineTool({
	name: "now",
	description: "Current date and time in an IANA timezone",
	parameters: obj({ timezone: opt(str()) }),
	replay: "safe", // may run again if the daemon dies mid-call
	async execute(args) {
		const zone = args.timezone ?? "UTC";
		return { output: [{ type: "text", text: new Date().toLocaleString("en-GB", { timeZone: zone }) }] };
	},
});
```

A file may export one tool, several, an array, or a whole `defineExtension({ tools, sections, hooks })` (prompt
sections, `beforeTool` approval gates, and more: see the pi-durable README).

## Workflows

A workflow is code that drives the assistant through steps. Each `step()` result is checkpointed, so a run
interrupted by a crash or restart resumes after its last finished step:

```ts
// assistant/workflows/repo-review.ts
import { defineWorkflow, obj, opt, str } from "tiny-assistant/define";

export default defineWorkflow({
	name: "repo-review",
	description: "Review uncommitted changes",
	input: obj({ focus: opt(str()) }),
	async run(ctx) {
		const diff = await ctx.exec("git diff --stat", { step: "stat" }); // checkpointed shell command
		if (!diff.output.trim()) return "nothing to review";
		await ctx.log(diff.output); // shows in the transcript
		return ctx.agent(`Review the uncommitted changes. Focus: ${ctx.input.focus ?? "correctness"}`, {
			step: "review", // a normal agent turn in the session, streamed to every client
		});
	},
});
```

Run it from the web app ("Run workflow"), the TUI (`/run repo-review {"focus":"security"}`), or the API
(`POST /api/workflows/run`). Stopping the session stops the run. Agent steps run on the Tiny loop, whichever engine
your other chats use; the run dialog picks their model and thinking level.

Give a workflow `examples` so people know what to type. The web app shows them as one-tap choices above a form built
from the input schema (with each field's `description` as its hint), and `/run <name>` in the TUI offers them as a
list. The daemon checks every example against the schema when it loads the file:

```ts
examples: [
	{ label: "General review", input: {} },
	{ label: "Security pass", input: { focus: "security: injection, secrets, unsafe input handling" } },
],
```

### Rollback (sagas)

Give a step an `undo` and the run can revert itself. If a later step fails, or you press Stop, the finished steps are
undone newest first. The pattern comes from the checkout example in
[the pi-durable post](https://earendil.com/posts/pi-durable/), where a declined card refunds the cards already charged:

```ts
// assistant/workflows/checkout.ts (abridged)
for (const card of ctx.input.cards) {
	await ctx.step(`charge ${card}`, () => bank.charge(`run-${ctx.runId}-${card}`, card, share), {
		undo: (charge) => bank.refund(charge.id), // gets the step's stored result
	});
}
await ctx.step("place order", () => placeOrder());
```

- The move into the rollback is checkpointed, and so is each undo: a crash mid-rollback resumes it, and no step is
  undone twice.
- Stop while a step is running lets it finish, then undoes it too. If the daemon crashes in the middle of a step, nobody
  can know whether it took effect, so the rollback says so ("check it by hand") instead of guessing. Make external
  calls idempotent (`ctx.runId` makes a good key) and undos safe to repeat.
- To find what to undo, the rollback replays `run()` with the stored step results, so keep `run()` deterministic
  (branch on step results, not on the clock).
- `ctx.exec(command, { undo: "shell command" })` is the same for shell steps; `check: true` fails the step when the
  command exits non-zero. Build commands from input with `shellQuote()` (from `tiny-assistant/define`): text inside
  double quotes still runs `$(...)` and backticks.
  [`safe-change`](../examples/basic/workflows/safe-change.ts) uses all of this: the agent changes your project on a throwaway
  git branch, and if your tests fail the branch and everything the attempt created are removed.

Every run is drawn live in the session: steps as they start and finish, and the rollback lane when a run reverts. Here a
phone starts it, and a laptop follows.
([MP4](media/workflow-demo.mp4))

![A checkout workflow: three charges succeed, the fourth card is declined, and the charges are refunded newest first](media/workflow-demo.gif)

### Human in the loop

`ctx.ask()` stops the run until a person answers, then continues with the answer:

```ts
// assistant/workflows/expense-approval.ts (abridged)
await ctx.step("reserve budget", () => reserve(amount), { undo: (r) => release(r.id) });
const decision = await ctx.ask(`Approve ${amount} for "${description}"?`, {
	choices: ["Approve", "Reject"],
	timeoutMs: 30 * 60_000, // optional: no answer in time fails the run (and rolls back)
});
if (decision !== "Approve") throw new Error("Rejected"); // rolls back the reservation
await ctx.step("pay", () => pay(amount));
```

- The question appears in the session with its choices (or a text box). Waiting sessions get a "needs you" badge,
  and the TUI answers with `/answer`.
- While it waits, the run holds no process: it is a sleeping pi-durable task, so it can wait for days and survives
  restarts. Answering wakes it at once; finished steps return their stored results, and `ask` returns the answer.
- Stop, a rejection you turn into an error, or the timeout roll back the finished steps like any failure.
- [`release-notes`](../examples/basic/workflows/release-notes.ts) loops on it: the agent drafts, you pick Publish, Revise
  (then say what to change), or Cancel.

Below, the TUI starts `expense-approval` from one of its examples; the run waits, and the phone answers it. Both
clients show the same run the whole time. ([MP4](media/approval-sync.mp4))

![The TUI starts an expense approval, the phone approves it, and both show the run complete](media/approval-sync.gif)

`WorkflowContext`: `input`, `runId`, `sessionId`, `cwd`, `signal`, `step(name, fn, { undo })`, `agent(prompt)`,
`exec(command, { check, undo })`, `ask(question, { choices, timeoutMs })`, `log(text)`.

Extra instructions for every session go in `assistant/SYSTEM.md`; a project's own `AGENTS.md` or `CLAUDE.md` is
picked up automatically when a session works in that folder.

### Schedules

`schedule` runs a workflow on its own, at times given as cron in the daemon's local time:

```ts
export default defineWorkflow({
	name: "daily-brief",
	// ...
	schedule: "0 8 * * 1-5", // 8:00 every weekday
	// or with the input and the project to run in (its name or folder in tiny):
	// schedule: { cron: "0 8 * * 1-5", input: { since: "1 day ago" }, project: "my-app" },
});
```

Each scheduled run is an ordinary run in a new session (`⚙ daily-brief`), so it shows up in every client. A run missed
while the computer slept or tiny was down runs once when it is back, not once per missed time. The run dialog and
`/run` show each schedule and its next time. A schedule that does not parse, or whose input does not match, is
ignored with a warning in the daemon's log, and the workflow still runs by hand.

### Bundled examples

| Workflow                                                              | What it shows                                                         |
| --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [`repo-review`](../examples/basic/workflows/repo-review.ts)           | `exec` and `agent` steps: review uncommitted changes                  |
| [`daily-brief`](../examples/basic/workflows/daily-brief.ts)           | gather facts with steps, let the agent write the summary              |
| [`checkout`](../examples/basic/workflows/checkout.ts)                 | rollback: a declined card refunds the cards already charged           |
| [`safe-change`](../examples/basic/workflows/safe-change.ts)           | `exec` with `undo` and `check`: change code on a throwaway git branch |
| [`expense-approval`](../examples/basic/workflows/expense-approval.ts) | `ask` with choices and a timeout, no model needed                     |
| [`release-notes`](../examples/basic/workflows/release-notes.ts)       | a review loop: draft, ask, revise, publish                            |
