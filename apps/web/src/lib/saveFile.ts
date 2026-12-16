/** Let the browser save a file that the page has, as a download. */
export function saveFile(file: File): void {
	const url = URL.createObjectURL(file);
	const link = Object.assign(document.createElement("a"), { href: url, download: file.name });
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
