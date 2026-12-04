/**
 * OpenAI 兼容的 Chat Completions 调用。DeepSeek、通义千问、智谱、Kimi、豆包、本地 Ollama 都走这一套。
 *
 * 「额外请求参数」会原样合并进请求体，用来传各家的扩展开关，例如 DeepSeek 的
 * {"thinking":{"type":"disabled"}}（不传时 DeepSeek 默认开启思考模式，打分会又慢又贵）。
 */
import { parseExtraBody, type AiSettings } from "../settings.ts";

export type ChatResult = { content: string; model: string; usage: { prompt: number; completion: number } | null; ms: number };

type ChatResponse = {
  model?: string;
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
};

export function chatEndpoint(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/chat\/completions$/, "") + "/chat/completions";
}

export async function chatCompletion(
  s: AiSettings,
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
  const res = await (opts.fetchImpl ?? fetch)(chatEndpoint(s.baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", ...(s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal: opts.signal ?? AbortSignal.timeout(s.timeoutSec * 1000),
  });
  const text = await res.text();
  if (!res.ok) {
    const hint = res.status === 401 ? "密钥无效" : res.status === 402 ? "账户余额不足" : res.status === 429 ? "请求过于频繁" : `HTTP ${res.status}`;
    throw new Error(`AI 接口${hint}：${text.slice(0, 200)}`);
  }
  let data: ChatResponse;
  try {
    data = JSON.parse(text) as ChatResponse;
  } catch {
    throw new Error("AI 接口返回的不是 JSON：" + text.slice(0, 120));
  }
  const choice = data.choices?.[0];
  const content = choice?.message?.content ?? "";
  if (choice?.finish_reason === "length") throw new Error("AI 输出被截断（max_tokens 不够或批量太大）");
  return {
    content,
    model: data.model ?? s.model,
    usage: data.usage ? { prompt: data.usage.prompt_tokens ?? 0, completion: data.usage.completion_tokens ?? 0 } : null,
    ms: Date.now() - t0,
  };
}

/** 设置页的「测试连接」：发一条最小请求，确认地址、密钥、模型和 JSON 模式都可用。 */
export async function testAi(s: AiSettings): Promise<{ ok: boolean; model: string; ms: number; reply: string }> {
  const r = await chatCompletion(
    s,
    { system: "你是接口连通性测试助手。只输出 JSON。", user: '请原样输出：{"ok":true}' },
    { maxTokens: 50, signal: AbortSignal.timeout(Math.min(s.timeoutSec, 60) * 1000) },
  );
  return { ok: /"ok"\s*:\s*true/.test(r.content), model: r.model, ms: r.ms, reply: r.content.slice(0, 200) };
}
