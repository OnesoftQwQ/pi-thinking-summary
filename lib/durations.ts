import type { DurationEntryData } from "./types.ts";

export const DURATION_ENTRY_TYPE = "thinking-summary-record";

/**
 * Restore persisted thinking durations and final titles from session entries
 * so resumed sessions show "Thought for Xs" plus the last decision title.
 */
export function restoreThinkingRecords(
	entries: Array<{
		type: string;
		customType?: string;
		data?: unknown;
	}>,
	completedDurations: Map<number, Map<number, number>>,
	completedTitles: Map<number, Map<number, string>>,
) {
	completedDurations.clear();
	completedTitles.clear();
	for (const entry of entries) {
		if (
			entry.type !== "custom" ||
			entry.customType !== DURATION_ENTRY_TYPE ||
			!entry.data ||
			typeof entry.data !== "object"
		) {
			continue;
		}

		const data = entry.data as Partial<DurationEntryData>;
		if (
			typeof data.messageTimestamp !== "number" ||
			!Number.isFinite(data.messageTimestamp) ||
			typeof data.contentIndex !== "number" ||
			!Number.isInteger(data.contentIndex) ||
			typeof data.durationMs !== "number" ||
			!Number.isFinite(data.durationMs) ||
			data.durationMs < 1
		) {
			continue;
		}

		let durations = completedDurations.get(data.messageTimestamp);
		if (!durations) {
			durations = new Map();
			completedDurations.set(data.messageTimestamp, durations);
		}
		durations.set(data.contentIndex, data.durationMs);

		if (typeof data.finalTitle === "string" && data.finalTitle.trim()) {
			let titles = completedTitles.get(data.messageTimestamp);
			if (!titles) {
				titles = new Map();
				completedTitles.set(data.messageTimestamp, titles);
			}
			titles.set(data.contentIndex, data.finalTitle.trim());
		}
	}
}
