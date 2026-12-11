import fs from 'node:fs';
import path from 'node:path';
import { HW_AI_MODEL } from './llmAi';
import { readAiDecisions, readGameRecords } from '../db/database';

/**
 * Server-side "AI coach": reads recorded match + decision data from local files,
 * sends a compact summary to the cloud LLM (HWCloud gateway) and returns a
 * structured analysis that the web UI displays and can be downloaded.
 *
 * Access is gated by a shared passphrase in `COACH_TOKEN`; when that env var is
 * unset the feature is disabled. All model access reuses the HWCloud env config.
 */

const COACH_DIR = path.join(process.cwd(), 'data', 'coach-reports');

function envProvider() {
  const baseUrl = (process.env.COACH_BASE_URL || process.env.HWCLOUD_BASE_URL || 'https://www.fueternal.com/api/v1')
    .replace(/\/+$/, '');
  const apiKey = process.env.COACH_API_KEY || process.env.HWCLOUD_API_KEY || '';
  const model = process.env.COACH_MODEL || process.env.HWCLOUD_MODEL || HW_AI_MODEL;
  return { baseUrl, apiKey, model };
}

/** Merge per-request overrides (URL / API key / model) over the server defaults.
 * A blank override keeps the server default (so the page can leave the API key
 * blank to reuse the server's HWCloud key without exposing it to the browser). */
export function resolveCoachProvider(overrides: { baseUrl?: unknown; apiKey?: unknown; model?: unknown }) {
  const env = envProvider();
  let baseUrl = env.baseUrl;
  let apiKey = env.apiKey;
  let model = env.model;
  if (typeof overrides.baseUrl === 'string' && overrides.baseUrl.trim()) {
    const candidate = overrides.baseUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(candidate) || candidate.length > 300) {
      throw new Error('模型 URL 无效（需以 http/https 开头，且不超过 300 字符）');
    }
    baseUrl = candidate;
  }
  if (typeof overrides.apiKey === 'string' && overrides.apiKey.trim()) apiKey = overrides.apiKey.trim();
  if (typeof overrides.model === 'string' && overrides.model.trim()) model = overrides.model.trim().slice(0, 120);
  return { baseUrl, apiKey, model };
}

export function coachEnabled(): boolean {
  return Boolean(process.env.COACH_TOKEN);
}

export function verifyCoachToken(token: unknown): { ok: boolean; error?: string } {
  const expected = process.env.COACH_TOKEN;
  if (!expected) return { ok: false, error: 'AI 教练未启用（服务器未配置 COACH_TOKEN）' };
  if (typeof token !== 'string' || !token) return { ok: false, error: '请输入访问口令' };
  if (token !== expected) return { ok: false, error: '访问口令错误' };
  return { ok: true };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Prefer decisions where the model was corrected or diverged from local, then
 * non-forced decisions; keep up to `limit`, preferring the most recent. */
export function selectKeyDecisions(decisions: any[], limit: number): any[] {
  // Early logs recorded adjusted picks with the internal lookup key
  // (`type:rank:cardIds`, e.g. single:13:37 or pair:9:74,100) instead of the
  // documented `type:rank:cards.length`. Those card ids look like scores to
  // the model (it reported them as "score anomalies"), so malformed legacy
  // records never reach the prompt.
  const pickShapeOk = (value: unknown): boolean => {
    if (value == null || value === 'PASS') return true;
    if (typeof value !== 'string') return false;
    if (value.includes(',')) return false;
    // Type names may end in digits (bomb4/bomb5/bomb6) — the first regex
    // draft rejected every bomb decision outright while the prompt asked
    // about bomb timing.
    const m = value.match(/^([a-z_]+[0-9]*):(\d+):(\d+)$/);
    if (!m) return false;
    const [, type, , count] = m;
    // Fixed-size shapes get strict counts; variable-size shapes (king_bomb)
    // only need a plausible card count. Legacy card-id records (a single id
    // in the third segment) fail these checks.
    const expected: Record<string, number> = {
      single: 1, pair: 2, triple: 3, bomb4: 4, bomb5: 5, bomb6: 6,
      straight: 5, triple_pair: 5, consecutive_pair: 6, flush_straight: 5,
    };
    if (expected[type] !== undefined) return Number(count) === expected[type];
    return Number(count) > 0 && Number(count) <= 27;
  };
  const wellFormed = (d: any) => d
    && pickShapeOk(d.initialPick) && pickShapeOk(d.afterGuards)
    && pickShapeOk(d.afterTwoTricks) && pickShapeOk(d.finalPick);
  const usable = decisions.filter(wellFormed);
  const isKey = (d: any) => (d.adjustedFromInitial === true
    || (Array.isArray(d.appliedRules) && d.appliedRules.length > 0)
    || (d.initialPick && d.finalPick && d.initialPick !== d.finalPick));
  const key = usable.filter(isKey);
  const rest = usable.filter(d => !isKey(d) && d.decisionPath !== 'forced');
  // Reserve ~30% of the budget for UNADJUSTED decisions. Filling every slot
  // with adjusted picks hid the opposite failure mode — plays where a guard
  // should have fired but did not, so the naive initial pick stood. The
  // remaining slots backfill from the adjusted pool when the unadjusted one
  // runs short. (slice(-0) returns the whole array — guard the zero quotas.)
  const restQuota = Math.floor(limit * 0.3);
  const keepRest = restQuota > 0 ? rest.slice(-restQuota) : [];
  const keyQuota = limit - keepRest.length;
  const keepKey = keyQuota > 0 ? key.slice(-keyQuota) : [];
  return [...keepRest, ...keepKey];
}

function summarizeRecord(r: any) {
  return {
    // room_id + round_number link the game summary to its decisions (the
    // decision records carry the same pair) so a coach can tie a move to
    // the outcome it belonged to.
    room_id: r.room_id ?? r.roomId ?? null,
    round_number: r.round_number ?? null,
    difficulty: r.ai_difficulty ?? null,
    composition: r.composition ?? null,
    winner_team: r.winner_team ?? null,
    final_level: r.final_level ?? null,
    seats: Array.isArray(r.seats)
      ? r.seats.map((s: any) => ({ seat: s.seatIndex, ai: Boolean(s.isAI) })) : null,
    created_at: r.created_at ?? null,
  };
}

function summarizeDecision(d: any) {
  return {
    // roomId/round/actionIndex line the decision up with its game record
    // (the records summary carries room_id + round_number).
    roomId: d.roomId ?? null,
    round: d.round ?? null,
    actionIndex: d.actionIndex ?? null,
    seat: d.seat ?? null,
    difficulty: d.difficulty ?? null,
    decisionPath: d.decisionPath ?? null,
    model: d.model ?? null,
    modelProposal: d.modelProposal ?? null,
    action: d.action ?? null,
    free: d.free ?? null,
    lastPattern: d.lastPattern ?? null,
    oppMin: d.oppMin ?? null,
    partnerCount: d.partnerCount ?? null,
    nextCount: d.nextCount ?? null,
    leadCount: d.leadCount ?? null,
    level: d.level ?? null,
    handRanks: d.handRanks ?? null,
    handWilds: d.handWilds ?? null,
    initialPick: d.initialPick ?? null,
    afterGuards: d.afterGuards ?? null,
    afterTwoTricks: d.afterTwoTricks ?? null,
    finalPick: d.finalPick ?? null,
    adjustedFromInitial: Boolean(d.adjustedFromInitial),
    appliedRules: d.appliedRules ?? [],
    handSize: d.handSize ?? null,
    elapsedMs: d.elapsedMs ?? null,
  };
}

/** Difficulty mix of the selected decisions, so the model knows which tiers
 * produced the evidence (e.g. two-trick refinement only exists on `high`). */
function difficultyDistribution(decisions: any[]): Record<string, number> {
  return decisions.reduce((counts: Record<string, number>, d: any) => {
    const key = d?.difficulty || 'unknown';
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
}

export function buildCoachPrompt(records: any[], decisions: any[]): { system: string; user: string } {
  const system = `## 角色与目标
你是四人两队掼蛋的 AI 策略分析教练。基于给出的"近期对局汇总"和"AI 决策明细"做**离线复盘**：每副结束后保存的结果与决策，报告不会自动改动出牌逻辑；可能是人机或人对局。目标：分析本地 AI 决策逻辑可优化之处。

## 座位与队伍
seat 0/2 属 0 队、seat 1/3 属 1 队；对局汇总的 winner_team 按此对应。对局汇总的room_id+round_number与决策明细的roomId/round/actionIndex可互相关联，把某手牌对应到它所属的那副结果。

## 决策管线（定位问题阶段）
initialPick=局部评分排序后的初选 → afterGuards=策略护栏校验后 → afterTwoTricks=两墩精修后（仅high难度启用：normal/low难度下afterTwoTricks恒等于afterGuards，这是设计而非故障）→ finalPick=最终出牌；adjustedFromInitial=是否被改动。定位问题时区分三个阶段：初选本身不合理（评分/排序问题）、护栏改坏或该拦未拦（比较afterGuards与initialPick的差异方向）、两墩精修副作用（afterTwoTricks改坏afterGuards）——suggestion应落到具体规则或阶段。

## 字段说明
decisionPath=forced(仅一种合法出法)/heuristic(轻量快选)/analysis(完整本地分析)/model(该手由云端模型提案，model=模型名，modelProposal=模型原始提案，可与finalPick对比判断是模型选错还是本地改选)；free=true为主动领出、false为跟牌（lastPattern=所跟的上一手牌）；handSize=决策时自己手牌数（2026-12-02前的旧记录此字段是出牌后剩余数，解释旧数据时注意）；oppMin=未出完对手的最少剩牌；leadCount=所跟牌的领出者剩牌（判断竞争/出炸是否值得看这个，不是oppMin）；partnerCount=队友剩牌（已出完为null）；nextCount=下家剩牌；level=当局级牌（级牌rank=level时大于A，如level=3时pair:3是级牌对、比pair:14强）；handRanks=决策时该AI自己手牌的rank:count摘要（逗号分隔，J/Q/K/A/SJ/BJ=11~16，如"3:2,5:3,K:1"），handWilds=其中红桃级牌（逢人配/百搭）张数——**已计入handRanks对应级牌的计数中，勿重复计算**。

## 牌型与点数
出牌字段格式统一为 牌型:点数:张数（如single:5:1=单张5、pair:9:2=对9、bomb4:6:4=四张6的炸弹、triple_pair:8:5=三带二），PASS=过牌；点数与handRanks一致（11~16=J/Q/K/A/SJ/BJ），点数=level的牌是级牌（大于A小于王）。实际出现的牌型：single/pair/triple(三张)/triple_pair(三带二,5张)/straight(顺子,固定5张)/consecutive_pair(连对,3对6张)/plane(钢板,连续两组三张共6张)/bomb4~bomb10(同点数四张及以上炸弹,逢人配可凑成更大炸弹)/flush_straight(同花顺,5张)/king_bomb(王炸)。大小关系：普通牌型同型比点数；炸弹按张数升级（bomb4<bomb5<bomb6<bomb7…），**同花顺介于五炸与六炸之间**，王炸最大；任何炸弹可压任何普通牌型；顺子/连对/钢板的点数取连续段的最高点。

## handRanks 的边界（防幻觉）
handRanks不含花色：不能据此断言存在或不存在同花顺，也不能确认散牌是否恰好成顺/连对；涉及成顺、同花、拆组的怀疑应写入risks或标低置信度。评估"是否该出更便宜的牌"时先查handRanks：若无更小同牌型，该具体指控不成立；但点数摘要无法验证逢人配替代与拆组代价，跟牌时PASS也是备选，不能仅凭handRanks断言某个替代出法一定更优。

## appliedRules 规则说明
urgent_interception=对手剩牌≤2的报牌紧急拦截；ordinary_contest=对手≤12张时的普通竞争跟牌；tempo_contest=对手连续控局后的反制；partner_head=队友头游后的防守；control_spend/economy=节省牌力；opening_resource=开局保留王/炸弹等控制资源；bomb_structure=避免拆炸弹；reported_defence=针对报牌的防守（下家报牌或报牌对手领出时，自动选同牌型最强响应封锁）；team_trick/team_lead/partner_cooperation=配合队友；paired_outcome=配对推演更优；two_tricks/two_trick_position=两墩精修（仅high难度，推演未来两墩收益后替换选择）；ready_exit=收官出牌（进入收尾路线按既定顺序走）；continuation=保留已验证的连续控牌路线；finish=收官优先；team_baseline=团队路线基线；last_defender/deny_double_win/proven_control=安全封锁（残局最后防守者/阻止对手双下/存在公开无敌的更省控牌）。

## 分析原则与证据标准
每条建议引用具体样本（用roomId/round/actionIndex定位）；区分已观察到的事实、待验证的策略假设和缺失的证据；只有替代动作的合法性可从记录确认时才提出具体替代出法；规则触发、动作改选和单局输赢本身不能证明策略优劣；样本混合了被改选与未改写的决策（未改写约占三成，不足时以被改选补满），不能用样本比例估计全局发生率。证据充分时给出：规则的触发条件、应保留的例外、如何用固定种子对局对比新旧策略；证据不足时写入risks，允许issues为空。

## 输出 JSON 格式
只输出 JSON：{"summary":string,"issues":[{"problem":string,"evidence":string,"suggestion":string,"expected_gain":string,"confidence":string}],"risks":string[]}。`;
  const user = `近期对局汇总(${records.length}条)：\n${JSON.stringify(records.map(summarizeRecord))}\n\nAI 决策明细(${decisions.length}条，难度分布${JSON.stringify(difficultyDistribution(decisions))}，free/lastPattern/oppMin/partnerCount/nextCount/handSize 为决策时公开上下文)：\n${JSON.stringify(decisions.map(summarizeDecision))}\n\n请输出上述 JSON。`;
  return { system, user };
}

/** Optional request params a model has been observed to reject, so later
 * requests for the same model are compatible on the first attempt.
 * `thinking` cascades: 'disabled' (fast, no reasoning) -> 'budget' (bounded
 * reasoning for always-thinking models) -> 'none' (omit the param). */
const modelCapabilities = new Map<string, { thinking?: 'disabled' | 'budget' | 'none'; jsonMode?: boolean }>();

/** Coach completion body. `thinking: disabled` and JSON mode are optional
 * optimizations: GLM-5.3-class backends always think and reject the disabled
 * flag, so the thinking param adapts per model (see modelCapabilities). */
export function buildCoachRequestBody(model: string, system: string, user: string): Record<string, unknown> {
  const caps = modelCapabilities.get(model) || {};
  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    // Thinking models spend completion tokens on reasoning before the JSON;
    // a real coach analysis needs ~6.5K reasoning + ~2K content, so 8K caps
    // produced empty content. Leave generous headroom (backend allows 131072).
    max_tokens: Number(process.env.COACH_MAX_OUTPUT_TOKENS) || 32768,
  };
  const thinking = caps.thinking ?? 'disabled';
  if (thinking === 'disabled') body.thinking = { type: 'disabled' };
  else if (thinking === 'budget') {
    // Bound the reasoning of always-thinking models so a full analysis
    // finishes well inside the request timeout. 0 disables the cap.
    const budget = Number(process.env.COACH_THINKING_BUDGET) || 8192;
    if (budget > 0) body.thinking = { type: 'enabled', budget_tokens: budget };
  }
  if (caps.jsonMode !== false) body.response_format = { type: 'json_object' };
  return body;
}

/** POST the coach completion, adapting once per rejected optional param and
 * reporting the upstream error body (truncated) instead of a bare status. */
export async function sendCoachRequest(
  cfg: { baseUrl: string; apiKey: string; model: string },
  system: string, user: string,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: boolean; data?: any; error?: string }> {
  const impl = options.fetchImpl || fetch;
  const post = () => impl(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(buildCoachRequestBody(cfg.model, system, user)),
    signal: options.signal,
  });
  let response = await post();
  // Learn which optional param the backend rejects and retry without it.
  for (let attempt = 0; response.status === 400 && attempt < 3; attempt++) {
    const text = await response.text();
    const caps = modelCapabilities.get(cfg.model) || {};
    if (/thinking/i.test(text)) {
      // Cascade: disabled -> budget -> none. A model rejecting every thinking
      // syntax ends up with the param omitted entirely.
      const current = caps.thinking ?? 'disabled';
      if (current === 'disabled') modelCapabilities.set(cfg.model, { ...caps, thinking: 'budget' });
      else if (current === 'budget') modelCapabilities.set(cfg.model, { ...caps, thinking: 'none' });
      else return { ok: false, error: `云端模型返回 HTTP 400: ${text.slice(0, 200)}` };
    } else if (/response_format|json_object/i.test(text) && caps.jsonMode !== false) {
      modelCapabilities.set(cfg.model, { ...caps, jsonMode: false });
    } else {
      return { ok: false, error: `云端模型返回 HTTP 400: ${text.slice(0, 200)}` };
    }
    response = await post();
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    return { ok: false, error: `云端模型返回 HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}` };
  }
  return { ok: true, data: await response.json() };
}

export interface CoachResult {
  ok: boolean;
  error?: string;
  report?: any;
  raw?: string;
  meta?: any;
}

export async function runCoachAnalysis(input: {
  token?: unknown; games?: unknown; decisions?: unknown;
  baseUrl?: unknown; apiKey?: unknown; model?: unknown;
}): Promise<CoachResult> {
  const check = verifyCoachToken(input.token);
  if (!check.ok) return { ok: false, error: check.error };

  let cfg: { baseUrl: string; apiKey: string; model: string };
  try {
    cfg = resolveCoachProvider(input);
  } catch (error: any) {
    return { ok: false, error: error?.message || '模型配置无效' };
  }
  if (!cfg.apiKey) return { ok: false, error: '未配置云端模型 API Key（请在页面填写，或在服务器设置 HWCLOUD_API_KEY）' };

  const maxGamesCap = clampInt(process.env.COACH_MAX_GAMES, 1, 100, 30);
  const maxDecisionsCap = clampInt(process.env.COACH_MAX_DECISIONS, 1, 500, 120);
  const games = clampInt(input.games, 1, maxGamesCap, 10);
  const decisionBudget = clampInt(input.decisions, 1, maxDecisionsCap, 60);

  const records = readGameRecords(games);
  // Sample decisions from the SAME batch of games as the records summary:
  // decisions from games the coach cannot see would be unlinkable — the
  // model could not tie a move to the outcome it belonged to.
  const roomIds = new Set(records.map((r: any) => r.room_id ?? r.roomId).filter(Boolean));
  const pool = roomIds.size ? readAiDecisions(0).filter((d: any) => roomIds.has(d.roomId)) : readAiDecisions(decisionBudget * 4);
  const decisions = selectKeyDecisions(pool, decisionBudget);
  if (!records.length && !decisions.length) {
    return { ok: false, error: '暂无可分析的对局数据（先打几局产生记录）' };
  }

  const { system, user } = buildCoachPrompt(records, decisions);
  const started = performance.now();
  const controller = new AbortController();
  // Thinking models reason before the JSON at ~90 tok/s on the HW route;
  // a real analysis takes 1.5-2 minutes, so allow up to five minutes.
  const timeout = Number(process.env.COACH_TIMEOUT_MS) || 300000;
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const result = await sendCoachRequest(cfg, system, user, { signal: controller.signal });
    if (!result.ok) return { ok: false, error: result.error };
    const data: any = result.data;
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      const finish = data?.choices?.[0]?.finish_reason;
      return { ok: false, error: finish === 'length'
        ? '模型输出被 max_tokens 截断（思考型模型的 reasoning 耗尽了预算），请调大 COACH_MAX_OUTPUT_TOKENS'
        : '云端模型返回空内容' };
    }

    let report: any;
    try { report = JSON.parse(content); } catch { report = { summary: content }; }
    const meta = {
      model: cfg.model,
      games: records.length,
      decisions: decisions.length,
      elapsedMs: Math.round(performance.now() - started),
      promptChars: system.length + user.length,
    };
    saveCoachReport({ meta, report });
    return { ok: true, report, raw: content, meta };
  } catch (error: any) {
    const message = error?.name === 'AbortError' ? `云端模型超时（>${timeout}ms）` : `分析失败：${error?.message || error}`;
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

function saveCoachReport(payload: { meta: any; report: any }) {
  try {
    fs.mkdirSync(COACH_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(COACH_DIR, `coach-${stamp}.json`), JSON.stringify(payload, null, 2), 'utf-8');
  } catch {
    // Saving is best-effort; the client still receives the report over the socket.
  }
}
