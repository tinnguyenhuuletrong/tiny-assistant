import { UPDATE_STEPS, type UpdateInfo, type UpdateStep, type UpdateWork } from "@tiny/core";
import { Check, Circle, RefreshCw } from "lucide";
import { client } from "../../lib/client.ts";
import { type Child, fill, h, icon } from "../../lib/dom.ts";
import { watchClient } from "../../lib/store.ts";
import { attempt } from "../../lib/toast.ts";
import { button, iconButton } from "../ui/Button.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";
import { spinner } from "../ui/Spinner.ts";

/** The version this page was loaded from: an update replaces the daemon's, and the page follows with a reload. */
let pageCommit: string | null | undefined;

/** Whether tiny is now a newer version than this page. */
export function pageIsOld(): boolean {
	const update = client.state?.update;
	pageCommit ??= update?.commit;
	// While the new version is on trial, the old one may come back.
	return Boolean(update?.commit && pageCommit && !update.running && update.commit !== pageCommit);
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });

/**
 * Update tiny: what is new, what a restart would interrupt, and then how the update goes, also while tiny restarts.
 * The daemon does it all; this only shows `ServerState.update`, so it may be closed and opened again at any time.
 */
export function openUpdateDialog(): DialogHandle {
	let info: (UpdateInfo & { work: UpdateWork[] }) | undefined;
	let problem: string | undefined;
	let closed = false;
	/** An update that ended while this was open; an older one is only worth a line. */
	let seen = client.state?.update?.running?.id;

	const refresh: HTMLButtonElement = iconButton("Look again", RefreshCw, () => void look());
	const look = async () => {
		refresh.disabled = true;
		refresh.classList.add("spinning");
		problem = undefined;
		try {
			info = await client.lookForUpdate();
			seen = undefined;
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
		refresh.disabled = false;
		refresh.classList.remove("spinning");
		if (!closed) draw();
	};

	const start = async (to: string, control: HTMLButtonElement) => {
		control.disabled = true;
		await attempt(() => client.startUpdate(to));
		control.disabled = false;
	};

	const steps = (now: UpdateStep): Child => {
		const order = Object.keys(UPDATE_STEPS) as UpdateStep[];
		const at = order.indexOf(now);
		return h(
			"ol",
			{ class: "update-steps" },
			order.map((step, index) =>
				h(
					"li",
					{ class: [index < at && "done", index === at && "now"], "aria-current": index === at ? "step" : undefined },
					index < at ? icon(Check) : index === at ? spinner(4) : icon(Circle),
					UPDATE_STEPS[step],
				),
			),
		);
	};

	const news = ({ commits, more }: UpdateInfo): Child =>
		h(
			"ul",
			{ class: "update-news" },
			commits.map((commit) =>
				h(
					"li",
					null,
					h("span", { class: "grow" }, commit.title),
					h("span", { class: "faint small" }, day(commit.date)),
				),
			),
			more > 0 && h("li", { class: "muted" }, `and ${more} more`),
		);

	/** What works now, by what the restart does to it. */
	const interrupted = (work: UpdateWork[]): Child => {
		const line = (items: UpdateWork[], text: string) =>
			items.length > 0 &&
			h("p", { class: "small" }, h("strong", null, items.map((item) => item.title).join(", ")), ` ${text}`);
		return [
			line(
				work.filter((item) => item.resumes),
				"will pause for the restart and continue after it.",
			),
			line(
				work.filter((item) => !item.resumes && item.waits),
				"may finish first, for up to 10 minutes. After that it stops: send a message there to continue.",
			),
			line(
				work.filter((item) => !item.resumes && !item.waits),
				"will stop at the restart. Send a message there to continue.",
			),
		];
	};

	const reason = (text: string | undefined) => text && h("pre", { class: "update-reason small" }, text);

	const dialog = openDialog({
		title: h("span", { class: "dialog-title-row" }, "Update tiny", refresh),
		footer: true,
		onClose: () => {
			closed = true;
			unwatch();
		},
	});

	const show = (body: Child, footer: Child = null) => {
		fill(dialog.body, h("div", { class: "update" }, body));
		fill(dialog.footer!, footer);
		dialog.footer!.hidden = !footer;
	};

	let drawn = "";
	const draw = () => {
		const update = client.state?.update;
		const offline = client.status !== "open";
		const from = JSON.stringify([update, offline, info, problem]);
		if (from === drawn) return;
		drawn = from;
		refresh.hidden = Boolean(update?.running);

		if (update?.running) {
			seen = update.running.id;
			const { step } = update.running;
			// The switch is when tiny itself is away; what comes next, the next tiny tells.
			const waits = step === "wait" && !offline;
			return show(
				[
					steps(step),
					h(
						"p",
						{ class: "muted small" },
						step === "switch" || offline
							? "tiny restarts now and is back in a moment."
							: step === "watch"
								? "Messages you send now are answered once the new version has proved itself."
								: waits
									? "Claude Code and agy may finish their answers, for up to 10 minutes. What you send them now is answered after the restart."
									: "You can go on working, or close this.",
					),
				],
				waits &&
					button(
						{
							onclick: (event: MouseEvent) => {
								(event.currentTarget as HTMLButtonElement).disabled = true;
								void attempt(() => client.hurryUpdate());
							},
						},
						"Update now",
					),
			);
		}
		const last = update?.last;
		if (last && last.id === seen) {
			if (last.ok && last.stage === "switch")
				return show(
					[
						h("p", { class: "update-head" }, "tiny was updated"),
						h("p", { class: "muted small" }, "Reload to get the new app, too."),
					],
					button({ variant: "primary", onclick: () => location.reload() }, "Reload"),
				);
			if (!last.ok)
				return show(
					[
						h("p", { class: "update-head" }, "tiny was not updated"),
						h(
							"p",
							{ class: "small" },
							last.stage === "test"
								? "The new version did not pass its test, so tiny never stopped."
								: "The new version did not run, so tiny went back to the old one. Your data is as it was before the update.",
						),
						reason(last.reason),
					],
					button({ onclick: dialog.close }, "Close"),
				);
		}
		if (problem) return show(reason(problem));
		if (!info) return show(h("div", { class: "dialog-loading" }, spinner()));
		const { next, current, blocked, work } = info;
		if (!next)
			return show([
				h("p", { class: "update-head" }, blocked ? "tiny cannot update itself" : "tiny is up to date"),
				current && h("p", { class: "muted small" }, `Version of ${day(current.date)}: ${current.title}`),
				reason(blocked),
			]);
		show(
			[
				h("p", { class: "update-head" }, "What's new"),
				news(info),
				blocked
					? [h("p", { class: "warn-text small" }, "tiny cannot update itself now:"), reason(blocked)]
					: [
							last?.to === next.hash &&
								!last.ok && [
									h("p", { class: "warn-text small" }, "This version did not work last time:"),
									reason(last.reason),
								],
							interrupted(work),
							h(
								"p",
								{ class: "muted small" },
								"tiny tests the new version first and backs up your data. If it does not run, tiny goes back by itself.",
							),
						],
			],
			!blocked &&
				button(
					{
						variant: "primary",
						onclick: (event: MouseEvent) => void start(next.hash, event.currentTarget as HTMLButtonElement),
					},
					"Update",
				),
		);
	};

	const unwatch = watchClient(draw);
	draw();
	void look();
	return dialog;
}
