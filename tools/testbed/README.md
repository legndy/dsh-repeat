# testbed — 本地真 DSH 隔离测试台

用真实 DSH（版本钉死，不符即失败）headless 跑固定工具回合：模型与网关替换为本地确定性假模型/假网关（固定 seed、零抖动、只连回环地址），插件从 `npm pack` 产物经 `dsh plugin add` 安装（真实安装路径，不挂源码目录）。每次运行使用独立 DSH home、profile、用户目录与工作目录。故障只发生在网关/模型替身，假模型保持干净协议；健康场景直连假模型做 A/B。

入口与运行命令见 `../../REPRODUCE.md`，其余参数（A/B 臂、插件 tgz、DSH 目录、超时）见 `run.mjs` 头部注释。退出码三处口径一致（`run.mjs` 头部注释 ↔ 本页 ↔ 实现）：0 = 通过；1 = 断言或基线不符（含测试台自身失败，原因见 stderr FAIL 行）；2 = 参数或基础设施错误（未知场景/臂、空臂列表或 --arms 缺值、--plugin-tgz 不存在、DSH 目录缺失、版本门禁不过、任一臂插件安装未完成）。`--json` 把 summary 打到 stdout，人类日志走 stderr；默认产物落仓库 `.tmp/testbed/<时间戳>-<场景>/`，正式验证请用 `--out` 指到仓外目录。

## 场景

| 场景 | 注入 | 覆盖 |
|---|---|---|
| `healthy` | 无（A/B + 真实恢复 leg） | 健康回合静默、会话三路径校验、恢复 |
| `swallow-tool-call` | 首个含调用帧响应丢全部 tool_calls（finish 仍称 tool_calls） | 残缺续走来源 B 全链路 |
| `swallow-content` | 首个带正文 stop 响应丢全部正文 | 适配器内部重试吸收，插件零注入 |
| `truncate-content` | 正文只转发前 16 字符 | 截断步续走，原始输出保留 |
| `max-tokens-truncate` | 收尾响应改写为 max_tokens 收口：正文只保留前 16 字符、丢完成标记帧、finish 帧改写 `length`（零工具调用增量） | 第三类残缺（max-tokens 截断且无工具调用增量）续走全链路：插件合成 turn_continue 并补 stop 收口 → DSH 执行 → 结果进下一请求 → 带标记收尾 |
| `swallow-turn-end` | 丢含 `<<<TURN_END>>>` 的帧 | 残缺续走来源 A 全链路 |
| `filter-history-tool-calls` | 转发前删除带 tool_calls 的历史 assistant 消息 | 请求路径缺口，DSH 不可见 |
| `empty-tool-result-body` | 转发前清空 tool 消息正文 | 同上 |
| `transport-empty-stream` | 首个 agent 请求交付空流 | 适配器内部重试吸收 |
| `transport-connection-drop` | 交付 2 帧后断 socket | 适配器内部重试吸收 |
| `transport-retry-exhausted` | 每个 agent 请求 503 | 重试耗尽错误终止 |
| `duplicate-tool-call` | 同一调用复制多份追加交付 | 重复业务调用各执行一次、零恢复调用 |
| `failure-sequence` | 按请求序数编排多种故障 | 逐序数留痕与确定性重放 |
| `continue-budget-exhausted` | 每个含标记的收尾响应都丢标记帧 | 3 次 fallback 后错误终止、无第 4 次注入 |
| `duplicate-calls-not-counted` | 复制业务调用 + 丢标记 | 业务调用不计入 fallback 预算 |

详细剧本与断言以 `lib/scenarios.mjs` 为准。

`max-tokens-truncate` 的边界口径：网关动作只改写「有正文且 finish=stop」的响应（与 `drop-content`/`truncate-content` 同一触发族），不设 hasToolCalls 闸门——带调用增量的正常收尾因 finish 非 stop 天然不命中触发，「带调用增量的截断步不注入」这一文档化边界保持原样（见 `docs/CLEAN-VIEW-WATCHDOG.md`），本场景不为它新增断言；若出现「正文+stop 同时带调用增量」的畸形形态（本测试台假模型不会产出，也没有针对它的专项场景），动作仍会改写（调用帧原样保留、finish 改写 `length`、`zeroToolCallDeltas` 如实记 false）；此时能拦住它的只有 `gw-two-end-max-tokens` 断言中的零调用增量检查（原始与交付两侧 `hasToolCalls` 须为 false），网关两端留痕供事后核对——这是条件性兜底，不夸大为当场保证。

## 基线读数（实测校准 2026-12-19；断言期望按「当前插件基线」校准，详见 `lib/scenarios.mjs`）

| 场景 | 网关 agent 请求 | 模型侧记录 | turn_continue 注入 | 终态 |
|---|---|---|---|---|
| `healthy` | 无网关（直连假模型） | 每臂 3 个请求文件（工具轮/标题轮/收尾轮）+ 恢复 leg 再 1 个（enabled），read 结果全程模型可见 | 0 | 两臂 exit 0 completed |
| `swallow-tool-call` | 3（序数 1 应用故障） | 交付流零调用帧、finish=tool_calls 保留 | 1 | exit 0 completed |
| `truncate-content` | 3 | 交付正文 16 字符前缀 | 1 | exit 0 completed |
| `max-tokens-truncate` | 4（序数 2 应用故障） | 交付正文 16 字符前缀、finish=`length`、无标记、零调用增量 | 1（guard 理由含 "truncated at max tokens"） | exit 0 completed |
| `transport-retry-exhausted` | 6（全部 503、不上游） | 1 个标题请求（旁路），agent 请求 0 | 0 | exit 1 error；stderr 带 retry-exhausted 错误文本 |

断言口径（全部为进入通过条件的实测基线，期望值见 `lib/scenarios.mjs`）：`healthy` 的三类证据含模型可见面——模型实际收到 read 结果（按假模型请求记录核对），零恢复调用要求不变；`transport-retry-exhausted` 断言模型侧零 agent 请求（标题等旁路请求不计）且 stderr 带 retry-exhausted 错误文本；`swallow-tool-call`/`truncate-content`/`max-tokens-truncate` 断言残缺步 assistant 消息形状——原输出保留（会话 text part 与网关交付正文逐字符一致）+ 合成调用接在其后（part 顺序与下一请求 content/tool_calls 双面核对）。

## 输出与边界

`--out` 下每臂 `arm-<臂名>/`：`gateway/`（DSH 原始请求、实际转发请求、结构化 diff、模型原始/交付 SSE、`gw-requests.jsonl`）、`model/`、`session-*.jsonl`、`headless-events.jsonl`、`headless-stderr.log`、`tool-ledger-guard.log`（操作者审计）、`resume-*`（恢复 leg）、`summary.json`（断言逐条给出 pass/observed）。

- 请求路径故障只改写转发给模型的副本，DSH 无回程信号、不可判定。
- 适配器内部重试（空流、断流、吞正文）发生在插件 seam 下游，插件不可见。
- 隔离核查：对真实用户 home 的高危落点运行前后快照比对，任何变化即报 `isolation breach`。
