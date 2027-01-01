/**
 * What a Tiny chat gets to update tiny: `tiny_status` to look and judge (what runs, what is new, what it changes), and
 * `update_tiny`, which is the same update as the web app's button, with all its tests and the way back.
 */
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { UPDATE_STEPS, type UpdateInfo, type UpdateResult, type UpdateWork } from "@tiny/core/protocol";
import type { Updater } from "./updater.ts";

const text = (value: string, isError = false) => ({ output: [{ type: "text" as const, text: value }], isError });

export function createUpdateExtension(updater: Updater, work: () => Promise<UpdateWork[]>): Extension {
	const status = defineTool({
		name: "tiny_status",
		description:
			"Look at tiny itself, the assistant you run in: its version, which chats work right now, how the last update went, and what a new version would bring. Changes nothing.",
		parameters: obj({}),
		replay: "safe",
		async execute() {
			const [info, running] = await Promise.all([updater.look(), work()]);
			const files = info.next ? await updater.filesChanged(info.next.hash) : "";
			return text(describeStatus(updater, info, running, files));
		},
	});
	const update = defineTool({
		name: "update_tiny",
		description:
			"Update tiny to a commit that tiny_status showed. It installs and tests the new version beside the running one with a copy of the data, backs the data up, lets the answers of Claude Code and agy chats finish (up to 10 minutes), restarts tiny, and goes back by itself if the new version does not run. This chat continues after the restart, and you get the result. Takes a few minutes. Call it only when the user said in this chat that they want the update; with test_only, nothing is switched. Never update tiny with git or bun commands instead.",
		parameters: obj({
			commit: str({ description: "Full hash, from tiny_status" }),
			test_only: opt(bool({ description: "Install and test the new version, but do not switch to it" })),
		}),
		replay: "safe",
		async execute(args, api, context) {
			const fresh = crypto.randomUUID();
			const id = await api.memo("tiny.update", fresh, context);
			if (id !== fresh) {
				// tiny restarted since the call began: by this update, or before it got that far.
				const result = await updater.resultOf(id);
				return result
					? text(describeResult(result), !result.ok)
					: text("tiny restarted before the update got to the switch. Nothing was changed.", true);
			}
			let step: string | undefined;
			const stop = updater.onChange(() => {
				const now = updater.state().running?.step;
				if (!now || now === step) return;
				step = now;
				api.output(`${UPDATE_STEPS[now]}…\n`);
			});
			try {
				const { abortSignal } = context;
				const started = updater.start({
					to: args.commit,
					id,
					testOnly: args.test_only === true,
					...(abortSignal ? { signal: abortSignal } : {}),
				});
				// From the switch on it never settles here. tiny closes at once when this lets go; the call runs again after.
				const closed = new Promise<never>((_, reject) => {
					abortSignal?.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
				});
				const result = await Promise.race([started, closed]);
				return text(describeResult(result), !result.ok);
			} finally {
				stop();
			}
		},
	});
	return defineExtension({ name: "tiny-update", tools: [status, update] });
}

function describeResult(result: UpdateResult): string {
	const [from, to] = [result.from.slice(0, 7), result.to.slice(0, 7)];
	const database =
		result.database && result.database.from !== result.database.to
			? ` It changes the database from version ${result.database.from} to ${result.database.to}, which worked on a copy.`
			: "";
	if (result.ok)
		return result.stage === "test"
			? `The test passed: ${to} starts with a copy of the user's data.${database} tiny still runs ${from}.`
			: `tiny was updated from ${from} to ${to} and runs. The web app shows the new version after a reload.`;
	return result.stage === "test"
		? `Stopped before the switch; tiny still runs ${from}. ${result.reason}`
		: `The new version ${to} did not run, so tiny went back to ${from} with the data from before the switch. ${result.reason}`;
}

function afterRestart({ waits, resumes }: UpdateWork): string {
	const then = resumes ? "continues after a restart" : "a restart stops it";
	return waits ? `an update waits up to 10 minutes for it to end; otherwise it ${resumes ? then : "stops"}` : then;
}

function describeStatus(updater: Updater, info: UpdateInfo, running: UpdateWork[], files: string): string {
	const { last } = updater.state();
	const lines = [
		`tiny runs commit ${info.current?.hash ?? "(unknown)"} of ${info.current?.date ?? "?"}, branch ${info.branch ?? "(none)"}, from ${updater.root}.`,
	];
	if (last) lines.push(`Last update, ${new Date(last.at).toISOString()}: ${describeResult(last)}`);
	lines.push("", running.length > 0 ? "Working right now:" : "No chat is working right now.");
	for (const item of running)
		lines.push(`- chat ${item.sessionId} "${item.title}" (${item.engine}), ${item.text}: ${afterRestart(item)}`);
	lines.push("");
	if (info.blocked) lines.push(`An update is not possible now: ${info.blocked}`);
	if (!info.next) {
		if (!info.blocked) lines.push("There is no new version.");
		return lines.join("\n");
	}
	lines.push(
		`New version: ${info.next.hash}`,
		...info.commits.map((commit) => `- ${commit.hash.slice(0, 7)} ${commit.date.slice(0, 10)} ${commit.title}`),
		...(info.more > 0 ? [`- and ${info.more} more`] : []),
		"",
		"Files it changes:",
		files.split("\n").slice(-60).join("\n"),
		"",
		`The new version is already downloaded: read a change with \`git -C ${updater.root} diff ${info.current?.hash.slice(0, 7)}..${info.next.hash.slice(0, 7)} -- <file>\`. Changes to the database are in MIGRATIONS of apps/server/src/db.ts, changes to the settings in apps/server/src/config.ts.`,
	);
	return lines.join("\n");
}
