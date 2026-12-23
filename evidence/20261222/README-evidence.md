# 证据包 README（2026-12-22，给复核人：infraredsqy / gemini）

三个真实会话的完整存储快照（zstd 帧流原样拷贝），对应 PR #7 最近三条标本评论。全部为原始字节，未做任何改写。

## 文件清单

| 文件 | 会话 | 对应标本 | 大小 |
|---|---|---|---|
| `session-9038d02a.v4.jsonl.zstd` | `--D-bst-code-mine_demo--` | subagent 同签名重复派发（7940000250）+ step21→22 整批重做取证（7940260445）| 380 KB |
| `session-61fecc18.v4.jsonl.zstd` | `--D-bst-code-mine_demo--` | ask 取消后重问第二例（7939401353）| 219 KB |
| `session-27ec44a0.v4.jsonl.zstd` | `--D-bst-code--` | has-text 静默重试 5 连败熔断（7939305796）| 885 KB |

## 解码方法

会话存储是「独立 zstd 帧拼接（含 skippable frames）」：用本仓库 `tools/testbed/lib/capture.mjs` 的 `decodeSessionLog` 逐帧解：

```bash
node --input-type=module -e "
import { readFileSync, writeFileSync } from 'node:fs'
import { decodeSessionLog } from './tools/testbed/lib/capture.mjs'
const text = decodeSessionLog(process.argv[1])
writeFileSync(process.argv[2], text, 'utf8')
" session-9038d02a.v4.jsonl.zstd out.jsonl
```

需要 Node ≥ 22.15（内置 `zlib.zstdDecompressSync`）。解出后每行一个事件：`{type, seq, time(epoch ms), data}`，时间 +08:00 = epoch+8h。

## 各标本的关键行号（解码后）

### session-9038d02a（subagent 双派发，320 行）
- L232：step 21 assistant（reasoning 全文——含「CDP ready 打印两次，怀疑 stabilizer 复制输出」的自我归因段）
- L233/235/239：step 21 三件套调用（write + pwsh + subagent name=review-1）
- L234/236/238/241：step 21 三个结果（全部成功，`started subagent review-1`，subagent/catalog childId=258becb6）
- L244：**step 22 assistant——只有 3 个裸 tool-call 块，无 reasoning 无 text**
- L245/247/251：step 22 三件套（args 全部改写：write 1161→1318 字符首差异 char 114、pwsh 585→535、subagent prompt 1151→1264、name 仍 review-1）
- L252：`agent name "review-1" is already used`（DSH name 约束挡下）
- L256/257/258：step 23 改名 reviewer-r1 派发成功（call_7bd246c7…）
- L261/262/263：step 24 **逐字节相同**再发（1508 chars args 与 step 23 完全一致）→ `replay subagent … via=chain` 吸收
- L277/278：`list_agents` 证实 review-1 + reviewer-r1 双 running
- L297/302：模型 send_message 给 review-1 停手
- usage 对照（step22 上下文含 step21 结果的定量证据）：step21 input=568/cacheRead=59840 → step22 input=2736/cacheRead=60352
- 配套操作者日志：本机 `~/.dsh/logs/dsh-gateway-stabilizer.log` 2026-12-22T06:33:22Z `replay subagent (call_d8c3a37b…) count=2 original=call_7bd246c7… via=chain`

### session-61fecc18（ask 取消后重问，170 行）
- L133/134：ask#1（call_f75ca66c…，header「验证方式」id=`rerun_or_accept`）→ cancelled（14:06:53）
- L137/138/139：ask#2（call_f63d03c9…，header「重跑验证」id=`rerun_conduct`，措辞全改）→ cancelled（14:07:01）
- L142：step 15 reasoning 引用工具说明「不再问第二次」并转走验收路线

### session-27ec44a0（has-text 熔断，620 行）
- L608/609/610：step 4 完整答复 + turn_continue 注入（[shape=has-text] streak 1/5）
- L613–617：step 5 五次 attempt 全文（每次 attempt 记录含 text-chunks 与 finish chunk）——第 5 次 `finish reason.kind=stop` 仍无 marker
- L619：turn/end `FallbackBudgetExhaustedError`（fallback budget 5/5）
- 配套操作者日志：06:03:30–06:04:08Z 注入/静默重试/熔断逐行

## 隐私说明

快照为工作会话原样字节，含本机路径（C:\Users\ZhaoHan.Xue\…、D:\bst\…）与域名（cndev.bstai.top、BST AI Gateway 标识）。仅用于本 PR 复核；合并主干前整目录移除或脱敏。
