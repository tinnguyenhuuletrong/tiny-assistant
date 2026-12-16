import type { McpToolDetails, McpViewData, ToolState } from "@tiny/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { McpViewHost } from "../../lib/mcpHost.ts";
import { useMediaQuery } from "../../lib/media.ts";
import { useServerState } from "../../lib/store.ts";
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
				<Frame data={data} args={tool.args} port={port} title={tool.name} />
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

function Frame({
	data,
	args,
	port,
	title,
}: {
	data: McpViewData;
	args: Record<string, unknown>;
	port: number;
	title: string;
}) {
	const frame = useRef<HTMLIFrameElement>(null);
	const host = useRef<McpViewHost | null>(null);
	const [height, setHeight] = useState(FIRST_HEIGHT);
	const theme = useMediaQuery("(prefers-color-scheme: dark)") ? "dark" : "light";
	const origin = `${location.protocol}//${location.hostname}:${port}`;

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

	return (
		<iframe
			ref={frame}
			title={title}
			src={`${origin}/?csp=${encodeURIComponent(JSON.stringify(data.page.csp))}`}
			sandbox="allow-scripts allow-same-origin allow-forms"
			className="block w-full border-0"
			style={{ height }}
		/>
	);
}
