# AI 决策术语表（纯本地）

运行时 AI 为**纯本地规则引擎**（不调用云端大模型）。每条 AI 决策记录在 `data/ai-decisions.jsonl`，字段含义如下（精确版）：

## 决策流水（按发生顺序）

| 术语 | 记录字段 | 含义 |
|---|---|---|
| 合法出法全集 | — | 当前手牌所有合法牌型 |
| 纯规则首选 | （内部 `ruleResult`） | `findBestPlay` 单遍启发式的首选，未经深度分析 |
| **初始本地选择** | `initialPick` | 用本地分析把候选**重排后**的最高分手；**尚未经过策略校验/两墩精修** |
| **策略校验后** | `afterGuards` | 经策略护栏（`finalizeAiDecision`）校验后的选择，可能被改 |
| **两墩精修后** | `afterTwoTricks` | 两墩预测发现更优时再调整 |
| **最终出牌** | `finalPick` | 实际执行的牌 |

## 关键字段

| 字段 | 含义 |
|---|---|
| `decisionPath` | 决策路径：`forced`（仅一种合法出法）/`heuristic`（轻量快选，如低难度的快速启发式）/`analysis`（完整本地分析）/`model`（仅 LLM 模式） |
| `adjustedFromInitial` | 最终是否不同于**初始本地选择**（即策略校验/两墩精修是否改动了初选） |
| `appliedRules` | 触发的策略校验规则列表（如 `urgent_interception`、`control_spend`、`partner_cooperation`、`team_trick`、`deny_double_win`、`two_tricks`、`last_defender`、`economy` 等） |
| `action` | 最终执行：`牌型:声明点数:张数`，或 `PASS` |
| `difficulty` | AI 难度：`low`/`normal`/`high` |
| `handSize` | 决策时自己剩余手牌数 |
| `elapsedMs` | 该手决策耗时（ms） |

## 「策略校验」规则（护栏）与「初始本地选择」的旧称对照

| 旧称 | 现精确称 | 说明 |
|---|---|---|
| 本地初选（`initialLocal`/`baseline`） | **初始本地选择**（`initialPick`）/ **策略校验后**（`afterGuards`） | 注意旧 `baseline` 实为"校验后"，不是初选 |
| 本地护栏 | **策略校验 / 决策校正规则**（`appliedRules`） | `finalizeAiDecision`/`compareTwoTricks` 等 |
| `corrected` | `adjustedFromInitial` | 纯本地语义=初选被改动；LLM 语义=模型被推翻（纯本地不用） |
| `divergence` | 调整轨迹（`initialPick → afterGuards → afterTwoTricks → finalPick`） | 旧 `proposal` 仅 LLM 模式存在 |

> 纯本地下 `initialPick === finalPick` 表示"分析没有改变朴素初选"；`adjustedFromInitial=true` 往往是最值得 AI 教练分析的位置。
