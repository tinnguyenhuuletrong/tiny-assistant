import type { McpServerInfo, McpServerState } from "@tiny/core";
import { Download, RefreshCw } from "lucide";
import { client } from "../../lib/client.ts";
import { h, Scope, type View } from "../../lib/dom.ts";
import { saveFile } from "../../lib/saveFile.ts";
import { watchClient } from "../../lib/store.ts";
import { attempt } from "../../lib/toast.ts";
import { mcpSignIn } from "../McpSignIn.ts";
import { iconButton } from "../ui/Button.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";
import { toolsToggle } from "../ui/ToolList.ts";

const STATES: Record<McpServerState, { label: string; dot: string }> = {
	ready: { label: "Connected", dot: "ok" },
	connecting: { label: "Connecting…", dot: "pending" },
	"sign-in": { label: "Needs a sign-in", dot: "warn" },
	failed: { label: "Not connected, trying again", dot: "bad" },
};

/** One MCP server: how it is doing, its sign-in, and buttons to reconnect it or download what it offers. */
export function mcpServerRow(server: McpServerInfo): View {
	const scope = new Scope();
	const state = STATES[server.state];

	const reconnect: HTMLButtonElement = iconButton(`Reconnect ${server.name}`, RefreshCw, async () => {
		reconnect.disabled = true;
		reconnect.classList.add("spinning");
		await attempt(() => client.reconnectMcpServer(server.name));
		reconnect.disabled = false;
		reconnect.classList.remove("spinning");
	});
	const download: HTMLButtonElement = iconButton(`Download what ${server.name} offers, as JSON`, Download, async () => {
		download.disabled = true;
		await attempt(async () => {
			const text = `${JSON.stringify(await client.exportMcpServer(server.name), null, 2)}\n`;
			saveFile(new File([text], `mcp-${server.name}.json`, { type: "application/json" }));
		});
		download.disabled = false;
	});

	let signIn: HTMLElement | false = false;
	if (server.state === "sign-in" || server.wantsSignIn) {
		const view = mcpSignIn(server.name);
		scope.add(() => view.dispose());
		signIn = view.el;
	}

	const el = h(
		"li",
		{ class: "status-row" },
		h("span", { class: ["status-dot", state.dot] }),
		h(
			"div",
			{ class: "grow small-plus" },
			h("div", { class: "truncate status-name" }, server.name),
			server.description && h("div", { class: "muted small" }, server.description),
			h("div", { class: "truncate faint small" }, server.address),
			h("div", { class: "status-line muted small" }, state.label),
			server.tools > 0 &&
				toolsToggle(
					(client.state?.tools ?? [])
						.filter((tool) => tool.source === `mcp:${server.name}`)
						.map(({ name, description }) => ({ name, description })),
					{ value: false },
					{ prefix: `mcp__${server.name}__` },
				),
			server.wantsSignIn &&
				h(
					"div",
					{ class: "status-line warn-text small" },
					server.signedIn ? "A tool needs more rights than this login has." : "Some of its tools need a sign-in.",
				),
			server.reason && h("div", { class: "status-line danger-text small break" }, server.reason),
			signIn,
			server.state === "ready" &&
				server.signedIn &&
				h(
					"div",
					{ class: "status-line muted small" },
					server.signedIn === "kept"
						? "Signed in · "
						: "Signed in until tiny restarts. Set TINY_MASTER_KEY in .env to stay signed in. ",
					h(
						"button",
						{
							type: "button",
							class: "link-btn",
							onclick: () => void attempt(() => client.signOutOfMcpServer(server.name)),
						},
						"Sign out",
					),
				),
		),
		server.tools > 0 && download,
		reconnect,
	);
	return { el, dispose: () => scope.dispose() };
}

/**
 * The MCP servers that `pick` keeps, live: a row is drawn again only when its server changed, so a sign-in in
 * progress keeps what was typed while the others update.
 */
export function mcpServerList(pick: (server: McpServerInfo) => boolean = () => true): View {
	const scope = new Scope();
	const el = h("ul", { class: "status-list" });
	const rows = new Map<string, { signature: string; view: View }>();
	const draw = () => {
		const servers = (client.state?.mcp ?? []).filter(pick);
		const seen = new Set<string>();
		let previous: Element | null = null;
		for (const server of servers) {
			seen.add(server.name);
			const signature = JSON.stringify(server);
			let row = rows.get(server.name);
			if (!row || row.signature !== signature) {
				const view = mcpServerRow(server);
				if (row) {
					row.view.el.replaceWith(view.el);
					row.view.dispose();
				}
				row = { signature, view };
				rows.set(server.name, row);
			}
			const expected: Element | null = previous ? previous.nextElementSibling : el.firstElementChild;
			if (expected !== row.view.el) el.insertBefore(row.view.el, expected);
			previous = row.view.el;
		}
		for (const [name, row] of rows)
			if (!seen.has(name)) {
				row.view.el.remove();
				row.view.dispose();
				rows.delete(name);
			}
		el.hidden = servers.length === 0;
	};
	scope.add(watchClient(draw));
	scope.add(() => {
		for (const row of rows.values()) row.view.dispose();
	});
	draw();
	return { el, dispose: () => scope.dispose() };
}

/** The MCP servers of tiny.yaml and how they are doing. */
export function openMcpDialog(): DialogHandle {
	const list = mcpServerList();
	return openDialog({ title: "MCP servers", body: list.el, onClose: () => list.dispose() });
}
