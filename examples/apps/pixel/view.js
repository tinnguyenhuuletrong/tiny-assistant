// The pixel studio's view: draws the frames (state.ts) and calls actions. Your color and the frame you look at are its
// own; the picture, and whether it plays, are everyone's.
import { connect } from "/tiny.js";

const COLORS = {
	s: ["#8fd3ff", "Sky blue"],
	l: ["#c9ecff", "Light blue"],
	b: ["#1f5fcf", "Blue"],
	t: ["#4fd1b5", "Teal"],
	g: ["#6cc24a", "Green"],
	d: ["#3f9636", "Dark green"],
	y: ["#ffe16b", "Yellow"],
	o: ["#ff9a2e", "Orange"],
	r: ["#e8364f", "Red"],
	p: ["#ff8fb3", "Pink"],
	v: ["#8a3fd1", "Violet"],
	n: ["#8a5a34", "Brown"],
	c: ["#f3d9a8", "Cream"],
	w: ["#ffffff", "White"],
	k: ["#16121f", "Black"],
};
const SIZE = 32;
const FRAME_MS = 260;

const picture = document.getElementById("picture");
const colors = document.getElementById("colors");
const strip = document.getElementById("frames");
const errorBox = document.getElementById("error");
const ui = await connect().catch((error) => showError(error.message));

let color = "r";
let frame = 0;
let art;
let timer;

for (const [letter, [value, name]] of Object.entries(COLORS)) {
	const button = Object.assign(document.createElement("button"), { type: "button", ariaLabel: name, title: name });
	button.style.background = value;
	button.onclick = () => pick(letter);
	button.dataset.letter = letter;
	colors.append(button);
}
pick(color);

function pick(letter) {
	color = letter;
	for (const button of colors.children) button.ariaPressed = String(button.dataset.letter === letter);
}

function paintOn(canvas, rows) {
	const pen = canvas.getContext("2d");
	rows.forEach((row, y) => {
		[...row].forEach((letter, x) => {
			pen.fillStyle = COLORS[letter]?.[0] ?? ((x + y) % 2 ? "#3a2f57" : "#352a50");
			pen.fillRect(x, y, 1, 1);
		});
	});
}

function draw(docs) {
	art = docs.art;
	if (!art) return;
	const thumbs = art.frames.map((rows, index) => {
		const thumb = Object.assign(document.createElement("canvas"), { width: SIZE, height: SIZE });
		paintOn(thumb, rows);
		const button = Object.assign(document.createElement("button"), { type: "button", ariaLabel: `Frame ${index + 1}` });
		button.append(thumb);
		button.onclick = () => show(index);
		return button;
	});
	const play = Object.assign(document.createElement("button"), {
		type: "button",
		id: "play",
		textContent: art.playing ? "Stop" : "Play",
		hidden: art.frames.length < 2,
		onclick: () => act("play", {}),
	});
	strip.replaceChildren(...thumbs, play);
	show(frame);
	clearInterval(timer);
	if (art.playing) timer = setInterval(() => show((frame + 1) % art.frames.length), FRAME_MS);
}

function show(index) {
	frame = Math.min(index, art.frames.length - 1);
	paintOn(picture, art.frames[frame]);
	art.frames.forEach((_, each) => {
		strip.children[each].ariaPressed = String(each === frame);
	});
}

let last = "";
function paint(event) {
	const box = picture.getBoundingClientRect();
	const at = (value, size) => Math.floor((value / size) * SIZE);
	const [x, y] = [at(event.clientX - box.left, box.width), at(event.clientY - box.top, box.height)];
	if (x < 0 || y < 0 || x >= SIZE || y >= SIZE || last === `${x},${y}`) return;
	last = `${x},${y}`;
	act("paint", { x, y, rows: [color], frame });
}
picture.addEventListener("pointerdown", (event) => {
	picture.setPointerCapture(event.pointerId);
	last = "";
	paint(event);
});
picture.addEventListener("pointermove", (event) => {
	if (event.buttons) for (const step of event.getCoalescedEvents?.() ?? [event]) paint(step);
});

async function act(name, args) {
	try {
		await ui.act(name, args);
		errorBox.hidden = true;
	} catch (error) {
		showError(error.message);
	}
}

function showError(message) {
	errorBox.textContent = message;
	errorBox.hidden = false;
}

ui?.watch(draw);
