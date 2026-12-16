import { type FormEvent, useEffect, useRef, useState } from "react";
import { client } from "../lib/client.ts";
import { useServerState } from "../lib/store.ts";
import { attempt } from "../lib/toast.ts";
import { Button } from "./ui/Button.tsx";

/** Opens the server's login page, and takes the address it returns to when the browser cannot open that. */
export function McpSignIn({ name, onDone }: { name: string; onDone?: () => void }) {
	const server = useServerState()?.mcp.find((candidate) => candidate.name === name);
	const wanted = server?.state === "sign-in" || server?.wantsSignIn === true;
	const wasWanted = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, when the sign-in is done
	useEffect(() => {
		if (wanted) wasWanted.current = true;
		else if (wasWanted.current && server?.state === "ready") onDone?.();
	}, [wanted, server?.state]);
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
