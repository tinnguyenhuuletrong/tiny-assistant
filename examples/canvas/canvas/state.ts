/**
 * The canvas's state: one board of notes per chat. You drag and edit notes in the view; the AI adds, edits, and
 * arranges them with the `ui_*` tools, and can put images it made on it. Both go through these actions, so every
 * change is one durable commit.
 */
import { action, defineUI, doc, file, num, obj, opt, str } from "tiny-assistant/define";

export type Note = { text: string; x: number; y: number; color: string; image?: string };
export type Board = { notes: Record<string, Note> };

const COLORS = ["yellow", "pink", "blue", "green"];
/** A note's id: a key of `notes`, so plain letters, digits, `-` and `_` (never `__proto__` and the like). */
const ID = str({ pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$" });

export default defineUI({
	docs: { board: doc<Board>({ version: 1, initial: () => ({ notes: {} }) }) },
	actions: {
		addNote: action({
			args: obj({ id: ID, text: str(), x: num(), y: num(), color: opt(str()) }),
			model: "Add a sticky note to the canvas at (x, y), in pixels from the top left. Pick a new, short id.",
			run: ({ board }, a) => {
				if (Object.hasOwn(board.notes, a.id)) throw new Error(`a note "${a.id}" already exists`);
				board.notes[a.id] = { text: a.text, x: a.x, y: a.y, color: color(a.color) };
			},
		}),
		addImage: action({
			args: obj({ id: ID, image: file(), text: opt(str()), x: num(), y: num() }),
			model:
				"Put an image on the canvas as a note at (x, y), with an optional caption. `image` is the absolute path of a PNG, JPEG, WebP, or GIF file on this machine, such as one you generated.",
			run: ({ board }, a) => {
				if (Object.hasOwn(board.notes, a.id)) throw new Error(`a note "${a.id}" already exists`);
				board.notes[a.id] = { text: a.text ?? "", x: a.x, y: a.y, color: "yellow", image: a.image };
			},
		}),
		editNote: action({
			args: obj({ id: ID, text: opt(str()), color: opt(str()) }),
			model: "Change the text or color of a note.",
			run: ({ board }, a) => {
				const note = find(board, a.id);
				if (a.text !== undefined) note.text = a.text;
				if (a.color !== undefined) note.color = color(a.color);
			},
		}),
		moveNote: action({
			args: obj({ id: ID, x: num(), y: num() }),
			model: "Move a note to (x, y).",
			run: ({ board }, a) => {
				const note = find(board, a.id);
				note.x = a.x;
				note.y = a.y;
			},
		}),
		removeNote: action({
			args: obj({ id: ID }),
			model: "Remove a note.",
			run: ({ board }, a) => {
				find(board, a.id);
				delete board.notes[a.id];
			},
		}),
	},
});

function find(board: Board, id: string): Note {
	const note = Object.hasOwn(board.notes, id) ? board.notes[id] : undefined;
	if (!note) throw new Error(`no note "${id}"`);
	return note;
}

function color(value: string | undefined): string {
	if (value === undefined) return "yellow";
	if (!COLORS.includes(value)) throw new Error(`color must be one of ${COLORS.join(", ")}`);
	return value;
}
