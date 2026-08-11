import {
	existsSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	type ExtensionAPI,
	type ModelRegistry,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Markdown,
	Spacer,
	Text,
	type AutocompleteItem,
	type Component,
	type TUI,
} from "@earendil-works/pi-tui";
import { agentDir, config } from "./lib/config.ts";
import {
	DURATION_ENTRY_TYPE,
	restoreThinkingRecords,
} from "./lib/durations.ts";
import {
	advanceSummaryLine,
	animatedScan,
	countChars,
	createSummaryLineState,
	isSummaryLineActive,
	renderSummaryLine,
	setSummaryLineText,
	sliceChars,
	summaryLineText,
	type SummaryLineState,
} from "./lib/effects.ts";
import { FinalSummaryRequest, SummarySession } from "./lib/summaries.ts";
import type {
	ActiveThinking,
	AssistantInternals,
	DurationEntryData,
	PatchedPrototype,
	ThinkingViewMode,
} from "./lib/types.ts";

const WIDGET_ID = "thinking-summary-render-loop";
const MODE_CYCLE: ThinkingViewMode[] = ["summary", "compact", "expanded"];

// Key that older versions of this extension wrote into keybindings.json when
// they migrated the built-in thinking toggle away from Ctrl+T to claim it for
// view cycling. The extension no longer registers any shortcut, so the
// migration is rolled back to restore the built-in default.
const LEGACY_TOGGLE_MIGRATION_KEY = "app.thinking.toggle";
const LEGACY_TOGGLE_MIGRATED_TO = "ctrl+shift+t";
const KEYBINDINGS_PATH = join(agentDir, "keybindings.json");

/**
 * Roll back the shortcut migration written by older versions (which
 * registered Ctrl+T for view cycling and moved the built-in thinking toggle
 * to Ctrl+Shift+T). Idempotent: only touches the exact value we wrote.
 */
function undoLegacyToggleMigration() {
	try {
		if (!existsSync(KEYBINDINGS_PATH)) return;
		const raw = JSON.parse(readFileSync(KEYBINDINGS_PATH, "utf8")) as unknown;
		if (!raw || typeof raw !== "object") return;
		const bindings = raw as Record<string, unknown>;
		if (bindings[LEGACY_TOGGLE_MIGRATION_KEY] !== LEGACY_TOGGLE_MIGRATED_TO) {
			// Not our migration (user's own binding): leave it alone.
			return;
		}
		delete bindings[LEGACY_TOGGLE_MIGRATION_KEY];
		if (Object.keys(bindings).length === 0) {
			// The file only contained our migration: remove it entirely.
			unlinkSync(KEYBINDINGS_PATH);
		} else {
			writeFileSync(
				KEYBINDINGS_PATH,
				`${JSON.stringify(bindings, null, 2)}\n`,
				"utf8",
			);
		}
	} catch {
		// Unreadable/undeletable keybindings file: leave it untouched.
	}
}
const VIEW_LABEL: Record<ThinkingViewMode, string> = {
	summary: "summary (decision titles)",
	compact: "compact (collapsed thinking)",
	expanded: "expanded (full thinking)",
};

export default function thinkingSummary(pi: ExtensionAPI) {
	const prototype = AssistantMessageComponent.prototype as PatchedPrototype;
	const originalUpdateContent = prototype.updateContent;

	const completedDurations = new Map<number, Map<number, number>>();
	const completedTitles = new Map<number, Map<number, string>>();
	const renderedComponents = new Set<AssistantMessageComponent>();
	const streamingComponents = new Set<AssistantMessageComponent>();

	let mode: ThinkingViewMode = config.mode;
	let activeThinking: ActiveThinking | undefined;
	let activeTheme: Theme | undefined;
	let activeTui: TUI | undefined;
	let latestComponent: AssistantMessageComponent | undefined;
	let latestComponentTimestamp: number | undefined;
	let animationTimer: ReturnType<typeof setInterval> | undefined;
	let animationFrame = 0;
	let patchInstalled = false;

	// Per-run summarization state.
	let fullRunText = "";
	let capturedLength = 0;
	let nextSummaryAt = 0;
	let firstSummaryDone = false;
	let summarySession: SummarySession | undefined;
	let finalRequest: FinalSummaryRequest | undefined;
	let runGeneration = 0;
	const summaryLine: SummaryLineState = createSummaryLineState();

	// View cycling is exposed as a slash command; the extension no longer
	// registers any shortcut (previous versions claimed Ctrl+T, which
	// conflicted with the built-in app.tree.filter.noTools binding). Roll back
	// the keybinding migration those versions wrote.
	undoLegacyToggleMigration();
	pi.registerCommand("thinking-summary", {
		description: "Cycle thinking view: summary / compact / expanded",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const items = MODE_CYCLE.map((modeName) => ({
				value: modeName,
				label: `${modeName} — ${VIEW_LABEL[modeName]}`,
			}));
			const filtered = prefix
				? items.filter((item) => item.value.startsWith(prefix))
				: items;
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const target = args?.trim().toLowerCase() as ThinkingViewMode | undefined;
			if (target) {
				if (!MODE_CYCLE.includes(target)) {
					ctx.ui.notify(
						`Unknown thinking view \"${args}\" — use summary, compact, or expanded.`,
						"error",
					);
					return;
				}
				setMode(target);
				ctx.ui.notify(`Thinking view: ${VIEW_LABEL[target]}`);
				return;
			}
			const index = MODE_CYCLE.indexOf(mode);
			const next = MODE_CYCLE[(index + 1) % MODE_CYCLE.length];
			setMode(next);
			ctx.ui.notify(`Thinking view: ${VIEW_LABEL[next]}`);
		},
	});

	function refreshRenderedComponents() {
		if (activeTui) {
			activeTui.invalidate();
			activeTui.requestRender(true);
			return;
		}
		for (const component of renderedComponents) {
			const self = component as unknown as AssistantInternals;
			if (self.lastMessage) self.updateContent(self.lastMessage);
		}
	}

	function thinkingStyle(text: string) {
		return activeTheme
			? activeTheme.italic(activeTheme.fg("thinkingText", text))
			: text;
	}

	function summaryTitleStyle(text: string) {
		return activeTheme
			? activeTheme.italic(
					activeTheme.bold(activeTheme.fg("thinkingText", text)),
				)
			: text;
	}

	function highlightStyle(text: string) {
		return activeTheme
			? activeTheme.italic(activeTheme.bold(activeTheme.fg("text", text)))
			: text;
	}

	function formatThoughtDuration(durationMs: number) {
		// Always x.xs (same format as the built-in bash duration), even below
		// one second — no millisecond display.
		return `${(Math.max(1, durationMs) / 1000).toFixed(1)}s`;
	}

	function getCompletedDuration(
		messageTimestamp: number,
		startIndex: number,
		endIndex: number,
	) {
		const durations = completedDurations.get(messageTimestamp);
		if (!durations) return undefined;
		for (let index = endIndex; index >= startIndex; index--) {
			const duration = durations.get(index);
			if (duration !== undefined) return duration;
		}
		return undefined;
	}

	function getCompletedTitle(
		messageTimestamp: number,
		startIndex: number,
		endIndex: number,
	) {
		const titles = completedTitles.get(messageTimestamp);
		if (!titles) return undefined;
		for (let index = endIndex; index >= startIndex; index--) {
			const title = titles.get(index);
			if (title !== undefined) return title;
		}
		return undefined;
	}

	function isActiveRun(
		message: AssistantMessage,
		startIndex: number,
		endIndex: number,
	) {
		return (
			activeThinking?.messageTimestamp === message.timestamp &&
			activeThinking.contentIndex >= startIndex &&
			activeThinking.contentIndex <= endIndex
		);
	}

	// Resolved lazily once per run so the active model is read at run start.
	let pendingRegistry: ModelRegistry | undefined;
	let pendingActiveModel: Parameters<ModelRegistry["complete"]>[0] | undefined;
	let resolvedModel: Parameters<ModelRegistry["complete"]>[0] | undefined;

	function getSummarizerModel(
		registry: ModelRegistry,
		activeModel: Parameters<ModelRegistry["complete"]>[0] | undefined,
	) {
		if (config.summarizerModel) {
			const slash = config.summarizerModel.indexOf("/");
			if (slash > 0) {
				const provider = config.summarizerModel.slice(0, slash);
				const modelId = config.summarizerModel.slice(slash + 1);
				const found = registry.find(provider, modelId);
				if (found && registry.hasConfiguredAuth(found)) return found;
			}
		}
		return activeModel && registry.hasConfiguredAuth(activeModel)
			? activeModel
			: undefined;
	}

	function resetSummaryRun() {
		fullRunText = "";
		capturedLength = 0;
		nextSummaryAt = 0;
		firstSummaryDone = false;
		summarySession = undefined;
		finalRequest?.abort();
		finalRequest = undefined;
		summaryLine.oldText = "";
		summaryLine.newText = "";
		summaryLine.phase = "idle";
		summaryLine.chars = 0;
	}

	function patchedUpdateContent(
		this: AssistantMessageComponent,
		message: AssistantMessage,
		isStreaming?: boolean,
	) {
		const component = this as AssistantMessageComponent;
		const self = this as unknown as AssistantInternals;
		self.lastMessage = message;
		renderedComponents.add(component);
		latestComponent = component;
		latestComponentTimestamp = message.timestamp;

		// Expanded mode: delegate to Pi's exact built-in renderer, including the
		// full thinking Markdown. The toggle restores it without rebuilds.
		if (mode === "expanded") {
			self.hideThinkingBlock = false;
			originalUpdateContent.call(this, message, isStreaming);
			return;
		}
		self.hideThinkingBlock = true;

		if (activeThinking?.messageTimestamp === message.timestamp) {
			streamingComponents.add(component);
		}

		self.contentContainer.clear();
		const hasActiveThinking =
			activeThinking?.messageTimestamp === message.timestamp &&
			message.content.some((content) => content.type === "thinking");
		const hasVisibleContent =
			hasActiveThinking ||
			message.content.some(
				(content) =>
					(content.type === "text" && content.text.trim()) ||
					(content.type === "thinking" && content.thinking.trim()),
			);
		if (hasVisibleContent) self.contentContainer.addChild(new Spacer(1));

		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];

			if (content.type === "text" && content.text.trim()) {
				self.contentContainer.addChild(
					new Markdown(
						content.text.trim(),
						self.outputPad,
						0,
						self.markdownTheme,
					),
				);
				continue;
			}

			if (content.type !== "thinking") continue;

			const runStartIndex = i;
			const hasVisibleContentBefore = message.content
				.slice(0, runStartIndex)
				.some(
					(previous) =>
						(previous.type === "text" && previous.text.trim()) ||
						(previous.type === "thinking" && previous.thinking.trim()),
				);
			const thinkingBlocks: string[] = [];
			for (; i < message.content.length; i++) {
				const thinkingContent = message.content[i];
				if (thinkingContent.type !== "thinking") break;
				const thinking = thinkingContent.thinking.trim();
				if (thinking) thinkingBlocks.push(thinking);
			}
			const runEndIndex = i - 1;
			i--;
			const active = isActiveRun(message, runStartIndex, runEndIndex);
			if (thinkingBlocks.length === 0 && !active) continue;
			if (hasVisibleContentBefore) {
				self.contentContainer.addChild(new Spacer(1));
			}

			const elapsedMs = activeThinking
				? Math.max(1, Date.now() - activeThinking.startedAt)
				: undefined;
			const completedMs = getCompletedDuration(
				message.timestamp,
				runStartIndex,
				runEndIndex,
			);
			const durationMs = active ? elapsedMs : completedMs;
			const durationText =
				durationMs === undefined
					? undefined
					: formatThoughtDuration(durationMs);

			let heading: string;
			if (active) {
				const label = self.hiddenThinkingLabel || "Thinking...";
				heading =
					animatedScan(label, thinkingStyle, highlightStyle, animationFrame) +
					(durationText ? thinkingStyle(` · ${durationText}`) : "");
			} else {
				heading = thinkingStyle(
					durationText
						? `Thought for ${durationText}`
						: self.hiddenThinkingLabel || "Thinking...",
				);
			}
			self.contentContainer.addChild(new Text(heading, self.outputPad, 0));

			if (mode === "summary") {
				// Second line: the latest decision title, animated (typing /
				// backspace-retype) while the run is active or the effect is playing.
				// While the effect is mid-play the animated text is authoritative;
				// the persisted title is only a fallback when idle (e.g. resumed
				// sessions) — otherwise the full title would flash for one frame
				// right after the backspace reaches zero.
				const animated = summaryLineText(summaryLine);
				const titleText =
					animated ||
					(!isSummaryLineActive(summaryLine)
						? getCompletedTitle(
								message.timestamp,
								runStartIndex,
								runEndIndex,
							) || ""
						: "");
				// Keep the second line present even while the effect sits between
				// characters (backspace just reached zero). An empty Text renders
				// nothing, so the styled empty string still occupies one row.
				if (titleText || isSummaryLineActive(summaryLine)) {
					self.contentContainer.addChild(
						renderSummaryLine(titleText, summaryTitleStyle, self.outputPad),
					);
				}
			} else if (config.previewLines > 0) {
				const previewSource = thinkingBlocks.join("\n\n");
				if (previewSource.trim()) {
					self.contentContainer.addChild(
						new CompactPreview(
							previewSource.trim(),
							self.outputPad,
							thinkingStyle,
						),
					);
				}
			}

			const hasVisibleContentAfter = message.content
				.slice(i + 1)
				.some(
					(next) =>
						(next.type === "text" && next.text.trim()) ||
						(next.type === "thinking" && next.thinking.trim()),
				);
			if (hasVisibleContentAfter) self.contentContainer.addChild(new Spacer(1));
		}

		const hasToolCalls = message.content.some(
			(content) => content.type === "toolCall",
		);
		self.hasToolCalls = hasToolCalls;

		if (message.stopReason === "length") {
			self.contentContainer.addChild(new Spacer(1));
			self.contentContainer.addChild(
				new Text(
					activeTheme
						? activeTheme.fg(
								"error",
								"Error: Model stopped because it reached the maximum output token limit. The response may be incomplete.",
							)
						: "Error: Model stopped because it reached the maximum output token limit. The response may be incomplete.",
					self.outputPad,
					0,
				),
			);
		} else if (!hasToolCalls) {
			if (message.stopReason === "aborted") {
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				self.contentContainer.addChild(new Spacer(1));
				self.contentContainer.addChild(
					new Text(
						activeTheme ? activeTheme.fg("error", abortMessage) : abortMessage,
						self.outputPad,
						0,
					),
				);
			} else if (message.stopReason === "error") {
				const errorMessage = message.errorMessage || "Unknown error";
				self.contentContainer.addChild(new Spacer(1));
				self.contentContainer.addChild(
					new Text(
						activeTheme
							? activeTheme.fg("error", `Error: ${errorMessage}`)
							: `Error: ${errorMessage}`,
						self.outputPad,
						0,
					),
				);
			}
		}
	}

	function startThinking(
		message: AssistantMessage,
		contentIndex: number,
		ctx: {
			modelRegistry: ModelRegistry;
			model?: Parameters<ModelRegistry["complete"]>[0] | undefined;
		},
	) {
		activeThinking = {
			messageTimestamp: message.timestamp,
			contentIndex,
			startedAt: Date.now(),
		};
		streamingComponents.clear();
		animationFrame = 0;
		runGeneration++;
		resetSummaryRun();
		pendingRegistry = ctx.modelRegistry;
		pendingActiveModel = ctx.model;
		// First summary fires early (firstSummaryDelayMs); subsequent ones
		// follow wall-clock period boundaries counted from the start of
		// thinking (startedAt + k·summaryIntervalMs).
		nextSummaryAt = Date.now() + config.firstSummaryDelayMs;

		// Pi may have rendered the empty thinking_start partial just before this
		// extension receives the event. Re-render immediately so the user sees
		// the animation without waiting for the first delta.
		if (latestComponent && latestComponentTimestamp === message.timestamp) {
			streamingComponents.add(latestComponent);
			const self = latestComponent as unknown as AssistantInternals;
			self.updateContent(message);
			activeTui?.requestRender();
		}

		if (animationTimer) clearInterval(animationTimer);
		animationTimer = setInterval(() => {
			animationFrame++;

			if (activeThinking) {
				const now = Date.now();
				if (now >= nextSummaryAt) {
					if (!firstSummaryDone) {
						// The first summary already fired at firstSummaryDelayMs:
						// the next boundary is the first full period from the
						// start of thinking.
						firstSummaryDone = true;
						nextSummaryAt = activeThinking.startedAt + config.summaryIntervalMs;
					} else {
						// Advance to the next wall-clock period boundary. The
						// period is fixed (startedAt + k·interval) and never
						// shifts because a summary is slow — the seconds stay
						// periodic.
						const elapsed = now - activeThinking.startedAt;
						nextSummaryAt =
							activeThinking.startedAt +
							(Math.floor(elapsed / config.summaryIntervalMs) + 1) *
								config.summaryIntervalMs;
					}

					const session = ensureSummarySession();
					// Blocked: if the previous summary is still in flight, skip
					// this boundary. The next period retries with everything
					// accumulated since the last capture point.
					if (session && !session.isBusy()) {
						// The chunk covers everything since the last capture point.
						// The full text is kept intact for the final end-of-run
						// summary.
						let chunk = fullRunText.slice(capturedLength);
						capturedLength = fullRunText.length;
						// Bound request size: keep the tail — decisions converge at
						// the end.
						if (countChars(chunk) > config.maxChunkChars) {
							chunk = sliceChars(
								chunk,
								countChars(chunk) - config.maxChunkChars,
								countChars(chunk),
							);
						}
						session.summarize(chunk);
					}
				}
			}

			if (isSummaryLineActive(summaryLine)) {
				advanceSummaryLine(summaryLine);
			}

			if (mode !== "expanded") {
				for (const component of streamingComponents) {
					const self = component as unknown as AssistantInternals;
					if (self.lastMessage) self.updateContent(self.lastMessage);
				}
			}
			activeTui?.requestRender();
		}, config.animationIntervalMs);
	}

	function ensureSummarySession() {
		if (!pendingRegistry) return undefined;
		if (!resolvedModel) {
			resolvedModel = getSummarizerModel(pendingRegistry, pendingActiveModel);
			if (!resolvedModel) return undefined;
		}
		if (!summarySession) {
			summarySession = new SummarySession(
				resolvedModel,
				pendingRegistry,
				(title) => {
					setSummaryLineText(summaryLine, title);
					for (const component of streamingComponents) {
						const self = component as unknown as AssistantInternals;
						if (self.lastMessage) self.updateContent(self.lastMessage);
					}
					activeTui?.requestRender();
				},
			);
		}
		return summarySession;
	}

	function runTargets(messageTimestamp: number) {
		return [...renderedComponents].filter(
			(component) =>
				(component as unknown as AssistantInternals).lastMessage?.timestamp ===
				messageTimestamp,
		);
	}

	/** Keep the animation loop alive until the summary line effect finishes. */
	function playSummaryLineToIdle(targets: AssistantMessageComponent[]) {
		if (animationTimer) clearInterval(animationTimer);
		animationTimer = setInterval(() => {
			animationFrame++;
			advanceSummaryLine(summaryLine);
			for (const component of targets) {
				const self = component as unknown as AssistantInternals;
				if (self.lastMessage) self.updateContent(self.lastMessage);
			}
			activeTui?.requestRender();
			if (!isSummaryLineActive(summaryLine)) {
				clearInterval(animationTimer);
				animationTimer = undefined;
			}
		}, config.animationIntervalMs);
	}

	function finishThinking(shutdown = false) {
		if (!activeThinking) return;
		const finished = activeThinking;
		const durationMs = Math.max(1, Date.now() - finished.startedAt);
		let durations = completedDurations.get(finished.messageTimestamp);
		if (!durations) {
			durations = new Map();
			completedDurations.set(finished.messageTimestamp, durations);
		}
		durations.set(finished.contentIndex, durationMs);

		const finalTitle = summarySession?.lastCompletedTitle;
		if (finalTitle) {
			let titles = completedTitles.get(finished.messageTimestamp);
			if (!titles) {
				titles = new Map();
				completedTitles.set(finished.messageTimestamp, titles);
			}
			titles.set(finished.contentIndex, finalTitle);
		}

		pi.appendEntry<DurationEntryData>(DURATION_ENTRY_TYPE, {
			messageTimestamp: finished.messageTimestamp,
			contentIndex: finished.contentIndex,
			durationMs,
			finalTitle,
		});

		summarySession?.abortPending();

		// Final summary: one fresh request (no history) with the COMPLETE run
		// text, so the title reflects the whole decision process regardless of
		// whether chunk summaries ran. Skipped during shutdown.
		if (!shutdown && fullRunText.trim() && pendingRegistry) {
			const model =
				resolvedModel ??
				getSummarizerModel(pendingRegistry, pendingActiveModel);
			if (model) {
				const generation = runGeneration;
				finalRequest?.abort();
				finalRequest = new FinalSummaryRequest(
					model,
					pendingRegistry,
					(title) => {
						if (generation !== runGeneration) return; // a new run started
						setSummaryLineText(summaryLine, title);
						// Overwrite the persisted title with the final one.
						let titles = completedTitles.get(finished.messageTimestamp);
						if (!titles) {
							titles = new Map();
							completedTitles.set(finished.messageTimestamp, titles);
						}
						titles.set(finished.contentIndex, title);
						pi.appendEntry<DurationEntryData>(DURATION_ENTRY_TYPE, {
							messageTimestamp: finished.messageTimestamp,
							contentIndex: finished.contentIndex,
							durationMs,
							finalTitle: title,
						});
						playSummaryLineToIdle(runTargets(finished.messageTimestamp));
					},
				);
				finalRequest.run(fullRunText);
			}
		}

		activeThinking = undefined;
		pendingRegistry = undefined;
		pendingActiveModel = undefined;
		resolvedModel = undefined;
		if (animationTimer) clearInterval(animationTimer);
		animationTimer = undefined;

		const components = [...streamingComponents];
		streamingComponents.clear();
		for (const component of components) {
			const self = component as unknown as AssistantInternals;
			if (self.lastMessage) self.updateContent(self.lastMessage);
		}

		// If a typewriter/backspace effect is still playing, keep the animation
		// loop running until it finishes so the title does not freeze mid-effect.
		if (isSummaryLineActive(summaryLine)) {
			playSummaryLineToIdle(components);
		}
		activeTui?.requestRender();
	}

	function setMode(next: ThinkingViewMode) {
		if (next === mode) return;
		mode = next;
		for (const component of renderedComponents) {
			const self = component as unknown as AssistantInternals;
			self.hideThinkingBlock = next !== "expanded";
			if (self.lastMessage) self.updateContent(self.lastMessage);
		}
		activeTui?.invalidate();
		activeTui?.requestRender(true);
	}

	pi.on("message_update", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const update = event.assistantMessageEvent;

		if (update.type === "thinking_start") {
			if (activeThinking?.messageTimestamp === event.message.timestamp) {
				// Responses-compatible providers emit a fresh thinking_start per
				// summary/reasoning item. Follow the new block without resetting the
				// run's start time or summary state.
				activeThinking.contentIndex = update.contentIndex;
			} else {
				if (activeThinking) finishThinking();
				startThinking(event.message, update.contentIndex, ctx);
			}
		} else if (update.type === "thinking_delta") {
			if (!activeThinking) {
				startThinking(event.message, update.contentIndex, ctx);
			} else if (activeThinking.messageTimestamp === event.message.timestamp) {
				activeThinking.contentIndex = update.contentIndex;
			}
			// Accumulate the raw thinking text. The full text is kept for the
			// final end-of-run summary; chunks are sliced from it at boundaries.
			if (activeThinking) {
				fullRunText += update.delta;
			}
		} else if (
			update.type === "text_start" ||
			update.type === "toolcall_start" ||
			update.type === "toolcall_delta"
		) {
			finishThinking();
		}
	});

	// OpenAI-compatible providers may not close reasoning until the response ends.
	pi.on("tool_execution_start", () => finishThinking());
	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") finishThinking();
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		prototype.updateContent = patchedUpdateContent;
		patchInstalled = true;
		restoreThinkingRecords(
			ctx.sessionManager.getBranch(),
			completedDurations,
			completedTitles,
		);
		activeTheme = ctx.ui.theme;

		ctx.ui.setWidget(WIDGET_ID, (tui) => {
			activeTui = tui;
			return { render: () => [], invalidate() {} };
		});

		refreshRenderedComponents();
	});

	pi.on("session_tree", (_event, ctx) => {
		restoreThinkingRecords(
			ctx.sessionManager.getBranch(),
			completedDurations,
			completedTitles,
		);
		refreshRenderedComponents();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		finishThinking(true);
		finalRequest?.abort();
		finalRequest = undefined;
		if (animationTimer) clearInterval(animationTimer);
		animationTimer = undefined;
		activeTui = undefined;
		activeTheme = undefined;
		latestComponent = undefined;
		latestComponentTimestamp = undefined;
		completedDurations.clear();
		completedTitles.clear();
		renderedComponents.clear();
		streamingComponents.clear();
		if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET_ID, undefined);

		if (patchInstalled) {
			prototype.updateContent = originalUpdateContent;
			patchInstalled = false;
		}
	});
}

/** Compact preview with a fixed line cap, from compact-thinking. */
class CompactPreview implements Component {
	private text: string;
	private padding: number;
	private style: (text: string) => string;

	constructor(text: string, padding: number, style: (text: string) => string) {
		this.text = text;
		this.padding = padding;
		this.style = style;
	}

	render(width: number) {
		const lines = new Text(this.style(this.text), this.padding, 0).render(
			width,
		);
		if (lines.length <= config.previewLines) return lines;

		const hiddenLines = lines.length - config.previewLines;
		const noun = hiddenLines === 1 ? "line" : "lines";
		const hint = `... (${hiddenLines} more ${noun})`;
		const hintLines = new Text(this.style(hint), this.padding, 0).render(width);
		return [...hintLines, ...lines.slice(-config.previewLines)];
	}

	invalidate() {}
}
