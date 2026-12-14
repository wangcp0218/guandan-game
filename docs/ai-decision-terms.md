# AI 决策术语表（纯本地）

运行时 AI 为**纯本地规则引擎**（不调用云端大模型）。每条 AI 决策记录在 `data/ai-decisions.jsonl`，字段含义如下（精确版）：

## 决策流水（按发生顺序）

| 术语 | 记录字段 | 含义 |
|---|---|---|
| 合法出法全集 | — | 当前手牌所有合法牌型 |
| 纯规则首选 | （内部 `ruleResult`） | `findBestPlay` 单遍启发式的首选，未经深度分析 |
| **初始本地选择** | `initialPick` | 用本地分析把候选**重排后**的最高分手；**尚未经过策略校验/两墩精修** |
| **策略校验后** | `afterGuards` | 经策略护栏（`finalizeAiDecision`）校验后的选择，可能被改 |
| **两墩精修后** | `afterTwoTricks` | 两墩预测发现更优时再调整（**仅 high 难度启用**；不覆盖 `reported_defence`/`deny_double_win`/`last_defender` 的安全封锁） |
| **最终出牌** | `finalPick` | 实际执行的牌 |

## 关键字段

| 字段 | 含义 |
|---|---|
| `decisionPath` | 决策路径：`forced`（仅一种合法出法）/`heuristic`（轻量快选，如低难度的快速启发式）/`analysis`（完整本地分析）/`model`（仅 LLM 模式） |
| `adjustedFromInitial` | 最终是否不同于**初始本地选择**（即策略校验/两墩精修是否改动了初选） |
| `appliedRules` | 触发的策略校验规则列表（见下） |
| `action` | 最终执行：`牌型:声明点数:张数`，或 `PASS` |
| `legalOptions` | 最多 6 个可供复盘的合法动作声明，包含实际动作，跟牌时包含 `PASS`。旧记录无此字段，导出为 `null`。动作未列出时，无法判断其合法性或是否参与评分 |
| `difficulty` | AI 难度：`low`/`normal`/`high`（2026-12-03 起所有房间统一为 `high`；旧记录含三档） |
| `handSize` | **决策时**自己手牌张数（2026-12-02 修复：此前记录的是出牌后剩余数，且 PASS 行与出牌行含义不一致；旧数据按此口径解释） |
| `free` | `true`=主动领出（自由出牌），`false`=跟牌/应对上一手 |
| `lastPattern` | 跟牌时所应对的上一手牌（`type:rank:count`），主动领出时为 `null` |

> **历史格式注意（2026-12-10 修复）**：早期日志中被护栏调整过的决策（`adjustedFromInitial=true`），其 `initialPick`/`afterGuards`/`afterTwoTricks`/`finalPick` 的第三段误用了**牌 ID**（如 `single:13:37` 的 37、`pair:9:74,100` 的牌列表）而非张数。这些 ID 数值大，不是分值。修复后（PR 后的新记录）统一为张数格式；教练输入会自动过滤掉旧格式记录。
| `oppMin` | 未出完的**对手**中最少剩牌数（全部出完为 `null`）——判断局面紧迫程度 |
| `leadCount` | 所跟牌的**领出者**剩牌数（主动领出为 `null`）——判断竞争/出炸是否值得，比 oppMin 更精确 |
| `partnerCount` | 队友剩牌数（已出完为 `null`）——判断是否该喂牌/配合 |
| `nextCount` | 下家剩牌数（已出完为 0）——报牌防守（`reported_defence`）针对的就是这个位置 |
| `level` | 当局级牌等级——`rank=level` 的牌是级牌（大于 A 小于王），如 level=3 时 `pair:3` 是级牌对 |
| `handRanks` | 决策时该 AI **自己手牌**的 rank:count 摘要（如 `3:2,5:3,K:1`；J/Q/K/A/SJ/BJ=11~16）——验证"是否有更便宜的响应"的依据 |
| `handWilds` | 手牌中红桃级牌（逢人配/百搭）张数 |
| `actionIndex` | 决策时本副的公开动作序号（与 `roomId`/`round` 一起把决策关联到对局记录 `room_id`+`round_number`） |
| `modelProposal` | `decisionPath=model` 时云端模型的原始提案（纯本地路径为 null）——区分"模型选错"与"本地改选" |
| `elapsedMs` | 该手决策耗时（ms） |

> 以上上下文字段均为公开信息（牌数可从出牌历史推得），不含任何隐藏手牌。

## appliedRules 常见规则

| 规则 | 含义 |
|---|---|
| `urgent_interception` | 对手剩牌 ≤2（报牌）时的紧急拦截跟牌 |
| `ordinary_contest` | 对手领出者剩牌 ≤12 时的普通竞争跟牌（非紧急） |
| `tempo_contest` | 对手连续控墩后的反制 |
| `partner_head` | 队友头游后、对手将二游时的防守 |
| `deny_double_win` | 阻止对手双下的必堵拦截 |
| `control_spend` / `economy` | 节省控制资源/牌力 |
| `opening_resource` | 开局不用王/炸弹等控制资源 |
| `bomb_structure` | 避免拆散自然炸弹 |
| `proven_control` | 想出炸，但有公开无敌的更省控牌（单张/对子/认证过的三带二/顺子等大牌组均可作为控牌） |
| `reported_defence` | 针对报牌的防守升级：下家报牌（剩 1-2 张）时选同牌型最强响应；**报牌对手领出时**（剩 ≤2 张）同牌型响应也升级到最大，防止其用最后一张反压出完（已公开无敌则不升级；升级会拆自然炸时改为出整炸封锁） |
| `team_trick` / `team_lead` / `partner_cooperation` | 配合队友的调整 |
| `paired_outcome` | 配对推演证据显示另一行动更优 |
| `two_tricks` / `two_trick_position` | 两墩精修调整（**仅 high 难度启用**；normal/low 下 `afterTwoTricks` 恒等于 `afterGuards`，属设计而非故障） |

## 「策略校验」规则（护栏）与「初始本地选择」的旧称对照

| 旧称 | 现精确称 | 说明 |
|---|---|---|
| 本地初选（`initialLocal`/`baseline`） | **初始本地选择**（`initialPick`）/ **策略校验后**（`afterGuards`） | 注意旧 `baseline` 实为"校验后"，不是初选 |
| 本地护栏 | **策略校验 / 决策校正规则**（`appliedRules`） | `finalizeAiDecision`/`compareTwoTricks` 等 |
| `corrected` | `adjustedFromInitial` | 纯本地语义=初选被改动；LLM 语义=模型被推翻（纯本地不用） |
| `divergence` | 调整轨迹（`initialPick → afterGuards → afterTwoTricks → finalPick`） | 旧 `proposal` 仅 LLM 模式存在 |

> 纯本地下 `initialPick === finalPick` 表示"分析没有改变朴素初选"；`adjustedFromInitial=true` 往往是最值得 AI 教练分析的位置。
