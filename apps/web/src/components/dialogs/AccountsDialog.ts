import type { AccountsReport } from "@tiny/core";
import { RefreshCw } from "lucide";
import { client } from "../../lib/client.ts";
import { fill, h } from "../../lib/dom.ts";
import { watchClient } from "../../lib/store.ts";
import { attempt } from "../../lib/toast.ts";
import { iconButton } from "../ui/Button.ts";
import { copyButton } from "../ui/CopyButton.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";
import { spinner } from "../ui/Spinner.ts";
import { mcpServerList } from "./McpDialog.ts";

/**
 * Every login tiny runs on, in one place: the accounts of the engines' CLIs (Claude Code, agy), as each CLI reports
 * it, and the MCP servers that take a sign-in. The CLIs sign in in a terminal on the daemon's computer.
 */
export function openAccountsDialog(): DialogHandle {
	let report: AccountsReport | null = null;
	let closed = false;
	const engines = h("div");
	const logins = mcpServerList(
		(server) => Boolean(server.signedIn) || server.state === "sign-in" || server.wantsSignIn === true,
	);
	const loginsHeader = h("h3", { class: "dialog-section" }, "MCP logins");
	const nothing = h(
		"p",
		{ class: "dialog-message muted" },
		"Nothing to sign in to: chats run on tiny's own loop, and no MCP server takes a login.",
	);

	// The logins list follows the server state on its own; its heading and the empty note follow it.
	const drawLogins = () => {
		const hasLogins = !logins.el.hidden;
		loginsHeader.hidden = !hasLogins;
		nothing.hidden = !(report && report.engines.length === 0 && !hasLogins);
	};
	const unwatch = watchClient(drawLogins);

	const draw = () => {
		drawLogins();
		if (!report) return fill(engines, h("div", { class: "dialog-loading" }, spinner()));
		fill(
			engines,
			h(
				"ul",
				{ class: "status-list" },
				report.engines.map((engine) => {
					const account = engine.account;
					const ok = engine.available && account?.signedIn;
					return h(
						"li",
						{ class: "status-row small-plus" },
						h("span", { class: ["status-dot", ok ? "ok" : "warn"] }),
						h(
							"div",
							{ class: "grow" },
							h("div", { class: "status-name" }, engine.name),
							h(
								"div",
								{ class: "muted small" },
								!engine.available
									? engine.reason
									: account?.signedIn
										? [account.who, account.plan && `${account.plan} plan`].filter(Boolean).join(" · ") || "Signed in"
										: (account?.error ?? "Not signed in"),
							),
							account &&
								account.details.length > 0 &&
								h(
									"dl",
									{ class: "account-details small" },
									account.details.map((detail) => [
										h("dt", { class: "faint" }, detail.label),
										h("dd", { class: "muted" }, detail.value),
									]),
								),
							account &&
								h(
									"div",
									{ class: "account-signin faint small" },
									`${account.signedIn ? "Switch accounts" : "Sign in"}: run`,
									h("code", null, account.signIn),
									"on the daemon's computer",
									copyButton(() => account.signIn),
								),
						),
					);
				}),
			),
		);
	};

	const refresh: HTMLButtonElement = iconButton("Check again", RefreshCw, () => void load());
	const load = async () => {
		refresh.disabled = true;
		refresh.classList.add("spinning");
		await attempt(async () => {
			report = await client.accounts();
		});
		refresh.disabled = false;
		refresh.classList.remove("spinning");
		if (!closed) draw();
	};

	const dialog = openDialog({
		title: h("span", { class: "dialog-title-row" }, "Accounts", refresh),
		body: [engines, loginsHeader, logins.el, nothing],
		onClose: () => {
			closed = true;
			unwatch();
			logins.dispose();
		},
	});
	draw();
	void load();
	return dialog;
}
