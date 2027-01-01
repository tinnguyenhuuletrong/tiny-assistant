/** Claude Code through the Agent SDK (`claude.driver: sdk`, the default). */
import { type ChildProcess, spawn } from "node:child_process";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { EXIT_MS, type RunClaude } from "./cli.ts";

/**
 * The SDK starts the process through tiny, so that tiny can end it at once and know when it is gone: the chat's next
 * process reads what this one writes as it ends (its session, its cost).
 */
export const runSdk: RunClaude = ({ prompt, options, started: tell }) => {
	let child: ChildProcess | undefined;
	const exited = Promise.withResolvers<void>();
	const running = query({
		prompt,
		options: {
			...options,
			spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
				const started = spawn(command, args, {
					...(cwd ? { cwd } : {}),
					env,
					stdio: ["pipe", "pipe", "pipe"],
					// As in `cli.ts`: out of reach of the terminal's Ctrl+C.
					detached: true,
				});
				started.stderr.on("data", (chunk: Buffer) => options.stderr?.(String(chunk)));
				started.once("exit", () => exited.resolve());
				started.once("error", () => exited.resolve());
				if (started.pid !== undefined) tell?.(started.pid, exited.promise);
				child = started;
				return started;
			},
		},
	});
	const close = running.close.bind(running);
	return Object.assign(running, {
		exited: exited.promise,
		close() {
			close();
			if (!child) exited.resolve();
			child?.kill();
			const timer = setTimeout(() => child?.kill("SIGKILL"), EXIT_MS);
			timer.unref?.();
			void exited.promise.then(() => clearTimeout(timer));
		},
	});
};
