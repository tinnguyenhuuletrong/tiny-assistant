// Each engine's account, as its CLI reports it, against fake CLIs that print what the real ones print.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import type { AssistantService } from "../src/service.ts";
import { createAgyEngine } from "../src/vendors/agy/index.ts";
import { createClaudeCodeEngine } from "../src/vendors/claude-code/index.ts";
import { type Fixture, fixture } from "./helpers.ts";

let fx: Fixture | undefined;
let service: AssistantService | undefined;

afterEach(async () => {
	await service?.close();
	fx?.cleanup();
	service = undefined;
	fx = undefined;
});

/** A fake CLI: a shell script that prints `out` and exits with `code`. */
function cli(name: string, out: string, code = 0) {
	const path = join(fx!.root, name);
	writeFileSync(path, `#!/bin/sh\ncat <<'OUT'\n${out}\nOUT\nexit ${code}\n`);
	chmodSync(path, 0o755);
	return path;
}

const claude = (command: string) =>
	createClaudeCodeEngine({
		driver: "sdk",
		idleMs: 60_000,
		command,
		permissionMode: "default",
		setup: "minimal",
		chrome: undefined,
		useApiKey: false,
		secretNames: [],
	});

describe("accounts", () => {
	test("Claude Code: who, the plan, and the login, from `claude auth status`", async () => {
		fx = fixture();
		const status = {
			loggedIn: true,
			authMethod: "claude.ai",
			email: "someone@example.com",
			orgName: "Example",
			subscriptionType: "max",
			loginExpiresAt: "2027-01-10T22:41:43.808Z",
		};
		expect(await claude(cli("claude", JSON.stringify(status))).account?.()).toEqual({
			signedIn: true,
			who: "someone@example.com",
			plan: "max",
			details: [
				{ label: "Signed in with", value: "Claude account" },
				{ label: "Organization", value: "Example" },
				{ label: "Login until", value: "2027-01-10" },
			],
			signIn: "claude auth login",
		});
		expect(await claude(cli("claude-out", JSON.stringify({ loggedIn: false }))).account?.()).toMatchObject({
			signedIn: false,
			signIn: "claude auth login",
		});
		expect(await claude(join(fx.root, "nowhere")).account?.()).toMatchObject({
			signedIn: false,
			error: expect.stringContaining("not on the PATH"),
		});
	});

	test("agy: the quotas left, from `agy usage`; an error when it cannot say", async () => {
		fx = fixture();
		const usage = [
			"Gemini Models\tWeekly Limit Remaining\t68%\t2026-12-23T03:40:23Z",
			"Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
		].join("\n");
		const agy = (command: string) =>
			createAgyEngine({ command, chatsDir: join(fx!.root, "agy"), secretNames: [], idleMs: 60_000 });
		expect(await agy(cli("agy", usage)).account?.()).toEqual({
			signedIn: true,
			details: [
				{ label: "Gemini Models, weekly limit", value: "68% left, resets 2026-12-23 03:40 UTC" },
				{ label: "Claude and GPT models, five hour limit", value: "100% left" },
			],
			signIn: "agy login",
		});
		expect(await agy(cli("agy-out", "Not signed in. Run agy login.", 1)).account?.()).toEqual({
			signedIn: false,
			details: [],
			signIn: "agy login",
			error: "Not signed in. Run agy login.",
		});
	});

	test("GET /api/accounts asks every engine", async () => {
		fx = fixture();
		service = await fx.open({ engines: [claude(cli("claude", JSON.stringify({ loggedIn: true })))] });
		const server = startServer(service, { ...fx.config, port: 0 });
		try {
			const response = await fetch(`http://127.0.0.1:${server.port}/api/accounts`);
			expect(await response.json()).toEqual({
				engines: [
					{
						id: "claude-code",
						name: "Claude Code",
						available: true,
						account: { signedIn: true, details: [], signIn: "claude auth login" },
					},
				],
			});
		} finally {
			await server.stop(true);
		}
	});
});
