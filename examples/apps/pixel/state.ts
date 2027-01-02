/**
 * Pixel art of 32 by 32, in frames. A pixel is a letter, and a row is a string: short for the AI to read and write, and
 * a part of its own, so you can paint the sky while the AI paints the grass.
 */
import { action, arr, defineUI, doc, int, obj, opt, str } from "tiny-assistant/define";

const SIZE = 32;
const MAX_FRAMES = 8;
/** view.js has the colors. */
const LETTERS =
	"s sky blue, l light blue, b blue, y yellow, g green, d dark green, t teal, k black, w white, c cream, r red, o orange, p pink, v violet, n brown";
const PIXELS = `^[${LETTERS.split(", ")
	.map((each) => each[0])
	.join("")}.]{1,${SIZE}}$`;

const AT = int({ minimum: 0, maximum: SIZE - 1 });
const LENGTH = int({ minimum: 1, maximum: SIZE });
const FRAME = int({ minimum: 0, maximum: MAX_FRAMES - 1 });

type Art = { frames: string[][]; playing: boolean };

export default defineUI({
	docs: {
		art: doc<Art>({
			version: 1,
			initial: () => ({ frames: [Array.from({ length: SIZE }, () => ".".repeat(SIZE))], playing: false }),
		}),
	},
	actions: {
		paint: action({
			args: obj({
				x: AT,
				y: AT,
				rows: arr(str({ pattern: PIXELS }), { minItems: 1, maxItems: SIZE }),
				frame: opt(FRAME),
			}),
			model: `Paint rows of pixels from (x, y), the top left, on a picture of ${SIZE} by ${SIZE}. One letter is one pixel: ${LETTERS}; a dot keeps what is there. Frames count from 0, the default. Fill the sky and the ground first, then paint the figure, with a dark outline.`,
			run: ({ art }, a) => {
				const frame = find(art, a.frame ?? 0);
				for (const [index, row] of a.rows.entries()) {
					const y = a.y + index;
					if (y >= SIZE) break;
					const pixels = [...frame[y]!];
					for (const [step, letter] of [...row].entries())
						if (letter !== "." && a.x + step < SIZE) pixels[a.x + step] = letter;
					frame[y] = pixels.join("");
				}
			},
		}),
		fill: action({
			args: obj({
				x: AT,
				y: AT,
				width: LENGTH,
				height: LENGTH,
				color: str({ pattern: "^[a-z]$" }),
				frame: opt(FRAME),
			}),
			model: "Fill a box with one color, such as the sky or the ground.",
			run: ({ art }, a) => {
				if (!new RegExp(PIXELS).test(a.color)) throw new Error(`colors are: ${LETTERS}`);
				const frame = find(art, a.frame ?? 0);
				for (let y = a.y; y < Math.min(SIZE, a.y + a.height); y++) {
					const row = frame[y]!;
					const end = Math.min(SIZE, a.x + a.width);
					frame[y] = row.slice(0, a.x) + a.color.repeat(end - a.x) + row.slice(end);
				}
			},
		}),
		addFrame: action({
			args: obj({ copyOf: FRAME }),
			model: `Add a frame at the end, as a copy of another, to paint the next moment of an animation on. At most ${MAX_FRAMES}.`,
			run: ({ art }, a) => {
				if (art.frames.length >= MAX_FRAMES) throw new Error(`at most ${MAX_FRAMES} frames`);
				art.frames.push([...find(art, a.copyOf)]);
			},
		}),
		removeFrame: action({
			args: obj({ frame: FRAME }),
			model: "Remove a frame. The ones after it move up by one.",
			run: ({ art }, a) => {
				find(art, a.frame);
				if (art.frames.length === 1) throw new Error("the picture needs one frame");
				art.frames.splice(a.frame, 1);
			},
		}),
		play: action({
			args: obj({}),
			model: "Play the frames as an animation, or stop it.",
			run: ({ art }) => {
				art.playing = !art.playing;
			},
		}),
	},
});

function find(art: Art, frame: number): string[] {
	const found = art.frames[frame];
	if (!found) throw new Error(`no frame ${frame}: there are ${art.frames.length}, from 0`);
	return found;
}
