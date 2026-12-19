import { closeSync, constants, lstatSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineWorkflow, int, obj, opt, shellQuote, str } from "tiny-assistant/define";

/**
 * A review loop with a person in it: the agent drafts release notes from the git history, then asks you to publish,
 * revise, or cancel. "Revise" asks what to change and drafts again (up to `maxRevisions`). "Publish" writes
 * RELEASE_NOTES.md; if anything after that fails, or you press Stop, the file is removed again.
 */
export default defineWorkflow({
	name: "release-notes",
	description: "Draft release notes with the agent, review them, revise until you publish",
	input: obj({
		since: opt(str({ description: "git ref or date to start from, default the latest tag (or 2 weeks ago)" })),
		maxRevisions: opt(int({ description: "How many revision rounds to allow, default 3" })),
	}),
	examples: [
		{ label: "Since the last tag", input: {} },
		{ label: "Last week", input: { since: "1 week ago" } },
	],
	async run(ctx) {
		if (!ctx.cwd) throw new Error("Run release-notes in a project: it reads the project's git history.");
		let range: string;
		if (ctx.input.since) range = `--since=${shellQuote(ctx.input.since)}`;
		else {
			const tag = await ctx.exec("git describe --tags --abbrev=0", { step: "latest tag" });
			const latest = tag.exitCode === 0 ? tag.output.trim() : "";
			range = latest ? `${shellQuote(latest)}..HEAD` : `--since=${shellQuote("2 weeks ago")}`;
		}
		// pipefail: a failing `git log` fails the step instead of passing its error text on as "commits".
		const history = await ctx.exec(`set -o pipefail; git log ${range} --no-merges --pretty='- %s (%h)' | head -80`, {
			step: "collect commits",
			check: true,
		});
		if (!history.output.trim()) return "No commits to write notes about.";

		let draft = await ctx.agent(
			`Write concise release notes in Markdown from these commits. Group them under "Features", "Fixes", and "Other" (skip empty groups). Reply with the notes only.\n\n${history.output}`,
			{ step: "draft" },
		);
		const rounds = ctx.input.maxRevisions ?? 3;
		for (let round = 1; ; round++) {
			const choices = round <= rounds ? ["Publish", "Revise", "Cancel"] : ["Publish", "Cancel"];
			const decision = await ctx.ask("Publish these release notes? (the draft is above)", {
				key: `review-${round}`,
				choices,
			});
			if (decision === "Cancel") throw new Error("Cancelled during review");
			if (decision === "Publish") break;
			const feedback = await ctx.ask("What should change?", {
				key: `feedback-${round}`,
				placeholder: "e.g. shorter, mention the new sync feature first",
			});
			draft = await ctx.agent(`Revise the release notes: ${feedback}\n\nReply with the full notes only.`, {
				step: `revise-${round}`,
			});
		}

		const file = join(ctx.cwd, "RELEASE_NOTES.md");
		await ctx.step(
			"publish",
			() => {
				// The repository may hold RELEASE_NOTES.md as a link to a file elsewhere: never write through one.
				const existing = lstatSync(file, { throwIfNoEntry: false });
				if (existing?.isSymbolicLink()) throw new Error(`${file} is a symbolic link; refusing to write through it`);
				const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW);
				try {
					writeFileSync(fd, `${draft.trim()}\n`);
				} finally {
					closeSync(fd);
				}
				return { file, existed: existing !== undefined };
			},
			// Only remove a file this run created; never delete one that was there before.
			{
				undo: (published: { file: string; existed: boolean }) =>
					published.existed ? undefined : rmSync(published.file, { force: true }),
			},
		);
		return `Published ${file}`;
	},
});
