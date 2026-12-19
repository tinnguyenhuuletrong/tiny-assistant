/**
 * The few helpers the web app is built with: plain DOM, no framework. A view is a function that builds elements from
 * state; when the state changes it builds them again, or, for a long list, only the items that changed (`syncList`).
 */
import { createElement, type IconNode } from "lucide";

export type Child = Node | string | number | false | null | undefined | readonly Child[];

/** Attributes and properties of `h`. `on…` adds a listener; `class` takes `cn`'s parts; `ref` sees the element. */
export type Props = {
	class?: string | false | null | (string | false | null | undefined)[];
	style?: Partial<Record<keyof CSSStyleDeclaration | `--${string}`, string | number>> | string;
	ref?: (element: HTMLElement) => void;
	[name: string]: unknown;
};

/** Properties set on the element rather than as attributes: what the user can change must stay live. */
const PROPERTIES = new Set(["value", "checked", "disabled", "indeterminate", "selected", "hidden", "open"]);

/** An element with its props and children: `h("button", { class: "btn", onclick }, "Send")`. */
export function h<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props?: Props | null,
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const element = document.createElement(tag);
	if (props) {
		for (const [name, value] of Object.entries(props)) {
			if (value === undefined || value === null || value === false) {
				if (PROPERTIES.has(name)) (element as unknown as Record<string, unknown>)[name] = false;
				continue;
			}
			if (name === "class") element.className = Array.isArray(value) ? cn(...value) : String(value);
			else if (name === "style") {
				if (typeof value === "string") element.style.cssText = value;
				else
					for (const [key, part] of Object.entries(value as Record<string, string | number>)) {
						if (key.startsWith("--")) element.style.setProperty(key, String(part));
						else (element.style as unknown as Record<string, string>)[key] = String(part);
					}
			} else if (name === "ref") (value as (element: HTMLElement) => void)(element);
			else if (name.startsWith("on") && typeof value === "function")
				element.addEventListener(name.slice(2).toLowerCase(), value as EventListener);
			else if (PROPERTIES.has(name)) (element as unknown as Record<string, unknown>)[name] = value;
			else element.setAttribute(name, value === true ? "" : String(value));
		}
	}
	append(element, ...children);
	return element;
}

/** Children as nodes: strings become text, `false`/`null`/`undefined` are left out, arrays are flattened. */
export function nodes(...children: Child[]): Node[] {
	const out: Node[] = [];
	const add = (child: Child) => {
		if (child === null || child === undefined || child === false) return;
		if (Array.isArray(child)) for (const part of child) add(part);
		else if (child instanceof Node) out.push(child);
		else out.push(document.createTextNode(String(child)));
	};
	for (const child of children) add(child);
	return out;
}

export function append(parent: Element | DocumentFragment, ...children: Child[]): void {
	parent.append(...nodes(...children));
}

/** Replace an element's children. */
export function fill(parent: Element, ...children: Child[]): void {
	parent.replaceChildren(...nodes(...children));
}

/** A lucide icon; `size` in Tailwind's old units of 4px (size 4 = 16px). */
export function icon(node: IconNode, options: { size?: number; class?: string } = {}): SVGElement {
	const size = (options.size ?? 4) * 4;
	return createElement(node, {
		width: size,
		height: size,
		class: cn("icon", options.class),
		"aria-hidden": "true",
	});
}

export function cn(...classes: (string | false | null | undefined)[]): string {
	return classes.filter(Boolean).join(" ");
}

/**
 * Keep a container's children in step with `items`, by key. An item's element is built again only when its signature
 * changes, and moved only when the order changed, so a streaming answer rebuilds one message, not the whole chat.
 */
export function syncList<T>(
	container: Element,
	items: readonly T[],
	key: (item: T) => string,
	signature: (item: T) => string,
	render: (item: T) => Element,
): void {
	const cache = caches.get(container) ?? new Map<string, { signature: string; element: Element }>();
	caches.set(container, cache);
	const seen = new Set<string>();
	let previous: Element | null = null;
	for (const item of items) {
		const id = key(item);
		seen.add(id);
		const sig = signature(item);
		let entry = cache.get(id);
		if (!entry || entry.signature !== sig) {
			const element = render(item);
			if (entry) entry.element.replaceWith(element);
			entry = { signature: sig, element };
			cache.set(id, entry);
		}
		const expected: Element | null = previous ? previous.nextElementSibling : container.firstElementChild;
		if (expected !== entry.element) container.insertBefore(entry.element, expected);
		previous = entry.element;
	}
	for (const [id, entry] of cache)
		if (!seen.has(id)) {
			entry.element.remove();
			cache.delete(id);
		}
}

const caches = new WeakMap<Element, Map<string, { signature: string; element: Element }>>();

/** Run `fn` at most once per animation frame, however often it is asked for. */
export function perFrame(fn: () => void): () => void {
	let pending = false;
	return () => {
		if (pending) return;
		pending = true;
		requestAnimationFrame(() => {
			pending = false;
			fn();
		});
	};
}

/**
 * What a view holds on to (listeners, subscriptions, timers, child views), released together. Every view that
 * subscribes to anything takes one and is disposed with it.
 */
export class Scope {
	#cleanups: (() => void)[] = [];

	/** Release `fn` with the scope. */
	add(fn: () => void): void {
		this.#cleanups.push(fn);
	}

	listen<K extends keyof WindowEventMap>(
		target: Window,
		type: K,
		listener: (event: WindowEventMap[K]) => void,
		options?: AddEventListenerOptions,
	): void;
	listen<K extends keyof DocumentEventMap>(
		target: Document,
		type: K,
		listener: (event: DocumentEventMap[K]) => void,
		options?: AddEventListenerOptions,
	): void;
	listen(target: EventTarget, type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
	listen(target: EventTarget, type: string, listener: (event: never) => void, options?: AddEventListenerOptions): void {
		target.addEventListener(type, listener as EventListener, options);
		this.add(() => target.removeEventListener(type, listener as EventListener, options));
	}

	/** A child scope, released with this one or on its own. */
	child(): Scope {
		const child = new Scope();
		this.add(() => child.dispose());
		return child;
	}

	dispose(): void {
		for (const cleanup of this.#cleanups.splice(0).reverse()) cleanup();
	}
}

/** A view: its element, and what to release when it goes away. */
export type View = { el: HTMLElement; dispose(): void };
