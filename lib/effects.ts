import { Text, type Component } from "@earendil-works/pi-tui";

/**
 * Shared per-run state of the animated summary line. Lives in the extension
 * closure (not inside a component) so it survives per-frame container rebuilds.
 */
export interface SummaryLineState {
	oldText: string;
	newText: string;
	phase: "idle" | "backspacing" | "typing";
	/** Visible character count (counts down from oldText while backspacing, up to newText while typing). */
	chars: number;
}

export function createSummaryLineState(): SummaryLineState {
	return { oldText: "", newText: "", phase: "idle", chars: 0 };
}

/** Character-accurate slicing for CJK safety (surrogate pairs). */
export function countChars(text: string): number {
	return Array.from(text).length;
}

export function sliceChars(text: string, start: number, end: number): string {
	return Array.from(text).slice(start, end).join("");
}

/** Start a new title: backspace the old one first, then type the new one. */
export function setSummaryLineText(state: SummaryLineState, text: string) {
	if (text === state.newText && state.phase === "idle") return;
	state.oldText = state.newText;
	state.newText = text;
	if (state.oldText) {
		state.phase = "backspacing";
		state.chars = countChars(state.oldText);
	} else {
		state.phase = "typing";
		state.chars = 0;
	}
}

/** Advance the effect by one animation frame. */
export function advanceSummaryLine(
	state: SummaryLineState,
	backspaceChars = 2,
	typeChars = 1,
) {
	if (state.phase === "backspacing") {
		state.chars = Math.max(0, state.chars - backspaceChars);
		if (state.chars === 0) state.phase = "typing";
	} else if (state.phase === "typing") {
		const total = countChars(state.newText);
		state.chars = Math.min(total, state.chars + typeChars);
		if (state.chars === total) state.phase = "idle";
	}
}

/** Text currently visible on the summary line. */
export function summaryLineText(state: SummaryLineState): string {
	if (state.phase === "backspacing") {
		return sliceChars(state.oldText, 0, state.chars);
	}
	return sliceChars(state.newText, 0, state.chars);
}

export function isSummaryLineActive(state: SummaryLineState): boolean {
	return state.phase !== "idle";
}

/**
 * Scan-highlight animation used on the "Thinking..." heading: a bold
 * highlight window slides across the text, one character range per frame.
 */
export function animatedScan(
	text: string,
	baseStyle: (value: string) => string,
	highlightStyle: (value: string) => string,
	frame: number,
): string {
	const characters = Array.from(text);
	if (characters.length === 0) return "";
	const highlightWidth = Math.max(
		1,
		Math.min(5, Math.ceil(characters.length * 0.28)),
	);
	const start = (frame % (characters.length + highlightWidth)) - highlightWidth;
	const end = start + highlightWidth;
	const before = characters.slice(0, Math.max(0, start)).join("");
	const highlighted = characters
		.slice(Math.max(0, start), Math.min(characters.length, end))
		.join("");
	const after = characters.slice(Math.max(0, end)).join("");

	return (
		baseStyle(before) +
		(highlighted ? highlightStyle(highlighted) : "") +
		baseStyle(after)
	);
}

/** Renders the summary line text with the given style at a fixed indent. */
export function renderSummaryLine(
	text: string,
	style: (value: string) => string,
	padding: number,
): Component {
	return new Text(style(text), padding, 0);
}
