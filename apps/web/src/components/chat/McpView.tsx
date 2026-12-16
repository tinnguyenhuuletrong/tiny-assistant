import type { McpToolDetails, McpViewData, ToolState } from "@tiny/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { McpViewHost } from "../../lib/mcpHost.ts";
import { useMediaQuery } from "../../lib/media.ts";
import { useServerState } from "../../lib/store.ts";
import { Button } from "../ui/Button.tsx";
import { Spinner } from "../ui/Spinner.tsx";

/** Until the view says how tall it is. */
const FIRST_HEIGHT = 240;
/** Taller content scrolls inside the view. */
const MAX_HEIGHT = 1200;

/** The stored result's ID, when the tool has a view for it. */
export function viewOf(tool: ToolState): string | undefined {
	return (tool.details as Partial<McpToolDetails> | undefined)?.mcp?.view;
}

/** An MCP tool's result, drawn by the page its server brings (MCP Apps), in the sandbox. Loads when scrolled near. */
export function McpView({ id, tool }: { id: string; tool: ToolState }) {
	const port = useServerState()?.sandboxPort;
	const box = useRef<HTMLDivElement>(null);
	const [near, setNear] = useState(false);
	const [data, setData] = useState<McpViewData | null>(null);
	const [error, setError] = useState<string | null>(null);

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
		client.mcpView(id).then(
			(value) => current && setData(value),
			(reason) => current && setError(reason instanceof Error ? reason.message : String(reason)),
		);
		return () => {
			current = false;
		};
	}, [near, id]);

	if (!port) return null;
	return (
		<div ref={box} className="border-border border-t bg-bg p-2">
			{data ? (
				<Frame id={id} data={data} args={tool.args} port={port} title={tool.name} />
			) : error ? (
				<div className="px-3 py-2 text-muted text-xs">The chart cannot be shown: {error}</div>
			) : (
				<div className="flex items-center justify-center" style={{ height: FIRST_HEIGHT }}>
					<Spinner className="size-4 text-muted" />
				</div>
			)}
		</div>
	);
}

/** Calls of one tool that wait for the user's answer. */
type Question = { tool: string; args: Record<string, unknown>; answers: ((allowed: boolean) => void)[] };

/** Asks whether the chart may run a tool that its server does not mark as read-only. */
function Ask({ question, onAnswer }: { question: Question; onAnswer: (allowed: boolean) => void }) {
	const args = JSON.stringify(question.args, null, 2);
	const count = question.answers.length;
	return (
		<div className="mb-2 rounded-lg border border-warn/40 bg-surface p-3 text-sm">
			<div>
				This chart wants to run <code className="font-mono text-xs">{question.tool}</code>
				{count > 1 && ` (${count} times)`}. It may change something.
			</div>
			{args !== "{}" && (
				<pre className="scrollbar-thin mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-muted">
					{args}
				</pre>
			)}
			<div className="mt-2 flex gap-2">
				<Button variant="primary" onClick={() => onAnswer(true)}>
					Allow
				</Button>
				<Button onClick={() => onAnswer(false)}>Don't allow</Button>
			</div>
		</div>
	);
}

function Frame({
	id,
	data,
	args,
	port,
	title,
}: {
	id: string;
	data: McpViewData;
	args: Record<string, unknown>;
	port: number;
	title: string;
}) {
	const frame = useRef<HTMLIFrameElement>(null);
	const host = useRef<McpViewHost | null>(null);
	const [height, setHeight] = useState(FIRST_HEIGHT);
	const [questions, setQuestions] = useState<Question[]>([]);
	const theme = useMediaQuery("(prefers-color-scheme: dark)") ? "dark" : "light";
	const origin = `${location.protocol}//${location.hostname}:${port}`;

	const ask = (tool: string, args: Record<string, unknown>) =>
		new Promise<boolean>((answer) =>
			setQuestions((all) => {
				const waiting = all.find((question) => question.tool === tool);
				if (!waiting) return [...all, { tool, args, answers: [answer] }];
				return all.map((question) =>
					question === waiting ? { ...question, answers: [...question.answers, answer] } : question,
				);
			}),
		);

	// The view gets its data once; only the theme changes later, below. A layout effect listens before the frame can load.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new view for new data only
	useLayoutEffect(() => {
		const current = new McpViewHost({
			data,
			args,
			theme,
			post: (message) => frame.current?.contentWindow?.postMessage(message, origin),
			onHeight: (value) => setHeight(Math.min(MAX_HEIGHT, Math.ceil(value))),
			openLink: (url) => {
				if (!window.confirm(`Open this page?\n\n${url}`)) return false;
				window.open(url, "_blank", "noopener,noreferrer");
				return true;
			},
			callTool: async (tool, callArgs) => {
				const call = { tool, arguments: callArgs };
				let outcome = await client.callFromMcpView(id, call);
				if ("ask" in outcome) {
					if (!(await ask(tool, callArgs))) throw new Error("The user did not allow this");
					outcome = await client.callFromMcpView(id, { ...call, approved: true });
				}
				if ("ask" in outcome) throw new Error("Not allowed");
				return outcome.result;
			},
		});
		host.current = current;
		const onMessage = (event: MessageEvent) => {
			if (event.source === frame.current?.contentWindow && event.origin === origin) current.receive(event.data);
		};
		window.addEventListener("message", onMessage);
		return () => {
			window.removeEventListener("message", onMessage);
			current.close();
		};
	}, [data, origin]);

	useEffect(() => host.current?.setTheme(theme), [theme]);

	const question = questions[0];
	return (
		<>
			{question && (
				<Ask
					question={question}
					onAnswer={(allowed) => {
						setQuestions((all) => all.filter((candidate) => candidate !== question));
						for (const answer of question.answers) answer(allowed);
					}}
				/>
			)}
			<iframe
				ref={frame}
				title={title}
				src={`${origin}/?csp=${encodeURIComponent(JSON.stringify(data.page.csp))}`}
				sandbox="allow-scripts allow-same-origin allow-forms"
				className="block w-full border-0"
				style={{ height }}
			/>
		</>
	);
}
