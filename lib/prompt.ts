import { existsSync, readFileSync } from "node:fs";
import { config } from "./config.ts";

/**
 * Built-in decision-title prompt. A custom prompt can be supplied via the
 * `promptPath` config option; `{{思考内容}}` is replaced with the chunk.
 */
const DEFAULT_PROMPT = `请给下面这段思考起一个简短的"决策标题"。

要求：

* 10 个汉字左右
* 概括这段思考最终收敛到的核心设计决策
* 优先表达"要解决什么问题 / 采用什么方向"
* 不要罗列具体修改项
* 不要写成 TODO、操作步骤或 commit message
* 尽量避免直接使用变量名、函数名、字段名
* 不要概括思考过程本身，只概括最终决策
* 标题应自然、抽象、信息密度高
* 不需要以“决策标题”开头，直接输出内容
* 只输出标题，不加引号、解释或标点

思考：
{{思考内容}}`;

let cachedTemplate: string | undefined;
let cachedPath: string | null | undefined;

function loadTemplate(): string {
	const path = config.promptPath;
	if (path === cachedPath && cachedTemplate !== undefined) {
		return cachedTemplate;
	}
	cachedPath = path;
	cachedTemplate =
		path && existsSync(path) ? readFileSync(path, "utf8") : DEFAULT_PROMPT;
	return cachedTemplate;
}

/** Build the summary request for a thinking chunk. */
export function buildSummaryPrompt(chunk: string): string {
	return loadTemplate().replace("{{思考内容}}", chunk);
}
