import { describe, expect, test } from "bun:test";
import { markdownHtml } from "../src/lib/markdown.ts";

/** The elements of some HTML, as a parser sees them. */
function elements(html: string): { tag: string; attributes: [string, string][] }[] {
	const found: { tag: string; attributes: [string, string][] }[] = [];
	const collect = {
		element: ({ tagName, attributes }: HTMLRewriterTypes.Element) =>
			void found.push({ tag: tagName, attributes: [...attributes] as [string, string][] }),
	};
	new HTMLRewriter().on("*", collect).transform(html);
	return found;
}

const line = (text: string) => markdownHtml(text).trim();

describe("markdown", () => {
	test("code blocks have a header with their language, and highlighting when it is known", () => {
		const html = markdownHtml("```ts title=x\nconst a = 1 < 2;\n```");
		expect(html).toContain('<span class="mono">ts</span>');
		expect(html).toContain('<code class="hljs"><span class="hljs-keyword">const</span>');
		expect(html).toContain("&lt;");
		expect(markdownHtml("```nope\n<b>\n```")).toContain("<code>&lt;b&gt;\n</code>");
		expect(markdownHtml("```\nx\n```")).toContain('<span class="mono">text</span>');
	});

	test("tables scroll on their own; task lists are marked", () => {
		expect(markdownHtml("| a |\n| - |\n| 1 |")).toStartWith('<div class="table-wrap scroll-thin"><table>');
		const tasks = markdownHtml("- [x] done\n- [ ] open");
		expect(tasks).toContain('<ul class="contains-task-list">');
		expect(tasks).toContain('<li class="task-list-item"><input checked="" disabled="" type="checkbox"> done</li>');
	});

	test("links open a new tab; a file's link carries its path", () => {
		expect(line("[a](https://x.example/?a=1&b=2 'T')")).toBe(
			'<p><a href="https://x.example/?a=1&amp;b=2" title="T" target="_blank" rel="noopener noreferrer">a</a></p>',
		);
		expect(line("https://x.example")).toContain('<a href="https://x.example"');
		expect(line("[n](docs/my%20notes.md#L3)")).toContain('href="#" data-file="docs/my notes.md#L3" class="file-link"');
	});

	test("nothing in the text acts", () => {
		for (const text of [
			"<img src=x onerror=alert(1)>",
			"<script>alert(1)</script>",
			"a <code>b <img src=x onerror=alert(1) c",
			"<pre>\n\n<img src=x onerror=alert(1) \n\nx",
			"[a](javascript:alert(1))",
			"[a](javascript&colon;alert(1))",
			"[a](<java\tscript:alert(1)>)",
			"![a](javascript:alert(1))",
			'[a](https://x.example/"onmouseover="alert(1))',
			'![a" onerror="alert(1)](https://x.example/i.png)',
			'[a](<a" onmouseover="alert(1)>)',
			'```"><img src=x onerror=alert(1)>\nx\n```',
			"$\\href{javascript:alert(1)}{x}$",
			"$</span><img src=x onerror=alert(1)>$",
		]) {
			for (const { tag, attributes } of elements(markdownHtml(text))) {
				expect(["script", "svg", "iframe"]).not.toContain(tag);
				for (const [name, value] of attributes) {
					expect(name).not.toStartWith("on");
					if (name === "href" || name === "src") expect(value).not.toMatch(/^\s*java/i);
				}
			}
		}
		// A browser reads this entity as ":".
		expect(markdownHtml("[a](javascript&colon;alert(1))")).not.toContain("javascript&colon;");
	});

	test("math, as models write it", () => {
		for (const text of ["$x^2$", "\\(x^2\\)", "so $x^2$, then", "$a_1$ and *$b_2$*"]) {
			expect(markdownHtml(text)).toContain('<span class="katex">');
			expect(markdownHtml(text)).not.toContain("katex-display");
		}
		for (const text of ["$$\nx^2\n$$", "\\[\nx^2\n\\]", "where:\n$$\nx\n$$\nso", "see \\[ x \\] here"])
			expect(markdownHtml(text)).toContain("katex-display");
		expect(markdownHtml("$$\na\n$$\n\ntext\n\n$$\nb\n$$").match(/katex-display/g)).toHaveLength(2);
		expect(markdownHtml("$\\nope$")).toContain("katex");
	});

	test("money, code, and a formula that is still being written are no math", () => {
		for (const text of [
			"It costs $5 and $6.",
			"`$x$` and `\\(x\\)`",
			"```\n$$x$$\n```",
			"\\$x\\$",
			"$$\nx^2",
			"a $ b $ c",
			"\\[see `x`\\]",
		])
			expect(markdownHtml(text)).not.toContain("katex");
		expect(line("It costs $5 and $6.")).toBe("<p>It costs $5 and $6.</p>");
	});
});
