/**
 * The web app: the sidebar, the open chat (or a new one), the custom UI beside it, and the dialogs. Plain DOM: each
 * part draws itself from the client's state (`lib/store.ts`) and the route (`lib/router.ts`).
 */
import { ApiError, type ServerState } from "@tiny/core";
import { PanelLeft, Search, SquarePen, Workflow } from "lucide";
import { chatView } from "./components/chat/ChatView.ts";
import { customView } from "./components/chat/CustomView.ts";
import { newChat } from "./components/chat/NewChat.ts";
import { openAccountsDialog } from "./components/dialogs/AccountsDialog.ts";
import { openAddProjectDialog } from "./components/dialogs/AddProjectDialog.ts";
import { openColorsDialog } from "./components/dialogs/ColorsDialog.ts";
import { openContextDialog } from "./components/dialogs/ContextDialog.ts";
import { openMcpDialog } from "./components/dialogs/McpDialog.ts";
import { openSearchDialog } from "./components/dialogs/SearchDialog.ts";
import { openUpdateDialog } from "./components/dialogs/UpdateDialog.ts";
import { openWorkflowDialog } from "./components/dialogs/WorkflowDialog.ts";
import { sidebar } from "./components/sidebar/Sidebar.ts";
import { buddy } from "./components/ui/Buddy.ts";
import { button, iconButton } from "./components/ui/Button.ts";
import type { DialogHandle } from "./components/ui/Dialog.ts";
import { spinner } from "./components/ui/Spinner.ts";
import { mountToasts } from "./components/ui/Toasts.ts";
import { client, signIn } from "./lib/client.ts";
import { fill, h, type View } from "./lib/dom.ts";
import { desktop } from "./lib/media.ts";
import { onBack, onSwipe } from "./lib/phone.ts";
import { navigate, onRoute, route } from "./lib/router.ts";
import { KEYS, load, save } from "./lib/storage.ts";
import { watchClient } from "./lib/store.ts";
import { toast } from "./lib/toast.ts";
import { ui } from "./lib/ui.ts";

export function startApp(root: HTMLElement): void {
	mountToasts();
	client.onError((message) => toast(message));
	const boot = bootScreen();
	root.append(boot.el);
	const stop = watchClient(() => {
		if (!client.state) return;
		stop();
		boot.dispose();
		boot.el.remove();
		shell(root);
	});
	if (client.state) {
		stop();
		boot.el.remove();
		shell(root);
	}
}

/** Until the first state arrives: a spinner, a sign-in form, or why the daemon cannot be reached. */
function bootScreen(): View {
	const el = h("div", { class: "boot pt-safe" }, buddy({ size: 72, mood: "works" }));
	let cancelled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const load = async (attempt: number) => {
		try {
			await client.loadState();
		} catch (failure) {
			if (cancelled) return;
			const unauthorized = failure instanceof ApiError && failure.status === 401;
			const message = failure instanceof Error ? failure.message : String(failure);
			if (unauthorized) fill(el, signInForm());
			else {
				fill(
					el,
					buddy({ size: 72, mood: "rests" }),
					h(
						"div",
						null,
						h("h1", { class: "boot-title" }, "Can't reach the assistant"),
						h("p", { class: "muted small" }, message),
					),
					h("p", { class: "boot-retry faint small" }, spinner(3), "Retrying…"),
				);
				// The socket may still deliver state; keep retrying unless a token is needed.
				timer = setTimeout(() => void load(attempt + 1), Math.min(10_000, 1000 * 2 ** attempt));
			}
		}
	};
	void load(0);
	return {
		el,
		dispose: () => {
			cancelled = true;
			clearTimeout(timer);
		},
	};
}

function signInForm(): HTMLElement {
	const wrong = h(
		"p",
		{ class: "danger-text small", hidden: true },
		"That token is not right, or too many tries: wait a minute.",
	);
	const submit = button({ type: "submit", variant: "primary", disabled: true }, "Continue");
	const input = h("input", {
		type: "password",
		class: "input",
		placeholder: "Token",
		autocomplete: "current-password",
		oninput: () => {
			submit.disabled = !input.value.trim();
			wrong.hidden = true;
		},
	});
	return h(
		"form",
		{
			class: "boot-form",
			onsubmit: (event: SubmitEvent) => {
				event.preventDefault();
				const value = input.value.trim();
				if (!value) return;
				void signIn(value).then((ok) => {
					if (ok) location.reload();
					else wrong.hidden = false;
				});
			},
		},
		h("div", { class: "boot-buddy" }, buddy({ size: 72 })),
		h("h1", { class: "boot-title" }, "Sign in"),
		h("p", { class: "muted small" }, "This assistant requires an access token."),
		input,
		wrong,
		submit,
	);
}

/** The app once it has state: layout, routing, dialogs, shortcuts. */
function shell(root: HTMLElement): void {
	let collapsed = load(KEYS.sidebarCollapsed, false);
	let mobileTab: "chat" | "view" = "chat";
	let newChatProject: string | null | undefined;
	let dialog: DialogHandle | undefined;
	let dialogKind = "";

	// Fixed slots, filled only when what they show changes: moving an element would reset its scroll, and an iframe's
	// page with it.
	const layout = h("div", { class: "layout" });
	const side = h("div", { class: "layout-sidebar" });
	const mainTabs = h("div");
	const mainBody = h("div", { class: "layout-main-body" });
	const main = h("main", { class: "layout-main" }, mainTabs, mainBody);
	const viewTabs = h("div");
	const viewFrame = h("div", { class: "layout-view-frame" });
	const viewPane = h("section", { class: "layout-view" }, viewTabs, viewFrame);
	const resizer = h("div", {
		class: "layout-resizer",
		role: "separator",
		"aria-orientation": "vertical",
		"aria-label": "Resize the chat and the side panel",
		title: "Drag to resize; double-click to reset",
		tabindex: 0,
	});
	const drawer = h("div", { class: "drawer" });
	layout.append(side, main, resizer, viewPane, drawer);
	root.append(layout);
	drawer.inert = true;
	drawer.setAttribute("aria-hidden", "true");

	// The custom UI's panel on desktop: hidden or not, and the chat's width beside it (dragged, remembered).
	let viewHidden = load(KEYS.viewHidden, false);
	const MIN_PANE = 320;
	const setChatWidth = (width: number | null) => {
		if (width === null) layout.style.removeProperty("--chat-width");
		else {
			const room = layout.getBoundingClientRect().right - main.getBoundingClientRect().left;
			width = Math.round(Math.min(Math.max(width, MIN_PANE), Math.max(room - MIN_PANE, MIN_PANE)));
			layout.style.setProperty("--chat-width", `${width}px`);
		}
		save(KEYS.chatWidth, width);
		resizer.setAttribute("aria-valuenow", String(Math.round(main.getBoundingClientRect().width)));
	};
	const savedWidth = load<number | null>(KEYS.chatWidth, null);
	if (savedWidth !== null) layout.style.setProperty("--chat-width", `${savedWidth}px`);
	resizer.addEventListener("pointerdown", (event) => {
		event.preventDefault();
		resizer.setPointerCapture(event.pointerId);
		layout.classList.add("resizing");
		const move = (moved: PointerEvent) => setChatWidth(moved.clientX - main.getBoundingClientRect().left);
		const end = () => {
			layout.classList.remove("resizing");
			resizer.removeEventListener("pointermove", move);
		};
		resizer.addEventListener("pointermove", move);
		resizer.addEventListener("pointerup", end, { once: true });
		resizer.addEventListener("pointercancel", end, { once: true });
	});
	resizer.addEventListener("dblclick", () => setChatWidth(null));
	resizer.addEventListener("keydown", (event) => {
		const step = event.key === "ArrowLeft" ? -32 : event.key === "ArrowRight" ? 32 : 0;
		if (!step) return;
		event.preventDefault();
		setChatWidth(main.getBoundingClientRect().width + step);
	});
	const setViewHidden = (value: boolean) => {
		viewHidden = value;
		save(KEYS.viewHidden, value);
		drawLayout();
	};

	const setCollapsed = (value: boolean) => {
		collapsed = value;
		save(KEYS.sidebarCollapsed, value);
		drawLayout();
	};
	let stopBack = () => {};
	const setDrawer = (value: boolean) => {
		stopBack();
		stopBack = value ? onBack(() => setDrawer(false)) : () => {};
		drawer.classList.toggle("open", value);
		// Closed, it is out of reach of Tab and screen readers.
		drawer.inert = !value;
		drawer.setAttribute("aria-hidden", String(!value));
	};
	// The button for the chats is far from the thumb: a swipe opens them, too.
	onSwipe(main, (direction) => direction === "right" && !desktop.matches() && setDrawer(true));
	onSwipe(drawer, (direction) => direction === "left" && setDrawer(false));
	/** One dialog at a time: a new one replaces the open one. */
	const openDialog = (kind: string, open: () => DialogHandle): DialogHandle => {
		setDrawer(false);
		dialog?.close();
		dialogKind = kind;
		dialog = open();
		return dialog;
	};
	Object.assign(ui, {
		showSidebar: () => (desktop.matches() ? setCollapsed(false) : setDrawer(true)),
		openSearch: () => void openDialog("search", openSearchDialog),
		openWorkflows: (options = {}) => void openDialog("workflows", () => openWorkflowDialog(options)),
		openAddProject: () =>
			void openDialog("add-project", () =>
				openAddProjectDialog((project) => {
					dialog?.close();
					ui.newChat(project.id);
				}),
			),
		openMcp: () => void openDialog("mcp", openMcpDialog),
		openAccounts: () => void openDialog("accounts", openAccountsDialog),
		openColors: () => void openDialog("colors", openColorsDialog),
		openUpdate: () => void openDialog("update", openUpdateDialog),
		openContext: (sessionId) => openDialog("context", () => openContextDialog(sessionId)),
		toggleView: () => setViewHidden(!viewHidden),
		newChat: (projectId) => {
			newChatProject = projectId;
			setDrawer(false);
			if (route().name === "home") drawMain(true);
			else navigate({ name: "home" });
		},
	} satisfies typeof ui);

	// The sidebar: in the layout on desktop (or the rail when collapsed), in a drawer on a phone.
	let sidebarView: View | undefined;
	let sidebarMode: "desktop" | "rail" | "drawer" | undefined;
	const drawSidebar = () => {
		const mode = desktop.matches() ? (collapsed ? "rail" : "desktop") : "drawer";
		if (mode === sidebarMode) return;
		sidebarMode = mode;
		sidebarView?.dispose();
		fill(side);
		fill(drawer);
		if (mode === "rail") {
			sidebarView = undefined;
			fill(side, rail());
			return;
		}
		const mobile = mode === "drawer";
		sidebarView = sidebar({
			mobile,
			onNavigate: () => setDrawer(false),
			onHide: () => (mobile ? setDrawer(false) : setCollapsed(true)),
		});
		if (mobile)
			fill(
				drawer,
				h("button", {
					type: "button",
					class: "drawer-backdrop",
					"aria-label": "Close sidebar",
					tabindex: -1,
					onclick: () => setDrawer(false),
				}),
				h("div", { class: "drawer-panel" }, sidebarView.el),
			);
		else fill(side, sidebarView.el);
	};

	// The main pane: the open chat, or a new one; beside it the custom UI of an open chat.
	let mainView: View | undefined;
	let shownSession: number | null | undefined;
	const drawMain = (force = false) => {
		const current = route();
		const sessionId = current.name === "session" ? current.id : null;
		if (sessionId === shownSession && !force) return;
		shownSession = sessionId;
		save(KEYS.lastSession, sessionId);
		setDrawer(false);
		mainView?.dispose();
		mainView = sessionId !== null ? chatView(sessionId) : newChat(newChatProject);
		fill(mainBody, mainView.el);
		newChatProject = undefined;
		mobileTab = "chat";
		drawLayout();
	};

	let customFor: string | undefined;
	const drawLayout = () => {
		drawSidebar();
		layout.classList.toggle("rail-mode", sidebarMode === "rail");
		const state = client.state as ServerState;
		const sessionId = shownSession ?? null;
		const custom = state.ui?.view && sessionId !== null ? state.ui : null;
		const viewName = custom ? custom.folder.charAt(0).toUpperCase() + custom.folder.slice(1) : "";
		const isDesktop = desktop.matches();
		layout.classList.toggle("with-view", Boolean(custom));
		layout.classList.toggle("view-hidden", viewHidden);
		for (const button of layout.querySelectorAll<HTMLElement>(".view-toggle")) {
			const label = `${viewHidden ? "Show" : "Hide"} ${viewName || "side panel"} (⌘.)`;
			button.title = label;
			button.setAttribute("aria-label", label);
			button.setAttribute("aria-pressed", String(!viewHidden));
		}
		layout.classList.toggle("show-view", Boolean(custom) && !isDesktop && mobileTab === "view");
		const tabs = () =>
			custom && !isDesktop
				? h(
						"div",
						{ class: "mobile-tabs", role: "tablist" },
						(["chat", "view"] as const).map((name) =>
							h(
								"button",
								{
									type: "button",
									role: "tab",
									"aria-selected": String(mobileTab === name),
									class: ["mobile-tab", mobileTab === name && "active"],
									onclick: () => {
										mobileTab = name;
										drawLayout();
									},
								},
								name === "chat" ? "Chat" : viewName,
							),
						),
					)
				: null;
		fill(mainTabs, tabs());
		fill(viewTabs, tabs());
		// The custom UI's frame is kept while the chat stays the same: reloading it would lose its state.
		const key = custom && sessionId !== null ? `${sessionId}:${custom.folder}` : undefined;
		if (key !== customFor) {
			customFor = key;
			fill(viewFrame, key ? customView(sessionId as number, viewName) : null);
		}
	};

	const rail = () =>
		h(
			"div",
			{ class: "rail pt-safe" },
			iconButton("Expand sidebar", PanelLeft, () => ui.showSidebar(), { size: 5 }),
			iconButton("New chat", SquarePen, () => ui.newChat(), { size: 5 }),
			iconButton("Search", Search, () => ui.openSearch(), { size: 5 }),
			iconButton("Workflows", Workflow, () => ui.openWorkflows(), { size: 5 }),
		);

	let lastUi = client.state?.ui;
	const drawAsked = () => {
		const asked = client.state?.sessions.some((one) => one.waitingForInput && !one.archived && one.id !== shownSession);
		layout.classList.toggle("asked-elsewhere", Boolean(asked));
	};
	watchClient(() => {
		drawAsked();
		// The custom UI comes and goes with the assistant's folder.
		if (client.state?.ui !== lastUi) {
			lastUi = client.state?.ui;
			drawLayout();
		}
	});
	onRoute(() => {
		drawMain();
		drawAsked();
	});
	desktop.onChange(() => drawLayout());
	window.addEventListener("keydown", (event) => {
		const mod = event.metaKey || event.ctrlKey;
		if (mod && event.key.toLowerCase() === "k") {
			event.preventDefault();
			// Cmd+K toggles Search; over another dialog it opens Search in its place.
			if (dialogKind === "search" && dialog && document.body.contains(dialog.body)) dialog.close();
			else ui.openSearch();
		} else if (mod && event.shiftKey && event.key.toLowerCase() === "o") {
			event.preventDefault();
			ui.newChat();
		} else if (mod && event.key === "." && layout.classList.contains("with-view") && desktop.matches()) {
			event.preventDefault();
			ui.toggleView();
		} else if (mod && event.key === "\\") {
			event.preventDefault();
			setCollapsed(!collapsed);
		}
	});
	drawMain(true);
	drawAsked();
}
