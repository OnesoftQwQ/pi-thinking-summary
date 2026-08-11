import type { Api, Message, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { buildSummaryPrompt } from "./prompt.ts";

/**
 * One summarization session per thinking run.
 *
 * - Maintains the full conversation context: every request carries the
 *   history of previous (prompt, title) pairs, so titles stay coherent.
 * - Serial and blocking: at most one request in flight. If a new period
 *   boundary arrives while a request is still running, that boundary is
 *   skipped (blocked) and the next request starts only after the previous
 *   one completes, at the next period boundary.
 * - The history only contains completed pairs.
 */
export class SummarySession {
	private history: Array<{ role: "user" | "assistant"; content: string }> = [];
	private controller: AbortController | undefined;
	private lastTitle: string | undefined;
	private everCompleted = false;

	constructor(
		private model: Model<Api>,
		private registry: ModelRegistry,
		private onTitle: (title: string) => void,
		private maxTokens = 80,
	) {}

	get lastCompletedTitle(): string | undefined {
		return this.lastTitle;
	}

	get hasCompletedTitle(): boolean {
		return this.everCompleted;
	}

	/** True while a summary request is in flight (blocks new period starts). */
	isBusy(): boolean {
		return this.controller !== undefined;
	}

	/**
	 * Issue a summary request for a new thinking chunk. Blocked while a
	 * previous request is still in flight: the call is ignored and the caller
	 * retries at the next period boundary. Never rejects.
	 */
	summarize(chunk: string) {
		const text = chunk.trim();
		if (!text) return;
		if (this.controller) return; // blocked: previous summary still running

		const controller = new AbortController();
		this.controller = controller;

		const prompt = buildSummaryPrompt(text);
		const timestamp = Date.now();
		const messages: Message[] = [
			...this.history.map((entry) =>
				entry.role === "user"
					? {
							role: "user" as const,
							content: [{ type: "text" as const, text: entry.content }],
							timestamp,
						}
					: {
							role: "assistant" as const,
							content: [{ type: "text" as const, text: entry.content }],
							timestamp,
							api: "pi-messages" as const,
							provider: "pi" as const,
							model: "summary",
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									total: 0,
								},
							},
							stopReason: "stop" as const,
						},
			),
			{
				role: "user" as const,
				content: [{ type: "text" as const, text: prompt }],
				timestamp,
			},
		];

		void this.registry
			.complete(
				this.model,
				{ messages },
				{
					signal: controller.signal,
					maxTokens: this.maxTokens,
					temperature: 0.2,
					// Disable thinking on the nested call. DeepSeek-style endpoints
					// default to thinking ON when no effort is sent (measured:
					// 33/35 output tokens were reasoning), so force it off.
					// samplingParams merges raw body fields last; only sent for
					// OpenAI-completions models (OpenAI-responses rejects it).
					...(this.model.api === "openai-completions"
						? { samplingParams: { thinking: { type: "disabled" } } }
						: {}),
				},
			)
			.then((response) => {
				const title = extractTitle(response);
				if (!title) return;
				this.history.push({ role: "user", content: prompt });
				this.history.push({ role: "assistant", content: title });
				this.lastTitle = title;
				this.everCompleted = true;
				this.onTitle(title);
			})
			.catch(() => {
				// Aborted or failed summary: skip this chunk, next period retries.
			})
			.finally(() => {
				this.controller = undefined;
			});
	}

	/** Abort the in-flight request (called when the run ends). Idempotent. */
	abortPending() {
		this.controller?.abort();
		this.controller = undefined;
	}
}

function extractTitle(response: {
	content: Array<{ type?: string; text?: string }>;
}): string | undefined {
	const title = response.content
		.map((block) => block.text?.trim() ?? "")
		.filter(Boolean)
		.join(" ")
		.trim();
	if (!title) return undefined;
	// Strip quotes/punctuation the model may have added despite the prompt.
	return title.replace(/^["'「『]+|["'」』]+$/g, "").trim() || undefined;
}

/**
 * One-shot final summary issued when a thinking run ends. Uses the complete
 * run text and deliberately NO conversation history (fresh context), so the
 * title reflects the whole decision process, not just the last chunk.
 */
export class FinalSummaryRequest {
	private controller: AbortController | undefined;

	constructor(
		private model: Model<Api>,
		private registry: ModelRegistry,
		private onTitle: (title: string) => void,
	) {}

	/** Issue the request for the complete run text. Cancels any previous one. */
	run(text: string) {
		this.abort();
		this.controller = new AbortController();
		const prompt = buildSummaryPrompt(text.trim());
		if (!prompt) return;
		const messages: Message[] = [
			{
				role: "user",
				content: [{ type: "text", text: prompt }],
				timestamp: Date.now(),
			},
		];

		void this.registry
			.complete(
				this.model,
				{ messages },
				{
					signal: this.controller.signal,
					maxTokens: 80,
					temperature: 0.2,
					...(this.model.api === "openai-completions"
						? { samplingParams: { thinking: { type: "disabled" } } }
						: {}),
				},
			)
			.then((response) => {
				const title = extractTitle(response);
				if (title) this.onTitle(title);
			})
			.catch(() => {
				// Aborted or failed final summary: keep the last chunk title.
			})
			.finally(() => {
				this.controller = undefined;
			});
	}

	/** Cancel the in-flight final summary, if any. Idempotent. */
	abort() {
		this.controller?.abort();
		this.controller = undefined;
	}
}
