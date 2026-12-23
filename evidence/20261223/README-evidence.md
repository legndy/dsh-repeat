# 证据包 README（2026-12-23，给复核人：infraredsqy / gemini）

dsh-thinking-pruner 激活后的两个 fresh-context subagent 实测会话（完整存储快照），对应 PR #7 评论 7943135063（RT/-T 触发规律）与 7943299992（我们的逐单步回报）。**与 20261222 包不同：本包已做最小脱敏**（仅替换用户名、npm-cache checkout 绝对路径、GUI 地址三处，其余字节原样），可长期留存。

## 文件清单

| 文件 | 会话 | 内容 | 事件数 | 大小 |
|---|---|---|---|---|
| `sess-968b676a.v4.jsonl.zstd` | `968b676a-29be-455d-81a0-5bf4255684b2` | 6 真实步（全部 RT+tool）+ 5 个 SAME-ARGS-NEW-ID 重发步 | 83 | 58 KB |
| `sess-0420e3ce.v4.jsonl.zstd` | `0420e3ce-f74f-48e5-a3d7-8c32ca6c9a8f` | R- 步（1:1–1:3）零重发 + turn_continue 正常收尾 | 53 | 46 KB |

两包已用 `decodeSessionLog` 回解验证：事件数与原档一致、无残留敏感串。

## 解码方法

同 20261222 包：仓库 `tools/testbed/lib/capture.mjs` 的 `decodeSessionLog`（Node ≥ 22.15）：

```bash
node --input-type=module -e "
import { writeFileSync } from 'node:fs'
import { decodeSessionLog } from './tools/testbed/lib/capture.mjs'
writeFileSync(process.argv[2], decodeSessionLog(process.argv[1]), 'utf8')
" sess-968b676a.v4.jsonl.zstd out.jsonl
```

每行一个事件：`{type, seq, time(epoch ms), data}`，时间 +08:00 = epoch+8h。

## 复算口径（分析脚本在 `tools/` 子目录）

- `delta-perstep.mjs` — 逐单步表：块类型 / rea / txt / args / result 字节 / inputTokens / cacheReadTokens / outputTokens / Δ(input+cacheRead) / 下一步是否重发
- `callid-compare.mjs` — 重发判定（判定口径：SAME-ARGS-NEW-ID = args 逐字节相同而 call id 全换；同 id 链式重放未在这两个样本出现）

```bash
node delta-perstep.mjs <解码后的 jsonl>
node callid-compare.mjs <解码后的 jsonl>
```

## 关键观察（与 PR 评论口径一致，供交叉核对）

1. **样本 A（968b676a）**：5 个 RT+tool 真实步（1:1, 1:3, 1:5, 1:7, 1:9）全部在下一步被换 id 重发（5/5）；偶数步（`--`+replayState）为原生 replay 正常送达。
2. **样本 B（0420e3ce）**：R- 步（1:1–1:3，剥 thinking 后变纯 `--`）零重发——`-` 旁挂块是吞块触发条件的假设在此样本完全命中。
3. `assistant/message` 的 usage 在事件级 `data.usage`（不在 message 内）；会话首请求无 cacheRead（前缀缓存自第二步起出现）。
4. 两包时间线：pruner `set_plugin` applied 于 07:48:05Z，两会话分别创建于其后 ~109s 与 ~187s，全部步均在 pruner 生效后。

## 隐私说明

已脱敏三处：`ZhaoHan.Xue` → `<user>`；npm-cache checkout 绝对路径（`C:\Users\<user>\AppData\Local\npm-cache\_npx\b86ed90107c62dab`）→ `<dsh-checkout>`；GUI 地址 → `<gui-url>`。会话 id、工作区路径（D:\bst\…）、agent 名保留（不含个人信息）。无凭据类内容（gh.token/Bearer 0 命中）。
