# AGENTS — dsh-repeat 仓库根

> 本文件是路牌，≤15 行（硬上限）。文档规矩见 `docs/DOC-CONVENTIONS.md`，改动任何 `.md` 前必读。

- `README.md` — 项目是什么、从哪看起（入口）
- `REPRODUCE.md` — 唯一测试入口：环境、测试命令、可复现边界
- `plugin/` — 插件本体 @local/tool-ledger-guard（能力与开关见其 README）
- `tests/` — 离线回归与对抗性测试（运行方式见 REPRODUCE.md）
- `docs/` — 设计方向、部署手册、文档规矩
- `tools/` — 仓库工具（本地真 DSH 测试台等，用法见目录内 README）
- `skill/` — DSH 安装树热补丁 skill
