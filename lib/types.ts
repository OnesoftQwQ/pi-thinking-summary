import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import type { Markdown, Component } from "@earendil-works/pi-tui";

/** Three view modes, cycled via the /thinking-summary command. */
export type ThinkingViewMode = "summary" | "compact" | "expanded";

export interface ThinkingSummaryConfig {
	/** Initial view mode: "summary" | "compact" | "expanded". */
	mode: ThinkingViewMode;
	/** Interval in ms between summary requests while the model is reasoning. */
	summaryIntervalMs: number;
	/** Delay in ms before the FIRST summary fires (then periodic boundaries). */
	firstSummaryDelayMs: number;
	/** Interval in ms between animation frames. */
	animationIntervalMs: number;
	/** Preview lines retained in "compact" mode. 0 hides the preview. */
	previewLines: number;
	/**
	 * Model used for summaries, "provider/modelId". Default (null/empty)
	 * uses the currently active model.
	 */
	summarizerModel: string | null;
	/** Path to a custom summary prompt template. Defaults to the built-in prompt. */
	promptPath: string | null;
	/** Maximum chunk characters sent per summary request (keeps the tail). */
	maxChunkChars: number;
}

export interface DurationEntryData {
	messageTimestamp: number;
	contentIndex: number;
	durationMs: number;
	/** Last completed decision title, if any. */
	finalTitle?: string;
}

export interface ActiveThinking {
	messageTimestamp: number;
	contentIndex: number;
	startedAt: number;
}

export interface AssistantInternals {
	contentContainer: {
		clear(): void;
		addChild(component: Component): void;
	};
	hideThinkingBlock: boolean;
	markdownTheme: ConstructorParameters<typeof Markdown>[3];
	hiddenThinkingLabel: string;
	outputPad: number;
	lastMessage?: AssistantMessage;
	hasToolCalls: boolean;
	updateContent(message: AssistantMessage, isStreaming?: boolean): void;
}

export type PatchedPrototype = typeof AssistantMessageComponent.prototype & {
	updateContent: (message: AssistantMessage, isStreaming?: boolean) => void;
};
