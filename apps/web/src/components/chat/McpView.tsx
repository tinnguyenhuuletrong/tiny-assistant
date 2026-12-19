import type { McpApp, McpAppPermission, McpAppRequest, McpToolDetails, McpViewData, ToolState } from "@tiny/core";
import { Maximize2, Minimize2, PictureInPicture2, X } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { cn } from "../../lib/format.ts";
import { type Download, downloadsOf, type Message } from "../../lib/mcpContent.ts";
import { type AppCall, type DisplayMode, type HostActions, type HostContext, McpAppHost } from "../../lib/mcpHost.ts";
import { hostStyles } from "../../lib/mcpStyles.ts";
import { useMediaQuery } from "../../lib/media.ts";
import { saveFile } from "../../lib/saveFile.ts";
import { useServerState } from "../../lib/store.ts";
import { McpSignIn } from "../McpSignIn.tsx";
import { Button, IconButton } from "../ui/Button.tsx";
import { Spinner } from "../ui/Spinner.tsx";

/** Until the app says how tall it is. */
const FIRST_HEIGHT = 240;
/** Taller content scrolls inside the app. */
const MAX_HEIGHT = 1200;

/**
 * Whether apps get a site of their own (see apps/server/src/mcp/sandbox.ts): only on the daemon's own machine, in a
 * browser that knows the names in `.localhost`. Undefined: not known yet.
 */
let ownSites: Promise<boolean> | undefined;

function useOwnSites(port: number | null | undefined): boolean | undefined {
	const [known, setKnown] = useState<boolean>();
	useEffect(() => {
		if (!port) return;
		ownSites ??= ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)
			? fetch(`${location.protocol}//mcp.localhost:${port}/`, { mode: "no-cors" }).then(
					() => true,
					() => false,
				)
			: Promise.resolve(false);
		void ownSites.then(setKnown);
	}, [port]);
	return known;
}

function addressOf({ page }: McpApp, port: number, ownSite: boolean): string {
	const host = ownSite ? `${page.site}.localhost` : location.hostname;
	return `${location.protocol}//${host}:${port}/${page.key}`;
}

const detailsOf = (tool: ToolState) => (tool.details as Partial<McpToolDetails> | undefined)?.mcp;

/** Whether the tool's app has something to show: a stored result, or a call that is being written or runs. */
export function useHasApp(tool: ToolState): boolean {
	const state = useServerState();
	if (!state?.sandboxPort) return false;
	if (detailsOf(tool)?.view) return true;
	const live = tool.writing === true || tool.status === "running" || tool.status === "parked";
	return live && state.tools.some((info) => info.name === tool.name && info.app === true);
}

/** Shown under a call that failed because the server wants a sign-in, as long as it does. */
export function SignInHint({ tool }: { tool: ToolState }) {
	const name = detailsOf(tool)?.signIn ? detailsOf(tool)?.server : undefined;
	const server = useServerState()?.mcp.find((candidate) => candidate.name === name);
	if (!server || !(server.state === "sign-in" || server.wantsSignIn)) return null;
	return (
		<div className="border-border border-t px-3 py-2 text-sm">
			"{server.name}" needs you to sign in for this. Then ask again.
			<McpSignIn name={server.name} />
		</div>
	);
}

/**
 * An MCP tool's call, drawn by the page its server brings (MCP Apps), in the sandbox. Loads when scrolled near. It is
 * there from the moment the model writes the call, and gets the result when it comes.
 */
export function McpView({ tool, sessionId }: { tool: ToolState; sessionId: number }) {
	const port = useServerState()?.sandboxPort;
	const box = useRef<HTMLDivElement>(null);
	const ran = useRef(false);
	const [near, setNear] = useState(false);
	const [app, setApp] = useState<McpApp | null>(null);
	const [result, setResult] = useState<McpViewData["result"] | undefined>(undefined);
	const [error, setError] = useState<string | null>(null);
	const [closed, setClosed] = useState(false);
	const view = detailsOf(tool)?.view;
	const { name } = tool;

	useEffect(() => {
		if (!box.current) return;
		const observer = new IntersectionObserver(([entry]) => entry?.isIntersecting && setNear(true), {
			rootMargin: "600px",
		});
		observer.observe(box.current);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (!near) return;
		let current = true;
		const load = view
			? client.mcpView(view).then((data) => {
					if (!current) return;
					setResult(data.result);
					// The app that followed the call goes on.
					setApp((app) => app ?? data);
				})
			: client.mcpApp(name).then((data) => {
					if (current) setApp((app) => app ?? data);
				});
		load.catch((reason) => current && setError(reason instanceof Error ? reason.message : String(reason)));
		return () => {
			current = false;
		};
	}, [near, view, name]);

	const running = tool.status === "running" || tool.status === "parked";
	if (running) ran.current = true;
	const stopped = tool.status === "pending" && ran.current && !tool.writing;
	const call: AppCall = {
		args: tool.args,
		...(tool.writing ? { writing: true } : {}),
		...(result ? { result } : {}),
		...(stopped ? { cancelled: "The user stopped it" } : {}),
	};

	const ownSite = useOwnSites(port);
	if (!port) return null;
	return (
		<div ref={box} className="border-border border-t bg-bg p-2">
			{ownSite === undefined ? null : closed ? (
				<div className="flex items-center gap-2 px-3 py-1 text-muted text-xs">
					The app is closed.
					<button type="button" className="underline hover:text-fg" onClick={() => setClosed(false)}>
						Open it again
					</button>
				</div>
			) : error ? (
				<div className="px-3 py-2 text-muted text-xs">The app cannot be shown: {error}</div>
			) : app ? (
				<Permitted app={app}>
					{(page) => (
						<Frame
							app={page}
							call={call}
							callId={tool.callId}
							sessionId={sessionId}
							src={addressOf(page, port, ownSite)}
							ownSite={ownSite}
							onClosed={() => setClosed(true)}
						/>
					)}
				</Permitted>
			) : (
				<div className="flex items-center justify-center" style={{ height: FIRST_HEIGHT }}>
					<Spinner className="size-4 text-muted" />
				</div>
			)}
		</div>
	);
}

/** What an app may only get when the user says yes. Writing the clipboard is one: an app could swap what you paste. */
const DEVICES: Partial<Record<McpAppPermission, string>> = {
	camera: "your camera",
	microphone: "your microphone",
	geolocation: "your location",
	clipboardWrite: "your clipboard (to write to it)",
};

/** The user's answers until the page is reloaded. The browser asks only once for all apps, so tiny asks for each server. */
const permitted = new Map<string, boolean>();

/** Asks before an app gets the camera, the microphone, the location, or the clipboard. */
function Permitted({ app, children }: { app: McpApp; children: (app: McpApp) => ReactNode }) {
	const devices = app.page.permissions.filter((name) => DEVICES[name]);
	const key = `${app.server}:${devices.join()}`;
	const [answer, setAnswer] = useState(() => (devices.length === 0 ? true : permitted.get(key)));
	const page = useMemo(() => {
		if (answer) return app;
		return { ...app, page: { ...app.page, permissions: app.page.permissions.filter((name) => !DEVICES[name]) } };
	}, [app, answer]);
	if (answer !== undefined) return children(page);
	const decide = (allowed: boolean) => {
		permitted.set(key, allowed);
		setAnswer(allowed);
	};
	return (
		<Card
			title={`This app of "${app.server}" wants to use ${devices.map((name) => DEVICES[name]).join(" and ")}.`}
			yes="Allow"
			no="Open without"
			onAnswer={decide}
		/>
	);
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

function Card({
	title,
	detail,
	yes,
	no = "Don't allow",
	onAlways,
	children,
	onAnswer,
}: {
	title: string;
	detail?: string | undefined;
	yes: string;
	no?: string;
	onAlways?: (() => void) | undefined;
	children?: ReactNode;
	onAnswer: (allowed: boolean) => void;
}) {
	// The app decides when a card appears and how tall it is, so it could put a button under the pointer just before a
	// click it expects. The buttons take clicks only after a moment, and only clicks that also started after it.
	const [armed, setArmed] = useState(false);
	const armedAt = useRef(Number.POSITIVE_INFINITY);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new question (another title, detail, or button) re-arms.
	useEffect(() => {
		setArmed(false);
		armedAt.current = Number.POSITIVE_INFINITY;
		const timer = setTimeout(() => {
			armedAt.current = performance.now();
			setArmed(true);
		}, ARM_DELAY_MS);
		return () => clearTimeout(timer);
	}, [title, detail, yes]);
	const pressed = useRef(0);
	const guard = (action: () => void) => ({
		disabled: !armed,
		onPointerDown: (event: { timeStamp: number }) => {
			pressed.current = event.timeStamp;
		},
		onClick: (event: { detail: number }) => {
			// A pointer click whose press began before the buttons were ready is not an answer (keyboard: detail 0).
			if (event.detail > 0 && pressed.current < armedAt.current) return;
			action();
		},
	});
	return (
		<div className="sticky top-2 z-10 mb-2 rounded-lg border border-warn/40 bg-surface p-3 text-sm shadow-md">
			<div>{title}</div>
			{detail && (
				<pre className="scrollbar-thin mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-muted">
					{detail}
				</pre>
			)}
			{children}
			<div className="mt-2 flex flex-wrap gap-2">
				<Button variant={children ? "secondary" : "primary"} {...guard(() => onAnswer(true))}>
					{yes}
				</Button>
				{onAlways && (
					<Button
						{...guard(() => {
							onAlways();
							onAnswer(true);
						})}
					>
						Always, while this app is open
					</Button>
				)}
				<Button {...guard(() => onAnswer(false))}>{no}</Button>
			</div>
		</div>
	);
}

/** How long the buttons of a card wait before they take a click. */
const ARM_DELAY_MS = 600;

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

function Frame({
	app,
	call,
	callId,
	sessionId,
	src,
	ownSite,
	onClosed,
}: {
	app: McpApp;
	call: AppCall;
	callId: string;
	sessionId: number;
	src: string;
	ownSite: boolean;
	onClosed: () => void;
}) {
	const frame = useRef<HTMLIFrameElement>(null);
	const host = useRef<McpAppHost | null>(null);
	const [height, setHeight] = useState(FIRST_HEIGHT);
	const [size, setSize] = useState({ width: 0, height: 0 });
	const [modes, setModes] = useState<DisplayMode[]>([]);
	const [mode, setMode] = useState<DisplayMode>("inline");
	const [questions, setQuestions] = useState<Question[]>([]);
	/** Requests that wait until the user signed in to the server. */
	/** Tools the user allowed while the app is open. */
	const allowed = useRef(new Set<string>());
	const [signIns, setSignIns] = useState<((signedIn: boolean) => void)[]>([]);
	const dark = useMediaQuery("(prefers-color-scheme: dark)");
	const touch = useMediaQuery("(pointer: coarse)");
	const hover = useMediaQuery("(hover: hover)");
	const title = typeof app.tool.title === "string" ? app.tool.title : app.tool.name;

	const ask = (question: Omit<Question, "answers">) =>
		new Promise<void>((resolve, reject) => {
			const answer = (allowed: boolean) => (allowed ? resolve() : reject(new Error("The user did not allow this")));
			setQuestions((all) => {
				const same = all.find((other) => other.title === question.title && other.detail === question.detail);
				if (!same) return [...all, { ...question, answers: [answer] }];
				return all.map((other) => (other === same ? { ...other, answers: [...other.answers, answer] } : other));
			});
		});

	const changeMode = (next: DisplayMode): DisplayMode => {
		if (next !== "inline") {
			if (putBack !== leave) putBack?.();
			putBack = leave;
		} else if (putBack === leave) putBack = undefined;
		setMode(next);
		return next;
	};
	const [leave] = useState(() => () => setMode("inline"));
	useEffect(
		() => () => {
			if (putBack === leave) putBack = undefined;
		},
		[leave],
	);

	const askServer = async (method: McpAppRequest["method"], params: Record<string, unknown>): Promise<object> => {
		let request: McpAppRequest = { method, params };
		for (;;) {
			const answer = await client.askMcpServer(app.server, request);
			if ("result" in answer) return answer.result;
			if ("signIn" in answer) {
				const signedIn = await new Promise<boolean>((resolve) => setSignIns((all) => [...all, resolve]));
				if (!signedIn) throw new Error("The user did not sign in");
				continue;
			}
			const tool = String(params.name);
			const args = JSON.stringify(params.arguments ?? {}, null, 2);
			if (!allowed.current.has(tool))
				await ask({
					title: `This app wants to run "${tool}". It may change something.`,
					...(args !== "{}" ? { detail: args } : {}),
					yes: "Allow",
					onAlways: () => allowed.current.add(tool),
				});
			request = { ...request, approved: true };
		}
	};

	const actions: HostActions = {
		onHeight: (value) => setHeight(Math.min(MAX_HEIGHT, Math.ceil(value))),
		onModes: setModes,
		onClose: () => void host.current?.close().then(onClosed),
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
	// The host lives as long as the app, the actions as long as a render.
	const latest = useRef(actions);
	latest.current = actions;

	const context = useMemo((): HostContext => {
		const theme = dark ? "dark" : "light";
		return {
			theme,
			// `theme` decides what the variables are.
			styles: theme && hostStyles(),
			displayMode: mode,
			containerDimensions:
				mode === "inline"
					? { ...(size.width ? { width: size.width } : {}), maxHeight: MAX_HEIGHT }
					: { width: size.width, height: size.height },
			locale: navigator.language,
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			platform: touch ? "mobile" : "web",
			userAgent: "tiny-assistant",
			deviceCapabilities: { touch, hover },
			safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
		};
	}, [dark, mode, size, touch, hover]);

	// A layout effect listens before the frame can load.
	// biome-ignore lint/correctness/useExhaustiveDependencies: one host per app; what changes later is told below
	useLayoutEffect(() => {
		const current = new McpAppHost({
			app,
			callId,
			call,
			context,
			actions: {
				onHeight: (value) => latest.current.onHeight(value),
				onModes: (value) => latest.current.onModes(value),
				onClose: () => latest.current.onClose(),
				setMode: (value) => latest.current.setMode(value),
				openLink: (url) => latest.current.openLink(url),
				download: (files) => latest.current.download(files),
				sendMessage: (message) => latest.current.sendMessage(message),
				setModelContext: (text) => latest.current.setModelContext(text),
				askServer: (method, params) => latest.current.askServer(method, params),
			},
			post: (message) => frame.current?.contentWindow?.postMessage(message, "*"),
		});
		host.current = current;
		const onMessage = (event: MessageEvent) => {
			if (event.source === frame.current?.contentWindow) current.receive(event.data);
		};
		window.addEventListener("message", onMessage);
		return () => {
			window.removeEventListener("message", onMessage);
			void current.close();
		};
	}, [app]);

	useEffect(() => host.current?.setContext(context), [context]);
	useEffect(() => host.current?.update(call));

	useEffect(() => {
		if (!frame.current) return;
		const observer = new ResizeObserver(([entry]) => {
			const { width, height } = entry!.contentRect;
			setSize({ width: Math.round(width), height: Math.round(height) });
		});
		observer.observe(frame.current);
		return () => observer.disconnect();
	}, []);

	const answerSignIns = (signedIn: boolean) => {
		setSignIns([]);
		for (const answer of signIns) answer(signedIn);
	};
	const question = questions[0];
	const inline = mode === "inline";
	const { border } = app.page;
	return (
		<div
			className={cn(
				mode === "fullscreen" && "fixed inset-0 z-40 flex flex-col bg-bg pt-safe",
				mode === "pip" &&
					"fixed right-4 bottom-32 z-30 flex h-80 w-[min(26rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-border-strong bg-bg shadow-xl",
			)}
		>
			{(modes.some((other) => other !== "inline") || !inline) && (
				<div className="flex h-8 shrink-0 items-center gap-1 px-1 text-muted text-xs">
					<span className="min-w-0 flex-1 truncate px-1">
						{title} · {app.server}
					</span>
					{modes.includes("pip") && mode !== "pip" && (
						<IconButton label="Keep it in sight" onClick={() => changeMode("pip")}>
							<PictureInPicture2 className="size-3.5" />
						</IconButton>
					)}
					{modes.includes("fullscreen") && mode !== "fullscreen" && (
						<IconButton label="Full screen" onClick={() => changeMode("fullscreen")}>
							<Maximize2 className="size-3.5" />
						</IconButton>
					)}
					{!inline && (
						<IconButton label="Back to the chat" onClick={() => changeMode("inline")}>
							{mode === "pip" ? <X className="size-3.5" /> : <Minimize2 className="size-3.5" />}
						</IconButton>
					)}
				</div>
			)}
			{question && (
				<Card
					title={question.answers.length > 1 ? `${question.title} (${question.answers.length} times)` : question.title}
					detail={question.detail}
					yes={question.yes}
					onAlways={
						question.onAlways &&
						(() => {
							question.onAlways?.();
							const others = questions.filter((other) => other !== question && other.title === question.title);
							setQuestions((all) => all.filter((other) => !others.includes(other)));
							for (const other of others) for (const answer of other.answers) answer(true);
						})
					}
					onAnswer={(allowed) => {
						setQuestions((all) => all.filter((candidate) => candidate !== question));
						for (const answer of question.answers) answer(allowed);
					}}
				/>
			)}
			{signIns.length > 0 && (
				<Card
					title={`This app needs you to sign in to "${app.server}".`}
					yes="I have signed in"
					no="Not now"
					onAnswer={answerSignIns}
				>
					<McpSignIn name={app.server} onDone={() => answerSignIns(true)} />
				</Card>
			)}
			<iframe
				ref={frame}
				title={title}
				src={src}
				sandbox={`allow-scripts allow-forms${ownSite ? " allow-same-origin" : ""}`}
				allow={app.page.permissions.map((name) => `${ALLOW[name]} *`).join("; ")}
				className={cn(
					"block w-full",
					inline && border === true ? "rounded-lg border border-border bg-surface" : "border-0",
					!inline && "min-h-0 flex-1",
				)}
				style={inline ? { height } : undefined}
			/>
		</div>
	);
}
