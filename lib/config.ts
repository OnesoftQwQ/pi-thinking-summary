import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ThinkingSummaryConfig, ThinkingViewMode } from "./types.ts";

const DEFAULT_CONFIG: ThinkingSummaryConfig = {
	mode: "summary",
	summaryIntervalMs: 10000,
	firstSummaryDelayMs: 3000,
	animationIntervalMs: 90,
	previewLines: 3,
	summarizerModel: null,
	promptPath: null,
	maxChunkChars: 8000,
};

const MODES: ThinkingViewMode[] = ["summary", "compact", "expanded"];

const AGENT_DIR =
	process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");

const CONFIG_PATH = join(AGENT_DIR, "thinking-summary.json");

function loadConfig(): ThinkingSummaryConfig {
	const path = CONFIG_PATH;

	if (!existsSync(path)) {
		mkdirSync(AGENT_DIR, { recursive: true });
		writeFileSync(path, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, "utf8");
	}

	let value: Partial<ThinkingSummaryConfig>;
	try {
		value = JSON.parse(
			readFileSync(path, "utf8"),
		) as Partial<ThinkingSummaryConfig>;
	} catch {
		throw new Error(`Invalid JSON in thinking-summary configuration: ${path}`);
	}

	if (
		(value.mode !== undefined && !MODES.includes(value.mode)) ||
		!Number.isInteger(value.summaryIntervalMs) ||
		(value.summaryIntervalMs ?? 0) < 1000 ||
		!Number.isInteger(value.firstSummaryDelayMs) ||
		(value.firstSummaryDelayMs ?? 0) < 1 ||
		!Number.isFinite(value.animationIntervalMs) ||
		(value.animationIntervalMs ?? 0) < 20 ||
		!Number.isInteger(value.previewLines) ||
		(value.previewLines ?? 0) < 0 ||
		!Number.isInteger(value.maxChunkChars) ||
		(value.maxChunkChars ?? 0) < 100 ||
		(value.summarizerModel !== undefined &&
			value.summarizerModel !== null &&
			typeof value.summarizerModel !== "string") ||
		(value.promptPath !== undefined &&
			value.promptPath !== null &&
			typeof value.promptPath !== "string")
	) {
		throw new Error(`Invalid thinking-summary configuration: ${path}`);
	}

	return { ...DEFAULT_CONFIG, ...value };
}

export const config = loadConfig();

export const agentDir = AGENT_DIR;
