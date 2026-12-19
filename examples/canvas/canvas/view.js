// The canvas view. It only draws the board and calls actions: the board itself lives in the daemon (state.ts), so the
// AI's changes and yours both arrive through `ui.watch`. Zoom is the view's own: it changes how you look, not the board.
import { connect } from "/tiny.js";

const board = document.getElementById("board");
const space = document.getElementById("space");
const world = document.getElementById("world");
const hint = document.getElementById("hint");
const zoomLevel = document.getElementById("zoom-level");
const lightbox = document.getElementById("lightbox");
const errorBox = document.getElementById("error");

let ui;
try {
	ui = await connect();
} catch (error) {
	showError(error.message);
	throw error;
}

/** The note being dragged: the board does not move it under your pointer until you drop it. */
let dragging = null;
let zoom = 1;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 3;
/** Room past the last note, so there is always somewhere to drag one to. */
const MARGIN = 400;

ui.watch(({ board: state }) => draw(state?.notes ?? {}));

function draw(notes) {
	hint.hidden = Object.keys(notes).length > 0;
	const seen = new Set();
	for (const [id, note] of Object.entries(notes)) {
		seen.add(id);
		const element = world.querySelector(`[data-id="${CSS.escape(id)}"]`) ?? create(id);
		element.className = `note ${note.color}${dragging?.id === id ? " dragging" : ""}`;
		if (dragging?.id !== id) {
			element.style.left = `${note.x}px`;
			element.style.top = `${note.y}px`;
		}
		const text = element.querySelector(".text");
		// Never overwrite what you are typing.
		if (document.activeElement !== text && text.textContent !== note.text) text.textContent = note.text;
		const image = element.querySelector("img");
		if (note.image && image?.getAttribute("src") !== note.image) {
			const next = image ?? element.appendChild(document.createElement("img"));
			next.src = note.image;
			next.alt = "";
			next.title = "Open the picture";
			// Drag the note, not the picture.
			next.draggable = false;
			next.addEventListener("load", layout, { once: true });
		} else if (!note.image) image?.remove();
	}
	for (const element of world.querySelectorAll(".note")) if (!seen.has(element.dataset.id)) element.remove();
	layout();
}

/** Sizes the scrolled area to the notes at this zoom, so you can scroll to every one of them. */
function layout() {
	const { right, bottom } = bounds();
	space.style.width = `${(right + MARGIN) * zoom}px`;
	space.style.height = `${(bottom + MARGIN) * zoom}px`;
	world.style.transform = `scale(${zoom})`;
	board.style.setProperty("--zoom", String(zoom));
	zoomLevel.textContent = `${Math.round(zoom * 100)}%`;
}

/** Where the notes are, in board units. */
function bounds() {
	const notes = [...world.querySelectorAll(".note")];
	if (notes.length === 0) return { left: 0, top: 0, right: 0, bottom: 0 };
	return {
		left: Math.min(...notes.map((note) => note.offsetLeft)),
		top: Math.min(...notes.map((note) => note.offsetTop)),
		right: Math.max(...notes.map((note) => note.offsetLeft + note.offsetWidth)),
		bottom: Math.max(...notes.map((note) => note.offsetTop + note.offsetHeight)),
	};
}

/** The board point under a pointer. */
function boardPoint(clientX, clientY) {
	const rect = world.getBoundingClientRect();
	return { x: (clientX - rect.left) / zoom, y: (clientY - rect.top) / zoom };
}

/** Zooms around a point on screen (the pointer, or the middle of the view), which stays where it is. */
function setZoom(next, at = middle()) {
	const before = boardPoint(at.clientX, at.clientY);
	const previous = zoom;
	zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
	layout();
	board.scrollLeft += before.x * (zoom - previous);
	board.scrollTop += before.y * (zoom - previous);
}

function middle() {
	const rect = board.getBoundingClientRect();
	return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
}

/** Every note in view, at most at actual size. */
function fit() {
	const box = bounds();
	if (box.right === 0) return setZoom(1);
	const pad = 24;
	zoom = Math.min(
		1,
		Math.max(
			MIN_ZOOM,
			Math.min(
				(board.clientWidth - pad * 2) / (box.right - box.left),
				(board.clientHeight - pad * 2) / (box.bottom - box.top),
			),
		),
	);
	layout();
	board.scrollLeft = box.left * zoom - pad;
	board.scrollTop = box.top * zoom - pad;
}

const STEP = 1.25;
document.getElementById("zoom").addEventListener("click", (event) => {
	const kind = event.target.closest("[data-zoom]")?.dataset.zoom;
	if (kind === "in") setZoom(zoom * STEP);
	else if (kind === "out") setZoom(zoom / STEP);
	else if (kind === "reset") setZoom(1);
	else if (kind === "fit") fit();
});

// Pinch on a trackpad, or Ctrl/Cmd and the wheel.
board.addEventListener(
	"wheel",
	(event) => {
		if (!event.ctrlKey && !event.metaKey) return;
		event.preventDefault();
		const delta = Math.max(-25, Math.min(25, event.deltaY));
		setZoom(zoom * Math.exp(-delta * 0.01), event);
	},
	{ passive: false },
);

document.addEventListener("keydown", (event) => {
	if (event.target.isContentEditable || event.metaKey || event.ctrlKey || event.altKey || lightbox.open) return;
	if (event.key === "+" || event.key === "=") setZoom(zoom * STEP);
	else if (event.key === "-") setZoom(zoom / STEP);
	else if (event.key === "0") setZoom(1);
	else if (event.key === "f" || event.key === "F") fit();
	else return;
	event.preventDefault();
});

function create(id) {
	const element = document.createElement("div");
	element.dataset.id = id;
	element.innerHTML = `<button class="remove" type="button" aria-label="Remove note">×</button><div class="text" spellcheck="false"></div>`;
	const text = element.querySelector(".text");
	// Press anywhere to drag; double-click the text to edit it.
	element.addEventListener("dblclick", (event) => {
		event.stopPropagation();
		if (event.target.tagName !== "IMG") edit(text);
	});
	text.addEventListener("blur", () => {
		text.contentEditable = "false";
		const value = text.textContent ?? "";
		if (value !== ui.docs().board?.notes[id]?.text) act("editNote", { id, text: value });
	});
	text.addEventListener("keydown", (event) => {
		if (event.key === "Escape") text.blur();
	});
	element.querySelector(".remove").addEventListener("click", () => act("removeNote", { id }));
	element.addEventListener("pointerdown", (event) => startDrag(event, id, element));
	world.append(element);
	return element;
}

/** Below this many pixels a press is a click: on a picture it opens the picture. */
const CLICK = 4;

function startDrag(event, id, element) {
	if (event.target.closest(".remove") || event.target.isContentEditable || event.button !== 0) return;
	const pressed = event.target;
	const start = { x: event.clientX, y: event.clientY, left: element.offsetLeft, top: element.offsetTop };
	let moved = false;
	dragging = { id };
	element.classList.add("dragging");
	element.setPointerCapture(event.pointerId);
	const move = (next) => {
		moved ||= Math.hypot(next.clientX - start.x, next.clientY - start.y) >= CLICK;
		if (!moved) return;
		element.style.left = `${Math.max(0, Math.round(start.left + (next.clientX - start.x) / zoom))}px`;
		element.style.top = `${Math.max(0, Math.round(start.top + (next.clientY - start.y) / zoom))}px`;
	};
	const drop = (end) => {
		element.removeEventListener("pointermove", move);
		element.removeEventListener("pointerup", drop);
		element.removeEventListener("pointercancel", drop);
		dragging = null;
		element.classList.remove("dragging");
		if (moved && (element.offsetLeft !== start.left || element.offsetTop !== start.top)) {
			act("moveNote", { id, x: element.offsetLeft, y: element.offsetTop });
		} else if (!moved && end.type === "pointerup" && pressed.tagName === "IMG") {
			openPicture(pressed.src, ui.docs().board?.notes[id]?.text ?? "");
		}
	};
	element.addEventListener("pointermove", move);
	element.addEventListener("pointerup", drop);
	element.addEventListener("pointercancel", drop);
}

// The picture's own address, in a new tab, to see it at its full size.
const full = Object.assign(document.createElement("a"), {
	className: "full",
	target: "_blank",
	rel: "noopener",
	textContent: "Open full size in a new tab",
});
lightbox.append(full);

let openedAt = 0;
function openPicture(src, caption) {
	lightbox.querySelector("img").src = src;
	lightbox.querySelector(".caption").textContent = caption;
	full.href = src;
	openedAt = Date.now();
	lightbox.showModal();
}
// Any click closes it, as Escape does; but not the second click of a double-click that opened it.
lightbox.addEventListener("click", (event) => {
	if (Date.now() - openedAt > 350 || event.target.closest(".full")) lightbox.close();
});

board.addEventListener("dblclick", async (event) => {
	if (event.target !== board && event.target !== space && event.target !== world) return;
	const id = `n${Date.now().toString(36)}`;
	const at = boardPoint(event.clientX, event.clientY);
	await act("addNote", { id, text: "", x: Math.max(0, Math.round(at.x - 90)), y: Math.max(0, Math.round(at.y - 20)) });
	// Start typing in the new note once it is drawn.
	requestAnimationFrame(() => {
		const text = world.querySelector(`[data-id="${id}"] .text`);
		if (text) edit(text);
	});
});

function edit(text) {
	text.contentEditable = "plaintext-only";
	text.focus();
	getSelection()?.selectAllChildren(text);
}

async function act(name, args) {
	try {
		await ui.act(name, args);
	} catch (error) {
		showError(error.message);
		// Put the board back as it is.
		draw(ui.docs().board?.notes ?? {});
	}
}

let errorTimer;
function showError(message) {
	errorBox.textContent = message;
	errorBox.hidden = false;
	clearTimeout(errorTimer);
	errorTimer = setTimeout(() => (errorBox.hidden = true), 4000);
}
