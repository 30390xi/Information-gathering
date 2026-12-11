/**
 * 按场景调用模型，失败自动换备用。
 *
 * 场景（舆情研判 / 简报与报告撰写）各有一串模型：第一个是主模型，后面按顺序是备用；报告没单独指定时跟随研判。
 * 一次调用按顺序试：超时、连不上、HTTP 4xx / 5xx、输出被截断、返回内容解析不了，都换下一个已启用、配好了的模型，
 * 直到成功或者全部失败。冷却中的模型直接跳过（见 health.ts），全都在冷却时只试冷却最早到期的那个。
 *
 * 每一次尝试都按那套模型的模型名记用量（单价按它查）：失败的记一次失败调用和已经消耗的 Token，成功的才计研判条数。
 * 换了备用、模型进入冷却或恢复，都在服务端日志里打一行。
 */
import { aiNow, coolingUntil, isCooling, markFailed, markOk } from "./health.ts";
import { AiCallError, chatCompletion, usageOfError } from "./client.ts";
import { recordAiUsage, type TokenUsage } from "./usage.ts";
import { aiBlockedText, profileUsable, sceneProfiles, settingsFor, type AiProfile, type AiSettings } from "../settings.ts";
import { AI_SCENE_TEXT, type AiScene, type AiUsagePurpose } from "../../shared/types.ts";

export type ChatPrompts = { system: string; user: string };
export type ChatReply = { content: string; model: string; usage: TokenUsage | null };
/** 发一次请求：默认走 chatCompletion；测试时换成模拟的 */
export type ChatTransport = (profile: AiProfile, prompts: ChatPrompts, opts: { maxTokens?: number; signal: AbortSignal }) => Promise<ChatReply>;
/** 各模块原有的测试钩子：拿到提示词和（这次尝试的）模型设置，返回回复 */
export type LegacyAiCaller = (prompts: ChatPrompts, s: AiSettings) => Promise<{ content: string; model: string; usage?: TokenUsage | null }>;

export function transportFromCaller(fn: LegacyAiCaller): ChatTransport {
  return async (profile, prompts) => {
    const r = await fn(prompts, settingsFor(profile));
    return { content: r.content, model: r.model, usage: r.usage ?? null };
  };
}

const defaultTransport: ChatTransport = async (profile, prompts, opts) => {
  const r = await chatCompletion(profile, prompts, { maxTokens: opts.maxTokens, signal: opts.signal });
  return { content: r.content, model: r.model, usage: r.usage };
};

export type SceneCallOptions<T> = {
  /** 用量记在哪个用途下 */
  purpose: AiUsagePurpose;
  /** 成功时计入的研判条数 */
  items?: number;
  maxTokens?: number;
  /** 超时至少这么多秒（报告一次要写很多字，比研判慢） */
  minTimeoutSec?: number;
  /** 解析回复；抛错算这次失败，换下一个模型 */
  parse: (content: string) => T;
  /** 测试钩子：给了就用它发请求，而且不要求模型填了密钥 */
  transport?: ChatTransport;
  /** 日志里场景名后面的说明，例如「（项目「九寨沟」）」 */
  label?: string;
};

export type SceneCallResult<T> = {
  value: T;
  content: string;
  /** 接口返回的模型名（没有就是配置里的） */
  model: string;
  profile: AiProfile;
  /** 这次先失败了哪些模型（按顺序） */
  failed: AiProfile[];
};

/** 场景里一个能用的模型都没有 */
export class AiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiUnavailableError";
  }
}

/** 参数/请求头有误、密钥无效、余额不足、无权访问、地址或模型不存在：等着也不会好，直接冷却 */
function isSevere(err: unknown): boolean {
  return err instanceof AiCallError && (err.status === 400 || err.status === 401 || err.status === 402 || err.status === 403 || err.status === 404);
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** 这次按什么顺序试：跳过冷却中的；全都在冷却时只试冷却最早到期的那个 */
export function attemptOrder(chain: AiProfile[], now = aiNow()): AiProfile[] {
  const active = chain.filter((p) => !isCooling(p.id, now));
  if (active.length || !chain.length) return active;
  return [chain.reduce((a, b) => (coolingUntil(b.id) < coolingUntil(a.id) ? b : a))];
}

/** 场景里能用的模型（按顺序，不看冷却） */
export function usableChain(scene: AiScene, requireKey = true): AiProfile[] {
  return sceneProfiles(scene).filter((p) => profileUsable(p, requireKey));
}

export async function chatCompletionFor<T>(scene: AiScene, prompts: ChatPrompts, opts: SceneCallOptions<T>): Promise<SceneCallResult<T>> {
  const chain = usableChain(scene, !opts.transport);
  if (!chain.length) throw new AiUnavailableError(aiBlockedText(scene));
  const order = attemptOrder(chain);
  const transport = opts.transport ?? defaultTransport;
  const where = `[ai] ${AI_SCENE_TEXT[scene]}${opts.label ?? ""}`;
  const failed: { profile: AiProfile; error: unknown }[] = [];

  const fail = (p: AiProfile, err: unknown, usage: TokenUsage | null, next: AiProfile | undefined) => {
    recordAiUsage({ purpose: opts.purpose, model: p.model, usage, ok: false });
    const cooled = markFailed(p.id, messageOf(err), isSevere(err));
    failed.push({ profile: p, error: err });
    const cool = cooled ? `，冷却 ${Math.round(cooled / 60_000)} 分钟` : "";
    const then = next ? `，切换到备用「${next.name}」（${next.model}）` : "";
    console.warn(`${where}：「${p.name}」（${p.model}）失败：${messageOf(err).slice(0, 160)}${cool}${then}`);
  };

  for (const [i, p] of order.entries()) {
    const next = order[i + 1];
    let reply: ChatReply;
    try {
      const timeoutSec = Math.max(p.timeoutSec, opts.minTimeoutSec ?? 0);
      reply = await transport(p, prompts, { maxTokens: opts.maxTokens, signal: AbortSignal.timeout(timeoutSec * 1000) });
    } catch (err) {
      fail(p, err, usageOfError(err), next);
      continue;
    }
    let value: T;
    try {
      value = opts.parse(reply.content);
    } catch (err) {
      // 拿到了回复但用不了：Token 已经花了，照记
      fail(p, err, reply.usage, next);
      continue;
    }
    recordAiUsage({ purpose: opts.purpose, model: p.model, usage: reply.usage, items: opts.items, ok: true });
    if (markOk(p.id)) console.log(`[ai] 「${p.name}」（${p.model}）恢复正常`);
    if (failed.length) console.warn(`${where}：由备用模型「${p.name}」（${p.model}）完成`);
    return { value, content: reply.content, model: reply.model || p.model, profile: p, failed: failed.map((f) => f.profile) };
  }

  // 只试了一个：原样抛出（错误信息、Token 用量都在里面）
  if (failed.length === 1) throw failed[0]!.error;
  throw new Error(`${failed.length} 套模型都失败了：${failed.map((f) => `「${f.profile.name}」${messageOf(f.error).slice(0, 80)}`).join("；")}`);
}

/** 场景现在的情况：主模型；主模型冷却中时说明由谁接替（总览「运行状态」用） */
export function sceneStatus(scene: AiScene): { primary: AiProfile | null; degraded: string | null } {
  const chain = usableChain(scene);
  const primary = chain[0] ?? null;
  if (!primary || !isCooling(primary.id)) return { primary, degraded: null };
  const backup = chain.find((p) => !isCooling(p.id));
  return {
    primary,
    degraded: backup ? `主模型「${primary.name}」冷却中，由备用「${backup.name}」接替` : `${AI_SCENE_TEXT[scene]}的模型都在冷却中（连续失败），稍后自动重试`,
  };
}
