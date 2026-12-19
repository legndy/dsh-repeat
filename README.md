# dsh-repeat

DSH 稳定性插件 `@local/tool-ledger-guard` 及其配套热补丁、回归测试的维护仓库：让不可靠上游链路对模型不可见，让重复调用与丢失结果可检测、可恢复。

> 文档规矩（A/B 白名单、过程稿处置、路牌维护）见 `docs/DOC-CONVENTIONS.md`，改动任何 `.md` 前先读它。

## 从哪看起

- `docs/CLEAN-VIEW-WATCHDOG.md` — 当前设计方向与现行机制
- `plugin/README.md` — 插件能力、操作者侧缺口告警与开关（产品入口）
- `skill/dsh-pairing-hotfix/SKILL.md` — wire 层配对校验器热补丁（产品入口）
- `REPRODUCE.md` — 唯一测试入口：环境要求、测试命令、可复现边界

## 目录

| 路径 | 说明 |
|---|---|
| `plugin/` | 插件本体（bundle 零依赖、零构建） |
| `tests/` | 离线回归与对抗性测试 |
| `tools/` | 仓库工具（本地真 DSH 测试台等） |
| `docs/` | 设计方向、部署手册、文档规矩 |
| `skill/` | DSH 安装树热补丁 skill |

## 测试 / 运行

在仓库根目录运行；命令与预期输出见 `REPRODUCE.md`（唯一测试入口）。
