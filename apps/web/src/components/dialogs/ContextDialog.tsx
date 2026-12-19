import type { ContextReport, ContextSwitch } from "@tiny/core";
import { useCallback, useEffect, useState } from "react";
import { client } from "../../lib/client.ts";
import { cn, formatTokens } from "../../lib/format.ts";
import { attempt } from "../../lib/toast.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Spinner } from "../ui/Spinner.tsx";

const SOURCES: Record<ContextReport["source"], string> = {
	estimate: "Counted by tiny from the next request, about four characters a token.",
	engine: "As the engine reported it after its last turn.",
	none: "The engine has not reported its context yet: it does after a turn.",
};

/**
 * What the chat's model sees, one row per block with its size, and what the chat can switch: its MCP servers and its
 * project's instructions file. A switch applies from the next turn.
 */
export function ContextDialog({ sessionId, busy, onClose }: { sessionId: number; busy: boolean; onClose: () => void }) {
	const [report, setReport] = useState<ContextReport | null>(null);
	const load = useCallback(() => void attempt(async () => setReport(await client.context(sessionId))), [sessionId]);
	// Again when a turn ends: the context changed.
	useEffect(() => {
		if (!busy) load();
	}, [busy, load]);

	const flip = async (item: ContextSwitch) => {
		await attempt(() =>
			client.updateSession(
				sessionId,
				item.kind === "mcp" ? { connectors: { [item.name]: !item.on } } : { projectFiles: !item.on },
			),
		);
		load();
	};

	const scale = report ? Math.max(report.window ?? 0, report.total, 1) : 1;
	return (
		<Dialog title="Context" onClose={onClose}>
			{!report ? (
				<div className="flex justify-center p-8">
					<Spinner />
				</div>
			) : (
				<div className="flex flex-col gap-4 overflow-y-auto p-4 text-sm">
					<div>
						<div className="flex items-baseline justify-between gap-2">
							<span className="font-medium">
								{formatTokens(report.total)} tokens
								{report.window ? <span className="text-muted"> of {formatTokens(report.window)}</span> : null}
							</span>
							{report.window ? (
								<span className="text-muted text-xs">{Math.round((report.total / report.window) * 100)}%</span>
							) : null}
						</div>
						<div className="mt-1.5 h-2 overflow-hidden rounded-full bg-surface-2">
							<div className="h-full bg-accent" style={{ width: `${(report.total / scale) * 100}%` }} />
						</div>
						<p className="mt-1.5 text-faint text-xs">{SOURCES[report.source]}</p>
					</div>
					{report.rows.length > 0 && (
						<ul className="flex flex-col gap-2">
							{report.rows.map((row) => (
								<li key={row.label} title={row.detail}>
									<div className="flex items-baseline justify-between gap-2">
										<span className="truncate">{row.label}</span>
										<span className="shrink-0 text-muted text-xs tabular-nums">{formatTokens(row.tokens)}</span>
									</div>
									<div className="mt-1 h-1 overflow-hidden rounded-full bg-surface-2">
										<div
											className="h-full bg-muted/60"
											style={{ width: `${Math.max((row.tokens / Math.max(report.total, 1)) * 100, 0.5)}%` }}
										/>
									</div>
									{row.detail && <p className="mt-0.5 truncate text-faint text-xs">{row.detail}</p>}
								</li>
							))}
						</ul>
					)}
					{report.switches.length > 0 && (
						<div>
							<h3 className="mb-1.5 font-medium text-muted text-xs uppercase tracking-wide">In this chat</h3>
							<ul className="flex flex-col">
								{report.switches.map((item) => (
									<li key={`${item.kind}:${item.name}`}>
										<label className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-surface-2">
											<input
												type="checkbox"
												checked={item.on}
												onChange={() => void flip(item)}
												className="size-4 accent-[var(--color-accent)]"
											/>
											<span className={cn("min-w-0 flex-1 truncate", !item.on && "text-muted")}>
												{item.kind === "mcp" ? `MCP: ${item.name}` : `Project files: ${item.name}`}
											</span>
											{item.tokens !== undefined && (
												<span className="shrink-0 text-faint text-xs tabular-nums">~{formatTokens(item.tokens)}</span>
											)}
										</label>
									</li>
								))}
							</ul>
							<p className="mt-1 text-faint text-xs">A change applies from the next turn.</p>
						</div>
					)}
				</div>
			)}
		</Dialog>
	);
}
