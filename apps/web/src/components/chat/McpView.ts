import type { McpApp, McpAppPermission, McpAppRequest, McpToolDetails, McpViewData, ToolState } from "@tiny/core";
import { Maximize2, Minimize2, PictureInPicture2, X } from "lucide";
import { client } from "../../lib/client.ts";
import { cn, fill, h, Scope, type View } from "../../lib/dom.ts";
import { type Download, downloadsOf, type Message } from "../../lib/mcpContent.ts";
import { type AppCall, type DisplayMode, type HostActions, type HostContext, McpAppHost } from "../../lib/mcpHost.ts";
import { hostStyles } from "../../lib/mcpStyles.ts";
import { mediaQuery } from "../../lib/media.ts";
import { onPalette, palette } from "../../lib/palette.ts";
import { saveFile } from "../../lib/saveFile.ts";
import { mcpSignIn } from "../McpSignIn.ts";
import { button, iconButton } from "../ui/Button.ts";
import { spinner } from "../ui/Spinner.ts";

/** Until the app says how tall it is. */
const FIRST_HEIGHT = 240;
/** Taller content scrolls inside the app. */
const MAX_HEIGHT = 1200;

/**
 * Whether apps get a site of their own (see apps/server/src/mcp/sandbox.ts): only on the daemon's own machine, in a
 * browser that knows the names in `.localhost`.
 */
let ownSites: Promise<boolean> | undefined;

function knowOwnSites(port: number): Promise<boolean> {
	ownSites ??= ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)
		? fetch(`${location.protocol}//mcp.localhost:${port}/`, { mode: "no-cors" }).then(
				() => true,
				() => false,
			)
		: Promise.resolve(false);
	return ownSites;
}

function addressOf({ page }: McpApp, port: number, ownSite: boolean): string {
	const host = ownSite ? `${page.site}.localhost` : location.hostname;
	return `${location.protocol}//${host}:${port}/${page.key}`;
}

const detailsOf = (tool: ToolState) => (tool.details as Partial<McpToolDetails> | undefined)?.mcp;

/** Whether the tool's app has something to show: a stored result, or a call that is being written or runs. */
export function hasApp(tool: ToolState): boolean {
	const state = client.state;
	if (!state?.sandboxPort) return false;
	if (detailsOf(tool)?.view) return true;
	const live = tool.writing === true || tool.status === "running" || tool.status === "parked";
	return live && state.tools.some((info) => info.name === tool.name && info.app === true);
}

/** The server a failed call wants the user to sign in to, as long as it does. */
export function signInHintServer(tool: ToolState): string | undefined {
	const details = detailsOf(tool);
	const name = details?.signIn ? details.server : undefined;
	const server = client.state?.mcp.find((candidate) => candidate.name === name);
	return server && (server.state === "sign-in" || server.wantsSignIn) ? server.name : undefined;
}

/** Shown under a call that failed because the server wants a sign-in. */
export function signInHint(name: string): View {
	const signIn = mcpSignIn(name);
	return {
		el: h("div", { class: "mcp-view-hint" }, `"${name}" needs you to sign in for this. Then ask again.`, signIn.el),
		dispose: () => signIn.dispose(),
	};
}

export type McpView = View & { update(tool: ToolState): void };

/**
 * An MCP tool's call, drawn by the page its server brings (MCP Apps), in the sandbox. Loads when scrolled near. It is
 * there from the moment the model writes the call, and gets the result when it comes. Keep one per call and update it:
 * its page lives as long as the view.
 */
export function mcpView(first: ToolState, sessionId: number): McpView {
	const scope = new Scope();
	let tool = first;
	let near = false;
	let ran = false;
	let app: McpApp | null = null;
	let result: McpViewData["result"] | undefined;
	let error: string | null = null;
	let closed = false;
	let ownSite: boolean | undefined;
	let asking = false;
	let disposed = false;
	let loaded: string | undefined;
	let load = 0;
	let shown: { mode: string; view?: View & { update?(call: AppCall): void } } = { mode: "" };
	const el = h("div", { class: "mcp-view" });

	const observer = new IntersectionObserver(
		([entry]) => {
			if (!entry?.isIntersecting || near) return;
			near = true;
			draw();
		},
		{ rootMargin: "600px" },
	);
	observer.observe(el);
	scope.add(() => observer.disconnect());
	scope.add(() => shown.view?.dispose());

	function call(): AppCall {
		const running = tool.status === "running" || tool.status === "parked";
		if (running) ran = true;
		const stopped = (tool.status === "pending" || tool.status === "stopped") && ran && !tool.writing;
		return {
			args: tool.args,
			...(tool.writing ? { writing: true } : {}),
			...(result ? { result } : {}),
			...(stopped ? { cancelled: "The user stopped it" } : {}),
		};
	}

	function fetchApp() {
		const view = detailsOf(tool)?.view;
		const { name } = tool;
		const wanted = `${view ?? ""}\n${name}`;
		if (!near || loaded === wanted) return;
		loaded = wanted;
		const current = ++load;
		const request = view
			? client.mcpView(view).then((data) => {
					if (current !== load) return;
					result = data.result;
					// The app that followed the call goes on.
					app ??= data;
					draw();
				})
			: client.mcpApp(name).then((data) => {
					if (current !== load) return;
					app ??= data;
					draw();
				});
		request.catch((reason) => {
			if (current !== load) return;
			error = reason instanceof Error ? reason.message : String(reason);
			draw();
		});
	}

	function show(mode: string, build: () => View & { update?(call: AppCall): void }) {
		if (shown.mode === mode) return;
		shown.view?.dispose();
		const view = build();
		shown = { mode, view };
		fill(el, view.el);
	}

	function draw() {
		const port = client.state?.sandboxPort;
		const now = call();
		fetchApp();
		if (!port) {
			el.hidden = true;
			return;
		}
		el.hidden = false;
		if (ownSite === undefined) {
			if (asking) return;
			asking = true;
			void knowOwnSites(port).then((value) => {
				ownSite = value;
				if (!disposed) draw();
			});
			return;
		}
		if (closed)
			return show("closed", () => ({
				el: h(
					"div",
					{ class: "mcp-view-note" },
					"The app is closed.",
					h(
						"button",
						{
							type: "button",
							class: "mcp-view-link",
							onclick: () => {
								closed = false;
								draw();
							},
						},
						"Open it again",
					),
				),
				dispose() {},
			}));
		if (error)
			return show(`error:${error}`, () => ({
				el: h("div", { class: "mcp-view-note" }, `The app cannot be shown: ${error}`),
				dispose() {},
			}));
		if (app) {
			const page = app;
			const site = ownSite;
			show("app", () =>
				permitted(page, (allowed) =>
					frame(
						{
							app: allowed,
							callId: tool.callId,
							sessionId,
							src: addressOf(allowed, port, site),
							ownSite: site,
							onClosed: () => {
								closed = true;
								draw();
							},
						},
						call(),
					),
				),
			);
			shown.view?.update?.(now);
			return;
		}
		show("loading", () => ({
			el: h("div", { class: "mcp-view-loading", style: { height: `${FIRST_HEIGHT}px` } }, spinner(4, "muted")),
			dispose() {},
		}));
	}

	draw();
	return {
		el,
		update(next) {
			tool = next;
			draw();
		},
		dispose: () => {
			disposed = true;
			load++;
			scope.dispose();
		},
	};
}

/** What an app may only get when the user says yes. Writing the clipboard is one: an app could swap what you paste. */
const DEVICES: Partial<Record<McpAppPermission, string>> = {
	camera: "your camera",
	microphone: "your microphone",
	geolocation: "your location",
	clipboardWrite: "your clipboard (to write to it)",
};

/** The user's answers until the page is reloaded. The browser asks only once for all apps, so tiny asks for each server. */
const permittedAnswers = new Map<string, boolean>();

type Framed = View & { update(call: AppCall): void };

/** Asks before an app gets the camera, the microphone, the location, or the clipboard; then shows it. */
function permitted(app: McpApp, open: (app: McpApp) => Framed): Framed {
	const devices = app.page.permissions.filter((name) => DEVICES[name]);
	const key = `${app.server}:${devices.join()}`;
	const answer = devices.length === 0 ? true : permittedAnswers.get(key);
	const pageFor = (allowed: boolean): McpApp =>
		allowed
			? app
			: { ...app, page: { ...app.page, permissions: app.page.permissions.filter((name) => !DEVICES[name]) } };
	if (answer !== undefined) return open(pageFor(answer));

	const el = h("div");
	let inner: View | undefined;
	let framed: Framed | undefined;
	let latest: AppCall | undefined;
	const decide = (allowed: boolean) => {
		permittedAnswers.set(key, allowed);
		inner?.dispose();
		framed = open(pageFor(allowed));
		inner = framed;
		if (latest) framed.update(latest);
		fill(el, framed.el);
	};
	inner = card({
		title: `This app of "${app.server}" wants to use ${devices.map((name) => DEVICES[name]).join(" and ")}.`,
		yes: "Allow",
		no: "Open without",
		onAnswer: decide,
	});
	fill(el, inner.el);
	return {
		el,
		update(call) {
			latest = call;
			framed?.update(call);
		},
		dispose: () => inner?.dispose(),
	};
}

/** Something the app wants that is the user's to decide. Equal ones share an answer. */
type Question = {
	title: string;
	detail?: string;
	yes: string;
	/** Offer to allow this from now on, while the app is open. */
	onAlways?: () => void;
	answers: ((allowed: boolean) => void)[];
};

/** How long the buttons of a card wait before they take a click. */
const ARM_DELAY_MS = 600;

/**
 * A question to the user above the app. The app decides when a card appears and how tall it is, so it could put a
 * button under the pointer just before a click it expects: the buttons take clicks only after a moment, and only clicks
 * that also started after it.
 */
function card(options: {
	title: string;
	detail?: string | undefined;
	yes: string;
	no?: string;
	onAlways?: (() => void) | undefined;
	children?: Node;
	onAnswer: (allowed: boolean) => void;
}): View {
	const { title, detail, yes, no = "Don't allow", onAlways, children, onAnswer } = options;
	let armedAt = Number.POSITIVE_INFINITY;
	let pressed = 0;
	const buttons: HTMLButtonElement[] = [];
	const guarded = (variant: "primary" | "secondary", label: string, action: () => void) => {
		const element = button(
			{
				variant,
				disabled: true,
				onpointerdown: (event: PointerEvent) => {
					pressed = event.timeStamp;
				},
				onclick: (event: MouseEvent) => {
					// A pointer click whose press began before the buttons were ready is not an answer (keyboard: detail 0).
					if (event.detail > 0 && pressed < armedAt) return;
					action();
				},
			},
			label,
		);
		buttons.push(element);
		return element;
	};
	const timer = setTimeout(() => {
		armedAt = performance.now();
		for (const element of buttons) element.disabled = false;
	}, ARM_DELAY_MS);
	const el = h(
		"div",
		{ class: "mcp-view-card" },
		h("div", null, title),
		detail ? h("pre", { class: "mcp-view-card-detail scroll-thin" }, detail) : null,
		children,
		h(
			"div",
			{ class: "mcp-view-card-actions" },
			guarded(children ? "secondary" : "primary", yes, () => onAnswer(true)),
			onAlways &&
				guarded("secondary", "Always, while this app is open", () => {
					onAlways();
					onAnswer(true);
				}),
			guarded("secondary", no, () => onAnswer(false)),
		),
	);
	return { el, dispose: () => clearTimeout(timer) };
}

/** Puts the app that is full screen or floating back into its chat: there is room for one. */
let putBack: (() => void) | undefined;

const ALLOW: Record<McpAppPermission, string> = {
	camera: "camera",
	microphone: "microphone",
	geolocation: "geolocation",
	clipboardWrite: "clipboard-write",
};

async function save(files: Download[], read: (uri: string) => Promise<Download[]>): Promise<void> {
	for (const file of files) {
		if (!(file instanceof File)) {
			if (/^https?:\/\//i.test(file.uri)) window.open(file.uri, "_blank", "noopener,noreferrer");
			else await save(await read(file.uri), () => Promise.reject(new Error("The file is not there")));
			continue;
		}
		saveFile(file);
	}
}

const dark = mediaQuery("(prefers-color-scheme: dark)");
const touch = mediaQuery("(pointer: coarse)");
const hover = mediaQuery("(hover: hover)");

type FrameOptions = {
	app: McpApp;
	callId: string;
	sessionId: number;
	src: string;
	ownSite: boolean;
	onClosed: () => void;
};

/** The app's page in its frame, with the host that talks to it. The frame is never moved: moving it would reload it. */
function frame({ app, callId, sessionId, src, ownSite, onClosed }: FrameOptions, firstCall: AppCall): Framed {
	const scope = new Scope();
	let height = FIRST_HEIGHT;
	let size = { width: 0, height: 0 };
	let modes: DisplayMode[] = [];
	let mode: DisplayMode = "inline";
	let questions: Question[] = [];
	/** Requests that wait until the user signed in to the server. */
	let signIns: ((signedIn: boolean) => void)[] = [];
	/** Tools the user allowed while the app is open. */
	const allowed = new Set<string>();
	const title = typeof app.tool.title === "string" ? app.tool.title : app.tool.name;

	const bar = h("div", { class: "mcp-view-bar", hidden: true });
	const questionSlot = h("div");
	const signInSlot = h("div");
	const iframe = h("iframe", {
		title,
		src,
		sandbox: `allow-scripts allow-forms${ownSite ? " allow-same-origin" : ""}`,
		allow: app.page.permissions.map((name) => `${ALLOW[name]} *`).join("; "),
	});
	const el = h("div", null, bar, questionSlot, signInSlot, iframe);

	const ask = (question: Omit<Question, "answers">) =>
		new Promise<void>((resolve, reject) => {
			const answer = (yes: boolean) => (yes ? resolve() : reject(new Error("The user did not allow this")));
			const same = questions.find((other) => other.title === question.title && other.detail === question.detail);
			questions = same
				? questions.map((other) => (other === same ? { ...other, answers: [...other.answers, answer] } : other))
				: [...questions, { ...question, answers: [answer] }];
			drawQuestion();
		});

	let questionCard: View | undefined;
	let questionDrawn = "";
	function drawQuestion() {
		const question = questions[0];
		const shownTitle =
			question &&
			(question.answers.length > 1 ? `${question.title} (${question.answers.length} times)` : question.title);
		const signature = question
			? JSON.stringify([shownTitle, question.detail, question.yes, Boolean(question.onAlways)])
			: "";
		if (signature === questionDrawn) return;
		questionDrawn = signature;
		questionCard?.dispose();
		questionCard = undefined;
		questionSlot.replaceChildren();
		if (!question || !shownTitle) return;
		questionCard = card({
			title: shownTitle,
			detail: question.detail,
			yes: question.yes,
			onAlways:
				question.onAlways &&
				(() => {
					const current = questions[0];
					if (!current) return;
					current.onAlways?.();
					const others = questions.filter((other) => other !== current && other.title === current.title);
					questions = questions.filter((other) => !others.includes(other));
					for (const other of others) for (const answer of other.answers) answer(true);
				}),
			onAnswer: (yes) => {
				const current = questions[0];
				if (!current) return;
				questions = questions.filter((candidate) => candidate !== current);
				drawQuestion();
				for (const answer of current.answers) answer(yes);
			},
		});
		questionSlot.append(questionCard.el);
	}
	scope.add(() => questionCard?.dispose());

	let signInCard: View | undefined;
	function drawSignIns() {
		if (signIns.length > 0 && !signInCard) {
			const signIn = mcpSignIn(app.server, { onDone: () => answerSignIns(true) });
			const shown = card({
				title: `This app needs you to sign in to "${app.server}".`,
				yes: "I have signed in",
				no: "Not now",
				children: signIn.el,
				onAnswer: (signedIn) => answerSignIns(signedIn),
			});
			signInCard = {
				el: shown.el,
				dispose: () => {
					shown.dispose();
					signIn.dispose();
				},
			};
			signInSlot.append(signInCard.el);
		} else if (signIns.length === 0 && signInCard) {
			signInCard.dispose();
			signInCard = undefined;
			signInSlot.replaceChildren();
		}
	}
	const answerSignIns = (signedIn: boolean) => {
		const waiting = signIns;
		signIns = [];
		drawSignIns();
		for (const answer of waiting) answer(signedIn);
	};
	scope.add(() => signInCard?.dispose());

	const leave = () => setMode("inline");
	const changeMode = (next: DisplayMode): DisplayMode => {
		if (next !== "inline") {
			if (putBack !== leave) putBack?.();
			putBack = leave;
		} else if (putBack === leave) putBack = undefined;
		setMode(next);
		return next;
	};
	scope.add(() => {
		if (putBack === leave) putBack = undefined;
	});

	function setMode(next: DisplayMode) {
		mode = next;
		drawMode();
		pushContext();
	}

	function drawMode() {
		const inline = mode === "inline";
		el.className = cn("mcp-view-frame", mode === "fullscreen" && "fullscreen pt-safe", mode === "pip" && "pip");
		iframe.className = cn("mcp-view-iframe", inline && app.page.border === true && "bordered", !inline && "fill");
		iframe.style.height = inline ? `${height}px` : "";
		const showBar = modes.some((other) => other !== "inline") || !inline;
		bar.hidden = !showBar;
		if (!showBar) return bar.replaceChildren();
		fill(
			bar,
			h("span", { class: "truncate grow" }, `${title} · ${app.server}`),
			modes.includes("pip") &&
				mode !== "pip" &&
				iconButton("Keep it in sight", PictureInPicture2, () => changeMode("pip"), { size: 3.5 }),
			modes.includes("fullscreen") &&
				mode !== "fullscreen" &&
				iconButton("Full screen", Maximize2, () => changeMode("fullscreen"), { size: 3.5 }),
			!inline &&
				iconButton("Back to the chat", mode === "pip" ? X : Minimize2, () => changeMode("inline"), { size: 3.5 }),
		);
	}

	function context(): HostContext {
		const theme = dark.matches() ? "dark" : "light";
		return {
			theme,
			// `theme` decides what the variables are.
			styles: hostStyles(),
			displayMode: mode,
			containerDimensions:
				mode === "inline"
					? { ...(size.width ? { width: size.width } : {}), maxHeight: MAX_HEIGHT }
					: { width: size.width, height: size.height },
			locale: navigator.language,
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			platform: touch.matches() ? "mobile" : "web",
			userAgent: "tiny-assistant",
			deviceCapabilities: { touch: touch.matches(), hover: hover.matches() },
			safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
		};
	}
	const contextKey = () => JSON.stringify([dark.matches(), palette(), mode, size, touch.matches(), hover.matches()]);
	let contextSent = contextKey();
	function pushContext() {
		const key = contextKey();
		if (key === contextSent) return;
		contextSent = key;
		host.setContext(context());
	}

	const askServer = async (method: McpAppRequest["method"], params: Record<string, unknown>): Promise<object> => {
		let request: McpAppRequest = { method, params };
		for (;;) {
			const answer = await client.askMcpServer(app.server, request);
			if ("result" in answer) return answer.result;
			if ("signIn" in answer) {
				const signedIn = await new Promise<boolean>((resolve) => {
					signIns = [...signIns, resolve];
					drawSignIns();
				});
				if (!signedIn) throw new Error("The user did not sign in");
				continue;
			}
			const tool = String(params.name);
			const args = JSON.stringify(params.arguments ?? {}, null, 2);
			if (!allowed.has(tool))
				await ask({
					title: `This app wants to run "${tool}". It may change something.`,
					...(args !== "{}" ? { detail: args } : {}),
					yes: "Allow",
					onAlways: () => allowed.add(tool),
				});
			request = { ...request, approved: true };
		}
	};

	const actions: HostActions = {
		onHeight: (value) => {
			height = Math.min(MAX_HEIGHT, Math.ceil(value));
			if (mode === "inline") iframe.style.height = `${height}px`;
		},
		onModes: (value) => {
			modes = value;
			drawMode();
		},
		onClose: () => void host.close().then(onClosed),
		setMode: changeMode,
		openLink: async (url) => {
			await ask({ title: "This app wants to open a page.", detail: url, yes: "Open" });
			window.open(url, "_blank", "noopener,noreferrer");
		},
		download: async (files) => {
			const names = files.map((file) => (file instanceof File ? file.name : file.uri)).join("\n");
			await ask({ title: "This app wants to give you a file.", detail: names, yes: "Save" });
			await save(files, async (uri) => {
				const { contents } = (await askServer("resources/read", { uri })) as { contents: object[] };
				return downloadsOf(contents.map((resource) => ({ type: "resource", resource })));
			});
		},
		sendMessage: async ({ text, files }: Message) => {
			const detail = [text, ...files.map((file) => `📎 ${file.name}`)].filter(Boolean).join("\n");
			await ask({ title: "This app wants to send this message for you.", detail, yes: "Send" });
			const uploads = files.length > 0 ? await client.upload(files) : [];
			const sent = await client.send(
				sessionId,
				text,
				"followUp",
				uploads.map((upload) => upload.id),
			);
			if (!sent) throw new Error("The message could not be sent");
		},
		setModelContext: (text) =>
			client.setAppContext(sessionId, callId, { server: app.server, tool: app.tool.name, text }),
		askServer,
	};

	// The host listens before the frame is in the page, so before it can load.
	const host = new McpAppHost({
		app,
		callId,
		call: firstCall,
		context: context(),
		actions,
		post: (message) => iframe.contentWindow?.postMessage(message, "*"),
	});
	scope.listen(window, "message", (event) => {
		if (event.source === iframe.contentWindow) host.receive(event.data);
	});
	scope.add(() => void host.close());

	const resize = new ResizeObserver(([entry]) => {
		const { width, height } = entry!.contentRect;
		size = { width: Math.round(width), height: Math.round(height) };
		pushContext();
	});
	resize.observe(iframe);
	scope.add(() => resize.disconnect());
	for (const query of [dark, touch, hover]) scope.add(query.onChange(pushContext));
	scope.add(onPalette(pushContext));

	drawMode();
	return {
		el,
		update: (call) => host.update(call),
		dispose: () => scope.dispose(),
	};
}
