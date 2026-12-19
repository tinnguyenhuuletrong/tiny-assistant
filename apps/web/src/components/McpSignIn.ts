import { client } from "../lib/client.ts";
import { h, Scope, type View } from "../lib/dom.ts";
import { watchClient } from "../lib/store.ts";
import { attempt } from "../lib/toast.ts";
import { button } from "./ui/Button.ts";

/**
 * Opens the server's login page, and takes the address it returns to when the browser cannot open that. `onDone` runs
 * once the sign-in it waited for is done and the server is ready.
 */
export function mcpSignIn(name: string, options: { onDone?: () => void } = {}): View {
	const scope = new Scope();
	let wasWanted = false;
	let busy = false;
	let form: HTMLFormElement | undefined;

	const start = h("button", { type: "button", class: "btn btn-primary", onclick: () => begin() }, "Sign in");
	const input = h("input", {
		"aria-label": "Address of the page",
		placeholder: "http://…/api/mcp/oauth/callback?code=…",
		class: "input mcp-sign-in-input",
		oninput: () => setBusy(busy),
	});
	const finish = button({ type: "submit" }, "Finish");
	const link = h("a", { target: "_blank", rel: "noreferrer", class: "mcp-sign-in-link" }, "open it again");
	const el = h("div", { class: "mcp-sign-in" }, start);

	function setBusy(value: boolean) {
		busy = value;
		start.disabled = busy;
		finish.disabled = busy || !input.value.trim();
	}

	async function run(action: () => Promise<unknown>) {
		setBusy(true);
		await attempt(action);
		setBusy(false);
	}

	function showForm(url: string | undefined) {
		if (!url) {
			form?.remove();
			form = undefined;
			return;
		}
		link.href = url;
		form ??= h(
			"form",
			{
				class: "mcp-sign-in-form",
				onsubmit: (event: SubmitEvent) => {
					event.preventDefault();
					void run(() => client.finishMcpSignIn(input.value));
				},
			},
			h(
				"p",
				null,
				"Finish in the page that opened, or ",
				link,
				". If it ends on a page that does not load, paste that page's address here:",
			),
			h("div", { class: "mcp-sign-in-row" }, input, finish),
		);
		if (!form.isConnected) el.append(form);
		setBusy(busy);
	}

	function begin() {
		// Opened before the request: browsers block a window that does not open right at the click.
		const tab = window.open("about:blank");
		if (tab) tab.opener = null;
		void run(async () => {
			try {
				const login = (await client.signInToMcpServer(name)).url;
				showForm(login ?? undefined);
				if (login && tab) tab.location.replace(login);
				else tab?.close();
			} catch (error) {
				tab?.close();
				throw error;
			}
		});
	}

	const check = () => {
		const server = client.state?.mcp.find((candidate) => candidate.name === name);
		const wanted = server?.state === "sign-in" || server?.wantsSignIn === true;
		if (wanted) wasWanted = true;
		else if (wasWanted && server?.state === "ready") {
			wasWanted = false;
			options.onDone?.();
		}
	};
	check();
	scope.add(watchClient(check));
	setBusy(false);

	return { el, dispose: () => scope.dispose() };
}
