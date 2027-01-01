import { modelsForEngine, scheduleText, type ThinkingLevel, type WorkflowInfo } from "@tiny/core";
import { ArrowLeft, Bot, Play, Sparkles, Workflow } from "lucide";
import { client } from "../../lib/client.ts";
import { fill, h, icon } from "../../lib/dom.ts";
import { coarsePointer } from "../../lib/media.ts";
import { navigate } from "../../lib/router.ts";
import { type FormField, formFields, isFilled, sampleFromSchema } from "../../lib/schema.ts";
import { attempt } from "../../lib/toast.ts";
import { ui, type WorkflowDialogOptions } from "../../lib/ui.ts";
import { modelPicker, projectPicker, thinkingPicker } from "../chat/Pickers.ts";
import { button } from "../ui/Button.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";
import { spinner } from "../ui/Spinner.ts";

function pretty(value: unknown): string {
	return value === undefined ? "" : JSON.stringify(value, null, 2);
}

function initialInput(workflow: WorkflowInfo): string {
	// The workflow's own first example is the best starting point; otherwise the schema's required fields.
	const example = workflow.examples?.[0];
	if (example) return pretty(example.input);
	if (workflow.input === undefined || workflow.input === null) return "";
	const sample = sampleFromSchema(workflow.input);
	return sample === null ? "" : pretty(sample);
}

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

type Parsed = { ok: true; value: unknown } | { ok: false; error: string };

function parse(input: string): Parsed {
	try {
		return { ok: true, value: input.trim() ? JSON.parse(input) : undefined };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** One form field. It keeps its own text while typed; `onChange` gets the parsed value. */
function fieldInput(field: FormField, value: unknown, onChange: (value: unknown) => void): HTMLElement {
	const id = `wf-field-${field.name}`;
	const label = h(
		"label",
		{ for: id, class: "wf-field-label" },
		h("span", { class: "mono" }, field.name),
		field.required ? h("span", { class: "danger-text" }, "*") : h("span", { class: "faint small" }, "optional"),
	);
	const help =
		(field.description || field.kind === "list") &&
		h(
			"p",
			{ class: "wf-field-help" },
			field.description,
			field.kind === "list" && `${field.description ? " · " : ""}separate with commas`,
		);

	switch (field.kind) {
		case "boolean":
			return h(
				"div",
				null,
				h(
					"label",
					{ for: id, class: "dialog-check" },
					h("input", {
						id,
						type: "checkbox",
						checked: value === true,
						onchange: (event: Event) => onChange((event.target as HTMLInputElement).checked),
					}),
					h("span", { class: "mono" }, field.name),
				),
				help,
			);
		case "choice":
			return h(
				"div",
				null,
				label,
				h(
					"select",
					{
						id,
						class: "input",
						onchange: (event: Event) => onChange((event.target as HTMLSelectElement).value || undefined),
					},
					field.required
						? h("option", { value: "", disabled: true, selected: typeof value !== "string" }, "Choose…")
						: h("option", { value: "" }, "(none)"),
					field.options?.map((option) => h("option", { value: option, selected: value === option }, option)),
				),
				help,
			);
		case "number":
			return h(
				"div",
				null,
				label,
				h("input", {
					id,
					type: "number",
					class: "input",
					inputmode: field.integer ? "numeric" : "decimal",
					step: field.integer ? "1" : "any",
					value: typeof value === "number" ? String(value) : "",
					oninput: (event: Event) => {
						const text = (event.target as HTMLInputElement).value;
						onChange(text === "" ? undefined : Number(text));
					},
				}),
				help,
			);
		case "list":
			return h(
				"div",
				null,
				label,
				h("input", {
					id,
					class: "input",
					value: Array.isArray(value) ? value.join(", ") : "",
					oninput: (event: Event) =>
						onChange(
							(event.target as HTMLInputElement).value
								.split(",")
								.map((item) => item.trim())
								.filter(Boolean)
								.map((item) => (field.itemKind === "number" ? Number(item) : item)),
						),
				}),
				help,
			);
		default:
			return h(
				"div",
				null,
				label,
				h("input", {
					id,
					class: "input",
					value: typeof value === "string" ? value : "",
					oninput: (event: Event) => onChange((event.target as HTMLInputElement).value),
				}),
				help,
			);
	}
}

/**
 * Pick a workflow, then fill in its input (a form for flat schemas, JSON otherwise) and run it in a new chat or this
 * one. One dialog: the list and the form take turns in it.
 */
export function openWorkflowDialog(options: WorkflowDialogOptions): DialogHandle {
	const workflows = () => client.state?.workflows ?? [];
	const preselected = options.name ? workflows().find((workflow) => workflow.name === options.name) : undefined;

	const title = h("span", { class: "wf-title" });
	const dialog = openDialog({ title, footer: true, class: "dialog-medium" });
	const footer = dialog.footer as HTMLElement;

	const showList = (filterText: string) => {
		footer.hidden = true;
		fill(title, "Run a workflow");
		const list = h("div", { class: "dialog-list" });
		const filter = h("input", {
			class: "input",
			placeholder: "Filter workflows",
			value: filterText,
			oninput: () => drawList(),
		});
		const drawList = () => {
			const all = workflows();
			const query = filter.value.trim().toLowerCase();
			const visible = all.filter(
				(workflow) =>
					!query || workflow.name.toLowerCase().includes(query) || workflow.description.toLowerCase().includes(query),
			);
			fill(
				list,
				visible.map((workflow) =>
					h(
						"button",
						{ type: "button", class: "dialog-row top", onclick: () => showForm(workflow, null) },
						icon(Workflow, { class: "muted" }),
						h(
							"span",
							{ class: "grow" },
							h("span", { class: "block truncate mono wf-name" }, workflow.name),
							workflow.description && h("span", { class: "block clamp-2 muted small" }, workflow.description),
							workflow.schedule &&
								h("span", { class: "block truncate mono faint small" }, scheduleText(workflow.schedule)),
						),
					),
				),
				visible.length === 0 &&
					h(
						"p",
						{ class: "dialog-message faint" },
						all.length === 0
							? "No workflows yet. Add one under assistant/workflows/ and the daemon picks it up."
							: "No matching workflows",
					),
			);
		};
		fill(dialog.body, h("div", { class: "dialog-sticky" }, filter), list);
		drawList();
		// On a phone the keyboard would hide the list.
		if (!coarsePointer.matches()) filter.focus();
	};

	const showForm = (workflow: WorkflowInfo, prefill: string | null) => {
		footer.hidden = false;
		let input = prefill ?? initialInput(workflow);
		let projectId = options.projectId ?? null;
		// Agent steps run on the Tiny loop: its models, and the defaults a new Tiny chat would start with.
		const state = client.state;
		const models = modelsForEngine(
			state?.engines.find((engine) => engine.id === "pi"),
			state?.models ?? [],
		);
		const remembered = state?.defaults.engineModels?.pi ?? state?.defaults.model;
		let model: string | null =
			models.find((item) => `${item.provider}/${item.id}` === remembered) !== undefined
				? (remembered ?? null)
				: models[0]
					? `${models[0].provider}/${models[0].id}`
					: null;
		let thinking: ThinkingLevel = state?.defaults.thinking ?? "medium";
		let inChat = false;
		let running = false;
		const fields = formFields(workflow.input);
		let mode: "form" | "json" = fields ? "form" : "json";
		const takesInput = workflow.input !== undefined && workflow.input !== null;

		const values = (parsed: Parsed): Record<string, unknown> =>
			parsed.ok && parsed.value && typeof parsed.value === "object" ? (parsed.value as Record<string, unknown>) : {};
		const missing = (parsed: Parsed) =>
			parsed.ok && fields ? fields.filter((field) => field.required && !isFilled(values(parsed)[field.name])) : [];

		fill(
			title,
			h(
				"button",
				{ type: "button", class: "icon-btn wf-back", "aria-label": "Back", onclick: () => showList("") },
				icon(ArrowLeft),
			),
			icon(Workflow, { class: "muted" }),
			h("span", { class: "truncate mono" }, workflow.name),
		);

		const examples = h("div");
		const inputBox = h("div");
		const footerStatus = h("span", { class: "faint small" });
		const runButton = button({ variant: "primary", onclick: () => void run() });

		/** What depends on the input text: examples' state, the run button, the missing fields. */
		const drawStatus = () => {
			const parsed = parse(input);
			const lacking = missing(parsed);
			fill(footerStatus, lacking.length > 0 && `Fill in ${lacking.map((field) => field.name).join(", ")}`);
			runButton.disabled = !parsed.ok || lacking.length > 0 || running;
			fill(runButton, running ? spinner(3.5) : icon(Play, { size: 3.5 }), "Run");
			drawExamples(parsed);
		};

		const drawExamples = (parsed: Parsed) => {
			const list = workflow.examples ?? [];
			fill(
				examples,
				list.length > 0 && [
					h("div", { class: "wf-section-label" }, "Examples"),
					h(
						"div",
						{ class: "wf-examples" },
						list.map((example) => {
							const active = parsed.ok && sameJson(parsed.value ?? {}, example.input ?? {});
							return h(
								"button",
								{
									type: "button",
									class: ["wf-example", active && "active"],
									onclick: () => {
										input = pretty(example.input);
										drawInput();
									},
								},
								icon(Sparkles, { size: 3 }),
								example.label,
							);
						}),
					),
				],
			);
		};

		const setField = (name: string, value: unknown) => {
			const next = { ...values(parse(input)) };
			if (isFilled(value) || value === false || value === 0) next[name] = value;
			else delete next[name];
			input = pretty(next);
			drawStatus();
		};

		/** The input editor, drawn again when the mode changes or an example replaces the input. */
		const drawInput = () => {
			drawStatus();
			if (!takesInput) return fill(inputBox, h("p", { class: "muted small" }, "This workflow takes no input."));
			const parsed = parse(input);
			const modeSwitch =
				fields &&
				h(
					"div",
					{ class: "wf-modes" },
					(["form", "json"] as const).map((value) =>
						h(
							"button",
							{
								type: "button",
								class: ["wf-mode", mode === value && "active"],
								onclick: () => {
									mode = value;
									drawInput();
								},
							},
							value === "form" ? "Form" : "JSON",
						),
					),
				);
			const head = h("div", { class: "wf-input-head" }, h("span", { class: "wf-section-label" }, "Input"), modeSwitch);
			if (mode === "form" && fields && parsed.ok) {
				const current = values(parsed);
				fill(
					inputBox,
					head,
					h(
						"div",
						{ class: "wf-fields" },
						fields.map((field) => fieldInput(field, current[field.name], (value) => setField(field.name, value))),
					),
				);
				return;
			}
			const error = h("p", { class: "wf-error danger-text small" });
			const showError = (result: Parsed) => {
				fill(error, !result.ok && (mode === "form" ? `Fix the JSON to use the form: ${result.error}` : result.error));
				textarea.classList.toggle("invalid", !result.ok);
			};
			const textarea = h("textarea", {
				class: "wf-json scroll-thin",
				spellcheck: false,
				placeholder: "{}",
				rows: Math.min(14, Math.max(4, input.split("\n").length + 1)),
				value: input,
				oninput: () => {
					input = textarea.value;
					showError(parse(input));
					drawStatus();
				},
			});
			fill(inputBox, head, error, textarea);
			showError(parsed);
		};

		const drawFooter = () => {
			fill(
				footer,
				h(
					"div",
					{ class: "dialog-inline wf-footer" },
					h(
						"div",
						{ class: "wf-choices" },
						options.sessionId !== undefined &&
							h(
								"label",
								{ class: "dialog-check small muted" },
								h("input", {
									type: "checkbox",
									checked: inChat,
									onchange: (event: Event) => {
										inChat = (event.target as HTMLInputElement).checked;
										drawFooter();
									},
								}),
								"Run in this chat",
							),
						!inChat &&
							projectPicker(
								projectId,
								client.state?.projects ?? [],
								(id) => {
									projectId = id;
									drawFooter();
								},
								() => ui.openAddProject(),
							),
						// Shown, not chosen: agent steps run on the Tiny loop.
						!inChat &&
							h(
								"span",
								{ class: "pill wf-engine", title: "Workflows run their agent steps on Tiny" },
								icon(Bot, { size: 3.5 }),
								state?.engines.find((engine) => engine.id === "pi")?.name ?? "Tiny",
							),
						!inChat &&
							models.length > 0 &&
							modelPicker(model, models, (key) => {
								model = key;
								drawFooter();
							}),
						!inChat &&
							(models.find((item) => `${item.provider}/${item.id}` === model)?.reasoning ?? true) &&
							thinkingPicker(thinking, (level) => {
								thinking = level;
								drawFooter();
							}),
					),
					footerStatus,
					runButton,
				),
			);
		};

		const run = async () => {
			const parsed = parse(input);
			if (!parsed.ok) return;
			running = true;
			drawStatus();
			const result = await attempt(() =>
				client.runWorkflow({
					name: workflow.name,
					input: parsed.value,
					projectId,
					sessionId: inChat ? options.sessionId : undefined,
					...(inChat ? {} : { ...(model ? { model } : {}), thinking }),
				}),
			);
			running = false;
			drawStatus();
			if (!result) return;
			dialog.close();
			navigate({ name: "session", id: result.sessionId });
		};

		fill(
			dialog.body,
			h(
				"div",
				{ class: "wf-form" },
				workflow.description && h("p", { class: "muted small-plus" }, workflow.description),
				workflow.schedule &&
					h(
						"p",
						{ class: "faint small" },
						"Runs on a schedule: ",
						h("span", { class: "mono" }, scheduleText(workflow.schedule)),
					),
				examples,
				inputBox,
				h("p", { class: "truncate faint small", title: workflow.source }, workflow.source),
			),
		);
		drawFooter();
		drawInput();
	};

	if (preselected) showForm(preselected, options.input ?? null);
	else showList(options.name ?? "");
	return dialog;
}
