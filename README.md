# pi-thinking-summary

A [Pi](https://pi.dev/) extension that hides the raw chain of thought and shows a live **decision title** — summarized every N seconds by the model itself while it is still thinking.

## Features

- **Completely hidden thinking** by default: the raw chain of thought never appears.
- **Line 1**: `Thinking... · 12s` with a scan-highlight animation while reasoning; `Thought for 12s` when done.
- **Line 2** (after 5s of thinking): a short decision title generated from the thinking content via a built-in prompt (~10 Chinese characters).
  - The title appears with a **typewriter effect** (left to right).
  - At the next interval the new chunk is summarized and the title is replaced with a **backspace-then-retype effect**.
- **Rolling summary context**: every summary request carries the full history of previous summary prompts and titles, so titles stay coherent across chunks.
- **Fixed period, serial summaries**: summaries start at wall-clock period boundaries (`summaryIntervalMs`); the seconds stay periodic and never shift with summary latency. If a summary is still in flight at a boundary, that boundary is skipped (blocked) and the next one retries with everything accumulated since the last capture point.
- **Final summary on completion**: when a thinking run ends, the **complete** thinking text is summarized once more in a fresh request (no history), so the final title reflects the whole decision process. The result replaces the title with a backspace-then-retype effect and is persisted.
- **Three view modes**, switched with the `/thinking-summary` slash command (no argument cycles to the next mode):
  1. `summary` — duration line + decision title (default)
  2. `compact` — duration line + collapsed preview of the raw thinking (like compact-thinking)
  3. `expanded` — Pi's built-in full thinking renderer

  `/thinking-summary` with no argument cycles summary → compact → expanded → summary. Pass a mode name (e.g. `/thinking-summary expanded`) to switch directly; tab-completion suggests the three modes. The extension registers no shortcut, so all built-in keys stay untouched.
- **Persistence**: duration and final title are stored in session entries, so `/resume` restores them.

## Credits

This extension is derived from [pi-compact-thinking](https://github.com/nostalfinals/pi-compact-thinking) by Nostal Yuu (MIT) — the `compact` view mode and the animated rendering approach build on its design.

```bash
pi install npm:pi-thinking-summary
```

Restart Pi after installation.

## Compatibility

Tested with Pi `0.84.1`.

This extension monkey-patches Pi's internal assistant-message renderer. Internal UI APIs may change in future Pi releases.

## Configuration

Created automatically on first load at `$PI_CODING_AGENT_DIR/thinking-summary.json` (or `~/.pi/agent/thinking-summary.json`):

```json
{
  "mode": "summary",
  "summaryIntervalMs": 10000,
  "firstSummaryDelayMs": 3000,
  "animationIntervalMs": 90,
  "previewLines": 3,
  "summarizerModel": null,
  "promptPath": null,
  "maxChunkChars": 8000
}
```

- `mode` — initial view mode: `"summary"` | `"compact"` | `"expanded"`.
- `summaryIntervalMs` — period between summary requests, counted from the start of thinking (default 10000).
- `firstSummaryDelayMs` — delay before the FIRST summary fires (default 3000); subsequent summaries follow the period boundaries (e.g. 3s → 10s → 20s → 30s…).
- `animationIntervalMs` — animation frame interval in ms.
- `previewLines` — preview lines retained in `compact` mode; `0` hides the preview.
- `summarizerModel` — `"provider/modelId"` for summary requests; `null` uses the currently active model. Nested calls force thinking off (`thinking: {type: "disabled"}` on OpenAI-completions models), so a fast flash model works well.
- `promptPath` — path to a custom summary prompt; `{{思考内容}}` is replaced with the chunk. Defaults to the built-in decision-title prompt.
- `maxChunkChars` — cap on the thinking text sent per summary request (keeps the tail).

Restart Pi or reload the extension after changing the configuration.
