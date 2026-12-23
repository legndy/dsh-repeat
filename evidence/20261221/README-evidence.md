# 证据包 README（2026-12-21，给复核人）

## 1. 网关陈旧响应体（模型重复输出工具调用的直接来源）
- `*-497.*` / `*-505.*`：重试请求收到的「上一步内容」响应体。
  - 判据 A：res.txt 内容 = 上一步的 pwsh tool_use（没有 thinking/text）。
  - 判据 B：meta.json 里 reqBytes 是 660KB/789KB 级，而 res 内 `message_delta.usage` 只有
    input_tokens=4530/cache_read=117952（#497）与 8419/133184（#505）——与请求体规模完全对不上。
  - 对照：`summary.log` 同 id 行可查请求字节数与配对关系（659537×2、748434/748633 成对 = 客户端重试）。
- 时间线反证：profile 注释 2026-11-24 已记录「网关重发」，代理 12-21 09:49 才启用——现象早于代理。

## 2. 标记采样失败零感知（恢复文案改造的根因）
- `*-516.res.txt`：turn=4 step=1 的完整响应（862KB）。
  - 正文 `<<<TURN_END>>>` 字面量 0 次；thinking 提及 2 次；stop_reason=end_turn、framing 完整（非截断）。
  - 结论：模型自认为已收尾，只有插件在字节层看得见失败 → 恢复路径必须确定性路由到 turn_end。

## 3. 操作者日志（全天时间线）
- `dsh-gateway-stabilizer.log`（167 行）：
  - `active:` 行 ×4 = 配置快照（sideEffect=fold@600000ms、readReplay=replay@300000 等，口径以此为准）。
  - `replay pwsh ... via=chain` ×3、`via=side-effect-window` ×1 + `side-effect fold result stamped`：
    同签名重复调用被重放族吸收的实况（25 次吸收里的 pwsh 部分）。
  - `fallback: injected` ×N、`budget exhausted` ×6、`marker-compliant stop` ×17、`completion declared via turn_end` ×1。

## 4. 复核工具
- `gw-log-analysis.cjs`：对 summary.log 同目录的 res 全集做「逐块重建后判收尾/提及」统计
  （node gw-log-analysis.cjs，需与 res 文件同目录运行；原始正则会漏掉拆 chunk 的标记，必须用它）。
- `gw-inspect.cjs`：单条目解剖——block 结构、text 尾部、tool_use 清单、stop_reason。
  用法：node gw-inspect.cjs <不带后缀的文件名前缀，如 2026-12-21T05-38-27-260Z-516>

## 5. 未决问题（PR#7 评论区已列）
那两条 Create branch and commit the fix 的原始 arguments 是否逐字节相同（command/description/timeoutMs/workdir），
以及当时本日志有没有对应时间戳的 `replay pwsh` 行。日志里 chain/side-effect 两条路径的吸收实况都在（见第 3 节），
比对时间戳即可定性「逐字节相同却没拦住」是否成立。

## 6. 定案：那两条 Create branch and commit the fix（复核完成 2026-12-21）

在 session-4ac69917（6v workspace）turn 26 step 31/32 找到两条调用，原始 arguments 全文见
`branch-calls-raw.txt`。**结论：不是逐字节相同，重放族没有漏拦。**

| | call 1 (01:11:35.378Z, t26s31) | call 2 (01:11:49.814Z, t26s32) |
|---|---|---|
| user.name | `-c user.name=legndy` | `-c user.name="legndy"`（多引号） |
| commit message | 单个 `-m` 内嵌 `
` 换行的长文 | 三个独立 `-m` 段落 |
| 正文 | 含 "tests: +6 checks (… inline mention still injected)" | "still not a closing"，措辞有修订 |

首处差异在 char 143。两条是**模型在第一步失败后重新生成的相似但不同的命令**（大概率第一条因
checkout -b 分支已存在等原因失败），属于「重新生成」而非「同签名重放」——折叠窗口拦不到是正确行为。
当时（01:11:35-49）操作者日志**没有** `replay pwsh` 行——窗口内最近的 replay 在 00:54:51 与
01:30:56，都与本窗口无关。故「逐字节相同却没拦住」不成立，无需修插件。

这两条恰好也是「非收尾阶段重生成」的又一实例：重试/重生成后模型产出了语义相同但字节不同的命令。
