/** Whether a media query matches now, and a way to follow it. */
export function mediaQuery(query: string): { matches(): boolean; onChange(listener: () => void): () => void } {
	const list = window.matchMedia(query);
	return {
		matches: () => list.matches,
		onChange: (listener) => {
			list.addEventListener("change", listener);
			return () => list.removeEventListener("change", listener);
		},
	};
}

/** Desktop layout: persistent sidebar. */
export const desktop = mediaQuery("(min-width: 768px)");

/** Touch-first devices: Enter inserts a newline, the Send button submits. */
export const coarsePointer = mediaQuery("(pointer: coarse)");
