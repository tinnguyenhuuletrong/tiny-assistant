/**
 * Markdown with GFM, math, and highlighted code, as HTML: unified's pipeline from text to a string, set as the
 * element's HTML. Raw HTML in the text is dropped (remark-rehype leaves it out), links open in a new tab and only with
 * safe protocols, code blocks get a header with their language and a copy button, and tables scroll on their own.
 */
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { cn } from "../../lib/dom.ts";
import { copyButton } from "../ui/CopyButton.ts";

/** A node of the HTML tree (hast), as far as we look at it. */
type HastNode = {
	type: string;
	tagName?: string;
	properties?: Record<string, unknown>;
	children?: HastNode[];
	value?: string;
};

const SAFE_PROTOCOL = /^(https?|ircs?|mailto|xmpp)$/i;

/** What react-markdown keeps of a URL: relative ones, and absolute ones with a safe protocol. */
/**
 * A link to a file: `file://…`, an absolute path, or a relative one (`docs/notes.md`), as models write them. Not a
 * web address, an in-page anchor, or a URL with any other scheme.
 */
function filePath(href: string): string | undefined {
	if (href.startsWith("file://")) return href;
	if (!href || href.startsWith("#") || href.startsWith("//") || href.startsWith("?")) return undefined;
	const colon = href.indexOf(":");
	const slash = href.indexOf("/");
	if (colon !== -1 && (slash === -1 || colon < slash)) return undefined; // has a scheme
	try {
		return decodeURIComponent(href);
	} catch {
		return href;
	}
}

function safeUrl(value: string): string {
	const colon = value.indexOf(":");
	const question = value.indexOf("?");
	const hash = value.indexOf("#");
	const slash = value.indexOf("/");
	if (
		colon === -1 ||
		(slash !== -1 && colon > slash) ||
		(question !== -1 && colon > question) ||
		(hash !== -1 && colon > hash) ||
		SAFE_PROTOCOL.test(value.slice(0, colon))
	)
		return value;
	return "";
}

function classes(node: HastNode): string[] {
	const value = node.properties?.className;
	return Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(" ") : [];
}

const element = (tagName: string, className: string[], children: HastNode[]): HastNode => ({
	type: "element",
	tagName,
	properties: { className },
	children,
});

/** Our own touches: code blocks with a header, tables in a scrolling box, links that are safe and open a new tab. */
function rehypeTiny() {
	const visit = (node: HastNode) => {
		const children = node.children;
		if (!children) return;
		for (let index = 0; index < children.length; index++) {
			const child = children[index]!;
			visit(child);
			if (child.type !== "element") continue;
			if (child.tagName === "pre") {
				const code = child.children?.find((part) => part.type === "element" && part.tagName === "code");
				const language =
					(code &&
						classes(code)
							.find((name) => name.startsWith("language-"))
							?.slice("language-".length)) ||
					"text";
				child.properties = { ...child.properties, className: ["scroll-thin"] };
				children[index] = element(
					"div",
					["code-block"],
					[
						element("div", ["code-block-head"], [element("span", ["mono"], [{ type: "text", value: language }])]),
						child,
					],
				);
			} else if (child.tagName === "table") {
				children[index] = element("div", ["table-wrap", "scroll-thin"], [child]);
			} else if (child.tagName === "a") {
				const raw = typeof child.properties?.href === "string" ? child.properties.href : "";
				const file = filePath(raw);
				// A file opens from the chat's folder: the message list knows the chat (see `openFileLinks`).
				const href = file ? "#" : safeUrl(raw);
				child.properties = {
					...child.properties,
					href,
					target: "_blank",
					rel: "noopener noreferrer",
					...(file ? { dataFile: file, className: ["file-link"] } : {}),
				};
			} else if (child.tagName === "img" && typeof child.properties?.src === "string") {
				child.properties = { ...child.properties, src: safeUrl(child.properties.src) };
			}
		}
	};
	return (tree: HastNode) => visit(tree);
}

const processor = unified()
	.use(remarkParse)
	.use(remarkGfm)
	.use(remarkMath)
	.use(remarkRehype)
	.use(rehypeKatex, { strict: "ignore" })
	.use(rehypeHighlight, { detect: false })
	.use(rehypeTiny)
	.use(rehypeStringify);

/**
 * LaTeX delimiters `\(…\)` and `\[…\]` are common in model output but unknown to remark-math; rewrite them to `$…$`
 * and `$$…$$` outside code.
 */
function normalizeMath(text: string): string {
	if (!text.includes("\\(") && !text.includes("\\[")) return text;
	return text
		.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
		.map((segment, index) =>
			index % 2 === 1
				? segment
				: segment
						.replace(/\\\[([\s\S]+?)\\\]/g, (_, math: string) => `$$${math}$$`)
						.replace(/\\\(([\s\S]+?)\\\)/g, (_, math: string) => `$${math}$`),
		)
		.join("");
}

/** Finished texts are parsed once: a chat that is drawn again does not parse its old messages again. */
const rendered = new Map<string, string>();
const KEEP = 300;

function html(text: string, streaming: boolean): string {
	const known = rendered.get(text);
	if (known !== undefined) return known;
	const out = String(processor.processSync(normalizeMath(text)));
	if (!streaming) {
		if (rendered.size >= KEEP) rendered.delete(rendered.keys().next().value!);
		rendered.set(text, out);
	}
	return out;
}

/** Markdown as an element; `streaming` shows the caret after it. */
export function markdown(text: string, options: { streaming?: boolean; class?: string } = {}): HTMLElement {
	const root = document.createElement("div");
	root.className = cn("markdown", options.streaming && "streaming", options.class);
	root.innerHTML = html(text, options.streaming === true);
	for (const block of root.querySelectorAll<HTMLElement>(".code-block")) {
		const pre = block.querySelector("pre");
		block.querySelector(".code-block-head")?.append(copyButton(() => pre?.textContent ?? "", { showLabel: true }));
	}
	return root;
}
