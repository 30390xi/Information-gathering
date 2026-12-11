/**
 * OpenAI 兼容的 Chat Completions 调用。DeepSeek、通义千问、智谱、Kimi、豆包、本地 Ollama 都走这一套。
 * 这里只管调一套模型；按场景选模型、失败换备用见 router.ts。
 *
 * 「额外请求参数」会原样合并进请求体，用来传各家的扩展开关，例如 DeepSeek 的
 * {"thinking":{"type":"disabled"}}（不传时 DeepSeek 默认开启思考模式，打分会又慢又贵）。
 */
import { parseExtraBody, parseExtraHeaders, type AiConnection } from "../settings.ts";
import { parseUsage, recordAiUsage, type TokenUsage } from "./usage.ts";

export type ChatResult = { content: string; model: string; usage: TokenUsage | null; ms: number };

type ChatResponse = {
  model?: string;
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
  usage?: unknown;
  error?: { message?: string };
};

/** http：接口返回了错误状态码；timeout / network：超时、连不上；truncated：输出被截断；bad_response：返回的不是 JSON */
export type AiErrorKind = "http" | "timeout" | "network" | "truncated" | "bad_response";

/** 调用失败。status 是 HTTP 状态码（有的话）；如果接口已经返回了回复（例如输出被截断），usage 是这次实际消耗的 Token */
export class AiCallError extends Error {
  usage: TokenUsage | null;
  status: number | null;
  kind: AiErrorKind | null;
  constructor(message: string, usage: TokenUsage | null = null, opts: { status?: number; kind?: AiErrorKind } = {}) {
    super(message);
    this.name = "AiCallError";
    this.usage = usage;
    this.status = opts.status ?? null;
    this.kind = opts.kind ?? (opts.status ? "http" : null);
  }
}

/** 取出错误里带的 Token 用量（没有就是 null） */
export function usageOfError(err: unknown): TokenUsage | null {
  return err instanceof AiCallError ? err.usage : null;
}

export function chatEndpoint(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/chat\/completions$/, "") + "/chat/completions";
}

let fetchForTest: typeof fetch | null = null;
/** 测试用：替换发请求的 fetch（按地址模拟各家接口的成功、限流、超时） */
export function setAiFetchForTest(fn: typeof fetch | null): void {
  fetchForTest = fn;
}

const HTTP_HINT: Record<number, string> = { 401: "密钥无效", 402: "账户余额不足", 403: "没有访问权限", 404: "地址或模型不存在", 429: "请求过于频繁" };

export async function chatCompletion(
  s: AiConnection,
  prompts: { system: string; user: string },
  opts: { signal?: AbortSignal; maxTokens?: number; fetchImpl?: typeof fetch } = {},
): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: s.model,
    temperature: s.temperature,
    messages: [
      { role: "system", content: prompts.system },
      { role: "user", content: prompts.user },
    ],
    ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
    ...(s.jsonMode ? { response_format: { type: "json_object" } } : {}),
    ...parseExtraBody(s.extraBody),
  };
  const t0 = Date.now();
  let res: Response;
  let text: string;
  try {
    res = await (opts.fetchImpl ?? fetchForTest ?? fetch)(chatEndpoint(s.baseUrl), {
      method: "POST",
      headers: {
        ...parseExtraHeaders(s.extraHeaders ?? ""),
        "content-type": "application/json",
        ...(s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: opts.signal ?? AbortSignal.timeout(s.timeoutSec * 1000),
    });
    text = await res.text();
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") throw new AiCallError(`AI 接口超时（${Math.round((Date.now() - t0) / 1000)} 秒没有返回）`, null, { kind: "timeout" });
    const cause = err instanceof Error && err.cause instanceof Error ? `（${err.cause.message}）` : "";
    throw new AiCallError(`AI 接口连不上：${err instanceof Error ? err.message : String(err)}${cause}`, null, { kind: "network" });
  }
  if (!res.ok) {
    const hint = HTTP_HINT[res.status] ?? (res.status >= 500 ? `服务端出错（HTTP ${res.status}）` : `HTTP ${res.status}`);
    throw new AiCallError(`AI 接口${hint}：${text.slice(0, 200)}`, null, { status: res.status });
  }
  let data: ChatResponse;
  try {
    data = JSON.parse(text) as ChatResponse;
  } catch {
    throw new AiCallError("AI 接口返回的不是 JSON：" + text.slice(0, 120), null, { kind: "bad_response" });
  }
  const choice = data.choices?.[0];
  const content = choice?.message?.content ?? "";
  const usage = parseUsage(data.usage);
  // 被截断的输出也已经计费，把用量带出去
  if (choice?.finish_reason === "length") throw new AiCallError("AI 输出被截断（max_tokens 不够或批量太大）", usage, { kind: "truncated" });
  return { content, model: data.model ?? s.model, usage, ms: Date.now() - t0 };
}

function isValidTestReply(content: string): boolean {
  if (/"ok"\s*:\s*true/i.test(content)) return true;
  const m = /\{[\s\S]*\}/.exec(content);
  if (!m) return false;
  try {
    const obj = JSON.parse(m[0]) as Record<string, unknown>;
    return Boolean(obj && typeof obj === "object" && !Array.isArray(obj) && "ok" in obj && obj.ok !== false);
  } catch {
    return false;
  }
}

/** 设置页的「测试连接」：发一条最小请求，确认地址、密钥、模型和 JSON 模式都可用。 */
export async function testAi(s: AiConnection): Promise<{ ok: boolean; model: string; ms: number; reply: string }> {
  let r: ChatResult;
  try {
    r = await chatCompletion(
      s,
      { system: "你是接口连通性测试助手。只输出 JSON。", user: '请原样输出：{"ok":true}' },
      { maxTokens: 256, signal: AbortSignal.timeout(Math.min(s.timeoutSec, 60) * 1000) },
    );
  } catch (err) {
    recordAiUsage({ purpose: "test", model: s.model, usage: usageOfError(err), ok: false });
    throw err;
  }
  recordAiUsage({ purpose: "test", model: s.model, usage: r.usage, ok: true });
  return { ok: isValidTestReply(r.content), model: r.model, ms: r.ms, reply: r.content.slice(0, 200) };
}
