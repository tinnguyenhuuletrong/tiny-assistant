import type { AccountsReport } from "@tiny/core";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { client } from "../../lib/client.ts";
import { cn } from "../../lib/format.ts";
import { useServerState } from "../../lib/store.ts";
import { attempt } from "../../lib/toast.ts";
import { IconButton } from "../ui/Button.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Spinner } from "../ui/Spinner.tsx";
import { McpServerRow } from "./McpDialog.tsx";

/**
 * Every login tiny runs on, in one place: the accounts of the engines' CLIs (Claude Code, agy), as each CLI reports
 * it, and the MCP servers that take a sign-in. The CLIs sign in in a terminal on the daemon's computer.
 */
export function AccountsDialog({ onClose }: { onClose: () => void }) {
	const [report, setReport] = useState<AccountsReport | null>(null);
	const [loading, setLoading] = useState(false);
	const load = useCallback(async () => {
		setLoading(true);
		await attempt(async () => setReport(await client.accounts()));
		setLoading(false);
	}, []);
	useEffect(() => {
		void load();
	}, [load]);
	const logins = (useServerState()?.mcp ?? []).filter(
		(server) => server.signedIn || server.state === "sign-in" || server.wantsSignIn,
	);

	return (
		<Dialog
			title={
				<span className="flex items-center gap-2">
					Accounts
					<IconButton label="Check again" disabled={loading} onClick={() => void load()}>
						<RefreshCw className={cn("size-4", loading && "animate-spin")} />
					</IconButton>
				</span>
			}
			onClose={onClose}
		>
			<div className="overflow-y-auto">
				{!report ? (
					<div className="flex justify-center p-8">
						<Spinner />
					</div>
				) : (
					<ul className="divide-y divide-border/70">
						{report.engines.map((engine) => {
							const account = engine.account;
							const ok = engine.available && account?.signedIn;
							return (
								<li key={engine.id} className="flex items-start gap-3 px-4 py-3 text-sm">
									<span className={cn("mt-1.5 size-2 shrink-0 rounded-full", ok ? "bg-success" : "bg-warn")} />
									<div className="min-w-0 flex-1">
										<div className="font-medium">{engine.name}</div>
										<div className="text-muted text-xs">
											{!engine.available
												? engine.reason
												: account?.signedIn
													? [account.who, account.plan && `${account.plan} plan`].filter(Boolean).join(" · ") ||
														"Signed in"
													: (account?.error ?? "Not signed in")}
										</div>
										{account?.details.length ? (
											<dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
												{account.details.map((detail) => (
													<div key={detail.label} className="contents">
														<dt className="text-faint">{detail.label}</dt>
														<dd className="text-muted">{detail.value}</dd>
													</div>
												))}
											</dl>
										) : null}
										{account && (
											<div className="mt-1.5 flex items-center gap-1 text-faint text-xs">
												{account.signedIn ? "Switch accounts" : "Sign in"}: run
												<code className="rounded bg-surface-2 px-1 py-0.5 text-muted">{account.signIn}</code>
												on the daemon's computer
												<CopyButton getText={() => account.signIn} />
											</div>
										)}
									</div>
								</li>
							);
						})}
					</ul>
				)}
				{logins.length > 0 && (
					<>
						<h3 className="border-border/70 border-t px-4 pt-3 font-medium text-muted text-xs uppercase tracking-wide">
							MCP logins
						</h3>
						<ul className="divide-y divide-border/70">
							{logins.map((server) => (
								<McpServerRow key={server.name} server={server} />
							))}
						</ul>
					</>
				)}
				{report && report.engines.length === 0 && logins.length === 0 && (
					<p className="p-4 text-muted text-sm">
						Nothing to sign in to: chats run on tiny's own loop, and no MCP server takes a login.
					</p>
				)}
			</div>
		</Dialog>
	);
}
