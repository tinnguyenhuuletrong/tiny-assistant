import type { McpServerInfo, McpServerState } from "@tiny/core";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { client } from "../../lib/client.ts";
import { cn } from "../../lib/format.ts";
import { useServerState } from "../../lib/store.ts";
import { attempt } from "../../lib/toast.ts";
import { IconButton } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";

const STATES: Record<McpServerState, { label: string; dot: string }> = {
	ready: { label: "Connected", dot: "bg-success" },
	connecting: { label: "Connecting…", dot: "animate-pulse bg-warn" },
	"sign-in": { label: "Needs a sign-in", dot: "bg-warn" },
	failed: { label: "Not connected, trying again", dot: "bg-danger" },
};

function Server({ server }: { server: McpServerInfo }) {
	const [busy, setBusy] = useState(false);
	const reconnect = async () => {
		setBusy(true);
		await attempt(() => client.reconnectMcpServer(server.name));
		setBusy(false);
	};
	const state = STATES[server.state];
	return (
		<li className="flex items-start gap-3 px-4 py-3">
			<span className={cn("mt-1.5 size-2 shrink-0 rounded-full", state.dot)} />
			<div className="min-w-0 flex-1 text-sm">
				<div className="truncate font-medium">{server.name}</div>
				{server.description && <div className="text-muted text-xs">{server.description}</div>}
				<div className="truncate text-faint text-xs">{server.address}</div>
				<div className="mt-1 text-muted text-xs">
					{state.label}
					{server.tools > 0 && ` · ${server.tools} tools`}
				</div>
				{server.reason && <div className="mt-1 break-words text-danger text-xs">{server.reason}</div>}
			</div>
			<IconButton label={`Reconnect ${server.name}`} disabled={busy} onClick={() => void reconnect()}>
				<RefreshCw className={cn("size-4", busy && "animate-spin")} />
			</IconButton>
		</li>
	);
}

/** The MCP servers of tiny.yaml and how they are doing. */
export function McpDialog({ onClose }: { onClose: () => void }) {
	const servers = useServerState()?.mcp ?? [];
	return (
		<Dialog title="MCP servers" onClose={onClose}>
			<ul className="divide-y divide-border/70">
				{servers.map((server) => (
					<Server key={server.name} server={server} />
				))}
			</ul>
		</Dialog>
	);
}
