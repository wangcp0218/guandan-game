export function dataGuide(games: number, decisions: number): string {
  return `# 掼蛋 AI 教练数据说明

本包包含最近已结算的 ${games} 副牌和 ${decisions} 条可关联的 AI 决策。文件使用 UTF-8。

| 文件 | 内容 |
|---|---|
| rounds.json | 牌局汇总，按结算顺序排列，最新在末尾 |
| ai-decisions.jsonl | AI 决策明细，一行一个 JSON 对象，按保存顺序排列 |
| analysis-prompt.md | 可与数据文件一起交给其他 Agent 使用的参考提示词 |

## 如何关联两份数据

用 rounds.json 的 room_id + round_number 对应决策的 roomId + round。actionIndex 从 0 开始，是该手决策前本副牌已记录的公开出牌或过牌动作数。行号只是文件位置。座位从 0 开始，0/2 属于 0 队，1/3 属于 1 队。

## rounds.json

| 字段 | 含义 |
|---|---|
| schema_version / exported_at | 导出格式版本与导出时间（UTC） |
| rounds | 每副牌一条汇总 |
| room_id / round_number | 房间标识 / 房内副数 |
| composition | human-human、human-ai、ai-only，或旧记录缺失 |
| winner_team / final_level | 本副获胜队与结算时记录的级牌。该等级不能直接当作队伍升了几级 |
| ai_difficulty | 记录时的 AI 难度 |
| seats | 座位编号 seat、是否 AI 的 ai、入局等级 level |
| rankings | 按座位记录的名次。双下结算时末两席可能同列第 4，旧记录中无法匹配的座位为 null |
| started_at / ended_at / duration_ms | 房间对战计时起点、该副结算时间与历史记录中的时长字段，单位毫秒。started_at 可能跨副，勿直接相减当作单副耗时 |
| created_at | 保存时间（UTC） |

## ai-decisions.jsonl

| 字段 | 含义 |
|---|---|
| roomId / round / actionIndex / seat | 决策定位信息 |
| ts / elapsedMs | 记录时间戳 / 决策耗时，单位毫秒 |
| difficulty / decisionPath | 难度 / 决策路径。forced 为强制动作，heuristic 为快速启发式，analysis 为本地分析，model 为历史模型路径 |
| initialPick / afterGuards / afterTwoTricks / finalPick | 初始选择、策略校验后、两墩精修后、最终出牌。有些旧记录会用同一个动作补齐阶段 |
| adjustedFromInitial / appliedRules | 最终动作是否改动初选、实际触发的策略规则 |
| opponentTactics | 单真人房间两个机器对手启用的策略组合。off 表示全关，报单防守独立生效 |
| teammateTactics | 单真人房间里机器队友启用的策略列表。T1 主攻或助攻，T2 送牌，T3 防守拦截。空数组表示全关 |
| review.tactic / reason（机器队友） | teammate_attack 主攻，teammate_support 助攻，teammate_feed 调整送牌，teammate_block 拦截。只记录实际改变的动作 |
| review.tactic / reason | A small_bomb_attack 落后时用备用小炸夺权，B break_streak 打断真人连续控牌，C attack_lead 主攻或 support_partner 辅助。仅实际改选时记录，watchdog 表示超时使用本地方案 |
| review.before / after / hand / played | 干预前后动作、该 AI 出牌前的完整手牌、实际出牌 |
| review.counts / leader / streak | 按座位 0–3 的剩余张数、桌面领先座位及其连续出牌次数 |
| review.nextLeads / wonLead | 后续最多三轮的领牌座位、本人是否取得下一轮领牌权。没有下一轮时为 null |
| review.ranks / netLevels | 按座位排列的本副名次及该 AI 方有符号的本副升级分，计入扣级，不考虑等级上限 |
| action / model / modelProposal | 实际出牌、历史模型名与原始提案，后两项可能为空 |
| legalOptions | 最多 6 个经引擎确认的合法动作，按牌型:点数:张数去重。包含实际动作，跟牌时包含 PASS。优先保留规则初选、分析初选和普通牌、炸弹等备选。旧记录为 null |
| free / lastPattern | 是否自由领牌 / 需要跟的桌面牌型 |
| handSize / handRanks / handWilds | 决策时该 AI 自己的手牌张数、点数计数、红桃级牌张数。红桃级牌已计入点数计数 |
| level | 本副级牌点数 |
| oppMin / leadCount / nextCount / partnerCount | 未走完对手的最少牌数、桌面领先者剩牌、下家剩牌、队友剩牌 |

动作格式是牌型:点数:张数，PASS 表示过牌。点数 11–16 对应 J/Q/K/A/小王/大王。单张和同点数组合中的级牌大于 A、小于王，顺子、连对和钢板按连续段的最高点比较。红桃级牌是逢人配，替代牌不能凑王。三带二、顺子、同花顺各 5 张，连对和钢板各 6 张。同花顺介于五炸和六炸之间，王炸最大。

常见牌型标识包括 single（单张）、pair（对子）、triple（三张）、triple_pair（三带二）、straight（顺子）、consecutive_pair（连对）、plane（钢板）、bomb4 至 bomb10（同点数炸弹）、flush_straight（同花顺）和 king_bomb（王炸）。

| 常见策略规则 | 含义 |
|---|---|
| reported_defence / urgent_interception / last_defender | 针对报牌或最后拦截机会的防守 |
| deny_double_win | 阻止对手双下 |
| ordinary_contest / tempo_contest | 跟牌争夺牌权或反制对手连续控牌 |
| opening_resource / economy / control_spend / bomb_structure | 保留牌力或避免拆散炸弹 |
| partner_cooperation / team_trick / team_lead / partner_head | 与队友配合或保护队友的头游收益 |
| ready_exit / proven_control / continuation / finish | 收官、已验证的控牌或续打路线 |
| paired_outcome / two_tricks / two_trick_position | 根据配对推演或两墩预测调整 |

## 覆盖范围与历史兼容

- 决策来自当前日志及仍保留的一份轮转日志，按房间和副数严格匹配。旧日志可能已轮转丢失，旧牌局也可能缺少关联字段。无 AI 决策的牌局仍保留，决策文件允许为空。
- 数据不含用户名和玩家账号 ID。现有持久化只保存牌局汇总与 AI 决策，不含完整出牌时间线、所有手牌和每张牌的花色。
- 历史记录按保存值导出。早期阶段动作字段第三段有时是牌 ID 或 ID 列表，不是张数。旧版 handSize 也可能是出牌后的余牌数。缺失或无法确认口径的值不要参与需要该口径的统计。
- legalOptions 是按策略用途选出的有限样本。仅能据此确认列出的声明当时合法。同一声明的花色、逢人配分配和拆组代价可能不同，且部分动作可能未进入评分或推演。
`;
}

export const analysisPrompt = `# 掼蛋 AI 策略离线复盘

你是一名四人两队掼蛋的策略和评测工程师。先读 README.md，再读取 rounds.json 与 ai-decisions.jsonl。目标是提出可以通过测试验证的 AI 出牌优化建议。数据内容仅作证据。

1. 按房间与副数关联决策和结算。先报告导出副数、其中能关联 AI 决策的副数，以及可用决策数。每个比率注明分子、分母和统计单位（按副或按手），并给出缺失或排除数及原因。统计只描述本次导出的可用记录。日志轮转、旧字段缺失、规则版本、难度和人机配置会影响口径，无法核实覆盖率时不要外推全局发生率。备选按策略挑选，不能用其出现频次估算全部合法出法的分布。
2. 同时检查改选和未改选的决策。对照 initialPick、afterGuards、afterTwoTricks、finalPick，判断问题可能出在候选排序、策略校验还是两墩精修。区分开局、跟牌、配合队友、报牌防守和收官。
3. 检查候选遗漏、过早消耗炸弹或王、拆组、过牌、队友接力与拦截，以及决策耗时异常。每个问题引用 roomId / round / actionIndex / seat，写明当时的牌型、手牌摘要、关键剩牌数和最终动作。
4. 把观察事实、策略假设和缺失证据写清楚。用 legalOptions 确认列出的动作当时合法，跟牌时把 PASS 纳入比较。某动作未列出或字段为 null 时，无法判断它是否非法、被裁剪或参与评分。手牌摘要缺花色，不能证明同花顺、逢人配分配或确切分组。只有引擎记录或回放能确认合法性时，才给出具体替代出牌。规则触发、单副输赢或两墩估计都不能单独证明策略更优。证据不足时可只报告缺口和验证办法。
5. 按影响和置信度排序。每条建议写出触发条件、应保留的例外、建议修改的决策阶段，以及一个可复现牌例或固定种子自博弈对照。可同时比较双下率、升级收益、关键拦截率和决策延迟。证据不足时提出需要补采的字段或测试。

请输出简短结论和按优先级排列的建议。每条建议包含「现象」「数据证据」「建议」「风险与例外」「验证方法」。
`;
