import type { McpServerInfo, McpServerState } from "@tiny/core";
import { RefreshCw } from "lucide-react";
import { type FormEvent, useState } from "react";
import { client } from "../../lib/client.ts";
import { cn } from "../../lib/format.ts";
import { useServerState } from "../../lib/store.ts";
import { attempt } from "../../lib/toast.ts";
import { Button, IconButton } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";

const STATES: Record<McpServerState, { label: string; dot: string }> = {
	ready: { label: "Connected", dot: "bg-success" },
	connecting: { label: "Connecting…", dot: "animate-pulse bg-warn" },
	"sign-in": { label: "Needs a sign-in", dot: "bg-warn" },
	failed: { label: "Not connected, trying again", dot: "bg-danger" },
};

/** Opens the server's login page, and takes the address it returns to when the browser cannot open that. */
function SignIn({ name }: { name: string }) {
	const [url, setUrl] = useState<string>();
	const [address, setAddress] = useState("");
	const [busy, setBusy] = useState(false);
	const run = async (action: () => Promise<unknown>) => {
		setBusy(true);
		await attempt(action);
		setBusy(false);
	};
	const start = () => {
		// Opened before the request: browsers block a window that does not open right at the click.
		const tab = window.open("about:blank");
		if (tab) tab.opener = null;
		void run(async () => {
			try {
				const login = (await client.signInToMcpServer(name)).url;
				setUrl(login ?? undefined);
				if (login && tab) tab.location.replace(login);
				else tab?.close();
			} catch (error) {
				tab?.close();
				throw error;
			}
		});
	};
	const finish = (event: FormEvent) => {
		event.preventDefault();
		void run(() => client.finishMcpSignIn(address));
	};
	return (
		<div className="mt-2">
			<Button variant="primary" disabled={busy} onClick={start}>
				Sign in
			</Button>
			{url && (
				<form onSubmit={finish} className="mt-3 text-muted text-xs">
					<p>
						Finish in the page that opened, or{" "}
						<a href={url} target="_blank" rel="noreferrer" className="text-fg underline">
							open it again
						</a>
						. If it ends on a page that does not load, paste that page's address here:
					</p>
					<div className="mt-2 flex gap-2">
						<input
							value={address}
							onChange={(event) => setAddress(event.target.value)}
							aria-label="Address of the page"
							placeholder="http://…/api/mcp/oauth/callback?code=…"
							className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-2 py-1.5 text-fg outline-none focus:border-muted"
						/>
						<Button type="submit" disabled={busy || !address.trim()}>
							Finish
						</Button>
					</div>
				</form>
			)}
		</div>
	);
}

function Server({ server }: { server: McpServerInfo }) {
	const [busy, setBusy] = useState(false);
	const reconnect = async () => {
		setBusy(true);
		await attempt(() => client.reconnectMcpServer(server.name));
		setBusy(false);
	};
	const signOut = () => attempt(() => client.signOutOfMcpServer(server.name));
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
				{server.state === "sign-in" && <SignIn name={server.name} />}
				{server.state === "ready" && server.signedIn && (
					<div className="mt-1 text-muted text-xs">
						{server.signedIn === "kept"
							? "Signed in ·"
							: "Signed in until tiny restarts. Set TINY_MASTER_KEY in .env to stay signed in."}{" "}
						<button type="button" className="underline hover:text-fg" onClick={() => void signOut()}>
							Sign out
						</button>
					</div>
				)}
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
