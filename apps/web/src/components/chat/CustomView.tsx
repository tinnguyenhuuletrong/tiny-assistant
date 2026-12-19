/**
 * The assistant's custom UI, beside the chat: its own page (`/ui/index.html` from the `ui` folder), on this origin, for
 * the chat that is open. The page reads and changes the chat's documents itself, through `/tiny.js`.
 */
export function CustomView({ sessionId, title }: { sessionId: number; title: string }) {
	return (
		<iframe
			key={sessionId}
			title={title}
			src={`/ui/index.html?session=${sessionId}`}
			className="block h-full w-full border-0 bg-bg"
		/>
	);
}
