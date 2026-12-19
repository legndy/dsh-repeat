# dsh-pairing-hotfix/ — wire 层配对校验器热补丁

> 本文件是路牌，≤15 行（硬上限）。用法与步骤以 `SKILL.md` 为准。

- `SKILL.md` — 背景、执行步骤、漂移判断与回滚（产品入口）
- `scripts/apply-hotfix.mjs` — 补丁脚本：四层反 ABA、自动备份、ABORT 前 dump 现场
