import type { DialogHandle } from "../components/ui/Dialog.ts";

export type WorkflowDialogOptions = {
	name?: string;
	/** JSON input text to prefill. */
	input?: string;
	projectId?: string | null;
	/** Offer to run inside this chat instead of a new one. */
	sessionId?: number;
};

/** App-level actions any view may trigger (dialogs, sidebar, navigation helpers). The app sets them when it starts. */
export type UiActions = {
	showSidebar: () => void;
	openSearch: () => void;
	openWorkflows: (options?: WorkflowDialogOptions) => void;
	openAddProject: () => void;
	openMcp: () => void;
	openAccounts: () => void;
	openColors: () => void;
	openUpdate: () => void;
	/** What the model of a chat sees; the handle closes it (when the chat closes). */
	openContext: (sessionId: number) => DialogHandle;
	/** Go to the new chat screen, optionally preselecting a project (`null` = no project). */
	newChat: (projectId?: string | null) => void;
	/** Hide or show the custom UI's panel beside the chat (desktop). */
	toggleView: () => void;
};

const unset = () => {
	throw new Error("The app has not started");
};

export const ui: UiActions = {
	showSidebar: unset,
	openSearch: unset,
	openWorkflows: unset,
	openAddProject: unset,
	openMcp: unset,
	openAccounts: unset,
	openColors: unset,
	openUpdate: unset,
	openContext: unset,
	newChat: unset,
	toggleView: unset,
};
