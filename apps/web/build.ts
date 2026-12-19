/**
 * Builds the web app into dist/ with Bun's bundler: index.html and everything it loads (TypeScript, CSS, fonts), plus
 * public/ as is. `bun build.ts --watch` builds again on every change; the daemon serves dist/ either way.
 */
import { cpSync, rmSync, watch } from "node:fs";
import { dirname, join } from "node:path";

const root = import.meta.dir;
const dist = join(root, "dist");

async function build(): Promise<boolean> {
	const started = performance.now();
	const result = await Bun.build({
		entrypoints: [join(root, "index.html")],
		outdir: dist,
		minify: true,
		sourcemap: "linked",
		target: "browser",
		publicPath: "/",
		loader: { ".webmanifest": "file" },
	});
	if (!result.success) {
		for (const log of result.logs) console.error(log);
		return false;
	}
	cpSync(join(root, "public"), dist, { recursive: true });
	// KaTeX's stylesheet with its fonts as files (Bun's CSS bundler would inline 1 MB of fonts): the browser fetches a
	// font only when math needs it.
	const katex = dirname(Bun.resolveSync("katex/dist/katex.min.css", root));
	cpSync(join(katex, "katex.min.css"), join(dist, "katex/katex.min.css"));
	cpSync(join(katex, "fonts"), join(dist, "katex/fonts"), { recursive: true });
	const page = join(dist, "index.html");
	await Bun.write(
		page,
		(await Bun.file(page).text()).replace("</head>", '<link rel="stylesheet" href="/katex/katex.min.css"></head>'),
	);
	console.log(`web: built in ${Math.round(performance.now() - started)} ms`);
	return true;
}

rmSync(dist, { recursive: true, force: true });
const ok = await build();
if (process.argv.includes("--watch")) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	watch(join(root, "src"), { recursive: true }, () => {
		clearTimeout(timer);
		timer = setTimeout(() => void build(), 100);
	});
	console.log("web: watching src/");
} else if (!ok) process.exit(1);
