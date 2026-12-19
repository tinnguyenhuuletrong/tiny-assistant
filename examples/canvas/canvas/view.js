// The canvas view. It only draws the board and calls actions: the board itself lives in the daemon (state.ts), so the
// AI's changes and yours both arrive through `ui.watch`.
import { connect } from "/tiny.js";

const board = document.getElementById("board");
const hint = document.getElementById("hint");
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

ui.watch(({ board: state }) => draw(state?.notes ?? {}));

function draw(notes) {
	hint.hidden = Object.keys(notes).length > 0;
	const seen = new Set();
	for (const [id, note] of Object.entries(notes)) {
		seen.add(id);
		const element = board.querySelector(`[data-id="${CSS.escape(id)}"]`) ?? create(id);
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
			// Drag the note, not the picture.
			next.draggable = false;
		} else if (!note.image) image?.remove();
	}
	for (const element of board.querySelectorAll(".note")) if (!seen.has(element.dataset.id)) element.remove();
}

function create(id) {
	const element = document.createElement("div");
	element.dataset.id = id;
	element.innerHTML = `<button class="remove" type="button" aria-label="Remove note">×</button><div class="text" spellcheck="false"></div>`;
	const text = element.querySelector(".text");
	// Press anywhere to drag; double-click the text to edit it.
	element.addEventListener("dblclick", (event) => {
		event.stopPropagation();
		edit(text);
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
	board.append(element);
	return element;
}

function startDrag(event, id, element) {
	if (event.target.closest(".remove") || event.target.isContentEditable || event.button !== 0) return;
	const start = { x: event.clientX, y: event.clientY, left: element.offsetLeft, top: element.offsetTop };
	dragging = { id };
	element.classList.add("dragging");
	element.setPointerCapture(event.pointerId);
	const move = (moved) => {
		element.style.left = `${Math.max(0, start.left + moved.clientX - start.x)}px`;
		element.style.top = `${Math.max(0, start.top + moved.clientY - start.y)}px`;
	};
	const drop = () => {
		element.removeEventListener("pointermove", move);
		dragging = null;
		element.classList.remove("dragging");
		if (element.offsetLeft !== start.left || element.offsetTop !== start.top) {
			act("moveNote", { id, x: element.offsetLeft, y: element.offsetTop });
		}
	};
	element.addEventListener("pointermove", move);
	element.addEventListener("pointerup", drop, { once: true });
	element.addEventListener("pointercancel", drop, { once: true });
}

board.addEventListener("dblclick", async (event) => {
	if (event.target !== board) return;
	const id = `n${Date.now().toString(36)}`;
	await act("addNote", { id, text: "", x: Math.max(0, event.offsetX - 90), y: Math.max(0, event.offsetY - 20) });
	// Start typing in the new note once it is drawn.
	requestAnimationFrame(() => {
		const text = board.querySelector(`[data-id="${id}"] .text`);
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
