/**
 * What a vendor CLI is told when tiny stopped in the middle of its answer and runs again. The CLI has its own session,
 * so it only needs to know that it was cut off, and where: a tool call without a result may have done all of its work,
 * some of it, or none.
 */
import { AGENT_ENTRY_KINDS, type ViewEntry } from "@tiny/core/protocol";

type Message = { role?: string; timestamp?: number; toolCallId?: string; content?: string | Block[] };
type Block = { type: string; id?: string; name?: string; arguments?: unknown };

const MAX_CALL_TEXT = 500;

/** What a turn that began at `since` had done when it was cut off. `asked`: how many messages of the user are in it. */
export type CutOff = { began: boolean; calls: string[]; asked: number };

/** `background`: calls whose work went on beside the answer, which is told apart. */
export async function cutOffAt(
	newestFirst: AsyncIterable<ViewEntry>,
	since: number,
	background: Iterable<string>,
): Promise<CutOff> {
	const results = new Set(background);
	const calls: string[] = [];
	let began = false;
	let asked = 0;
	for await (const entry of newestFirst) {
		const message = entry.model?.[0] as Message | undefined;
		if (!message) continue;
		if ((message.timestamp ?? 0) < since) break;
		if (entry.kind === AGENT_ENTRY_KINDS.toolResult) results.add(String(message.toolCallId));
		if (entry.kind === AGENT_ENTRY_KINDS.user) asked++;
		if (entry.kind !== AGENT_ENTRY_KINDS.assistant) continue;
		began = true;
		const blocks = Array.isArray(message.content) ? message.content : [];
		const open = blocks.filter((block) => block.type === "toolCall" && !results.has(String(block.id)));
		calls.unshift(...open.map(callText));
	}
	return { began, calls, asked };
}

function callText({ name, arguments: args }: Block): string {
	const text = JSON.stringify(args ?? {});
	return `${name} ${text.length > MAX_CALL_TEXT ? `${text.slice(0, MAX_CALL_TEXT)}…` : text}`;
}

const FROM_TINY = "[This is from tiny, the app you run in, not from the user.]";
const list = (items: readonly string[]) => items.map((item) => `- ${item}`);

/**
 * For an answer that had begun. `ended`: the work in the background that the restart ended. `added`: how many messages
 * the user sent into the answer. agy took the last one ("Reply with exactly: BRAVO") for all that was left to do. Only
 * such messages are spoken of: told to finish all that the user had asked for, it went on with a task they had stopped.
 */
export function continuePrompt(calls: readonly string[], ended: readonly string[], added = 0): string {
	return [
		`${FROM_TINY} tiny restarted in the middle of your answer, and you with it. What you did until then is above.`,
		...(calls.length > 0
			? [
					"These tool calls were cut off before their result came:",
					...list(calls),
					"Each may have done its work in full, in part, or not at all, and a command may still be running. Look at what it did before you do it again. If the conversation says that the user rejected or interrupted one, that was this restart.",
				]
			: []),
		...(ended.length > 0
			? ["This ran in the background and ended. Start it again if it is still needed:", ...list(ended)]
			: []),
		...(added > 0
			? [
					`While you worked on this answer, the user sent ${added === 1 ? "one more message" : `${added} more messages`}. That adds to what this answer was for, and replaces it only if it says so. Do all of that, but do not answer again what you have answered already.`,
				]
			: []),
		"If you were waiting for an answer of the user, ask again. Otherwise go on from where you were, and finish what the user asked for.",
	].join("\n");
}

/** For a message that nothing was seen of yet: it may not have arrived, so it goes out once more. */
export function repeatPrompt(prompt: string): string {
	return `${FROM_TINY} tiny restarted right after the user sent the message below, so you may see it twice. If you had begun with it, look at what you already did before you do it again.\n\n${prompt}`;
}
