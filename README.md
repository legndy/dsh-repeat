# dsh-repeat

欢迎来到 **dsh-repeat** 👋

这是 **DSH（DeepSeek Harness）** 稳定性插件 [`@local/dsh-gateway-stabilizer`](plugin/README.md) 及其回归测试与本地隔离测试台的维护仓库。

一句话目标：**当上游网关不太靠谱时，帮模型保住一个干净、可预测的运行环境——把磕碰吸收在底座，让模型以为自己就在健康环境里干活。**

---

## 这个项目在解决什么问题？

现实中的内网/中转网关有时会出现各种让人头疼的抖动：

- 去程吞掉模型回复里的工具调用（结束原因却仍声称发出了调用），或吞掉收尾标记；
- 同一份输出或调用被重投，导致模型重复读取、重复写入；
- 回程改写或丢弃请求历史里的工具调用、结果正文。

> 注：模型自身的 `max_tokens` 截断属于 DSH 原生安全熔断，插件刻意不介入、交还 DSH 诚实上报。

所以这个仓库做的不是去“修好网关”，而是一层**极简的透明减震器**：

- **吸收磕碰，不污染视角**：缺口与告警只进操作者日志，不把重试计数、故障名词、回执复读或核对指令塞进模型上下文。
- **只用真实记录，不伪造结果**：重复调用重放的是真实缓存结果；确实没有结果时如实告警，绝不编造工具输出。
- **不改 DSH 本体**：核心插件以零依赖、零构建的 profile bundle 运行，无需手工修改 DSH 安装目录。

## 核心机制一览（单一模式）

- **静默滤嘴（同签名重放族）**：涵盖链式重放、读类窗口回放与副作用折叠（共享排除名单）及并发 in-flight 去重；另配写文件指纹、卡片幂等与答案重放、破坏性近重复拦截与失败写入提示。
- **缺口看门狗（干净视角）**：以模型本轮实际收到的最终 `llm/stream` 请求（`options.messages`）为对照面判定已结算结果是否缺失，零上下文写入，只做操作者侧遥测与老化告警。
- **`<<<TURN_END>>>` 协议与 `turn_continue` 兜底**：单一常驻模式，无档位切换。系统提示词教模型收尾打印 `<<<TURN_END>>>`，输出流里跨 chunk 剥除标记；遇到明确残缺步时，合成一次 `turn_continue` 工具调用把模型拉起来，按回合限次且耗尽即交还操作者。
- **设置页与热更新**：免构建的 DSH 设置页分区（首屏 2 张核心开关卡片 + 默认折叠的「高级」），支持双向即时生效；免装机预览见 [design/settings-preview.html](design/settings-preview.html)；保留 `DGS_DISABLE=1` 作为启动级 A/B 总开关。
- **本地隔离测试台**：内建真 DSH headless + 确定性假模型/假网关，覆盖健康回合与各类故障注入场景。

> 完整设计边界、不变量与取舍请以 [docs/CLEAN-VIEW-WATCHDOG.md](docs/CLEAN-VIEW-WATCHDOG.md) 为准。

## 从哪看起

- **[docs/CLEAN-VIEW-WATCHDOG.md](docs/CLEAN-VIEW-WATCHDOG.md)** — 当前设计正本：目标、判定标准、现行机制与已知边界
- **[plugin/README.md](plugin/README.md)** — 插件产品入口：能力清单、操作者侧信号、开关与设置页说明
- **[docs/DEPLOY.md](docs/DEPLOY.md)** — 安装、升级、运行态核验与 DSH 升级适配手册
- **[REPRODUCE.md](REPRODUCE.md)** — **唯一测试入口**：环境要求、离线套件、测试台常用入口与可复现边界
- **[tools/testbed/README.md](tools/testbed/README.md)** — 本地真 DSH 隔离测试台的场景表、基线读数与产物说明

## 目录结构

| 路径 | 说明 |
|---|---|
| `plugin/` | 插件本体 `@local/dsh-gateway-stabilizer`（零依赖、零构建 bundle） |
| `tests/` | 离线回归、会话合法性、残缺续走与设置页测试 |
| `tools/` | 仓库工具，含本地真 DSH 隔离测试台 `tools/testbed/` |
| `docs/` | 设计正本、部署升级手册与文档规范 |

仓库各层目录均配有一份简短的 [AGENTS.md](AGENTS.md) 路牌，方便快速定位子项职责。

## 安装、运行与测试

- **安装 / 升级 / 排障**：请看 [docs/DEPLOY.md](docs/DEPLOY.md)（装完务必一并核对 `repeat-tool-reminder` 的 `exclude: [..., turn_continue]` 配置，避免默认 3 次续走触发误报）。
- **跑测试 / 跑本地测试台**：具体命令与预期结果**统一维护在 [REPRODUCE.md](REPRODUCE.md)**。离线测试依赖已随库 vendor 进 `node_modules/`，无需联网安装。

## 诚实的边界

- 本仓库无法修复上游网关本身；回程丢块在 DSH 一侧仍不可判定，只有网关两端字节能最终定性。
- 残缺续走依赖当前的兼容通道，属于稳妥的工程折中；未来若 DSH 提供官方宿主级续走或 step 重试接口，可平滑替换。

## 参与维护的小提示

改动任何 `.md` 文档前，麻烦先读一下 [docs/DOC-CONVENTIONS.md](docs/DOC-CONVENTIONS.md)。
凡要下「改不了 / 做不到」的结论，先读 [docs/INFEASIBILITY-RULE.md](docs/INFEASIBILITY-RULE.md)——无证据的不可行结论按噪音处理。

## 许可

本项目基于 [MIT License](LICENSE) 开源（Copyright © 2026 Infrareds, legndy）。
