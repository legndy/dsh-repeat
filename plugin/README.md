# dsh-gateway-stabilizer（@local/dsh-gateway-stabilizer）

DSH（DeepSeek Harness）profile 级插件：按 agent 记录工具调用与结果去向，让不可靠上游链路对模型透明。版本以 `package.json` 为准；装在 profile 里，不修改 DSH 本体。

## 能力（单一模式）

- **静默滤嘴（同签名重放族）**：链式重放、读类窗口回放与副作用折叠三条路径共享排除名单；并发 in-flight 同签名调用只执行一次；重放返回真实缓存结果（`replayed: NOT re-executed`）。
- **其他护栏**：写文件变更指纹、卡片待决防重与已答卡片变体回放（含模糊选项映射）、破坏性近重复警告/拦截、re-anchor 升级告警、失败写入 `stale-write-suspected` 提示。
- **缺口看门狗（干净视角）**：以最终 `llm/stream` 请求的 `options.messages` 为唯一对照面判定已结算结果是否缺失；**零上下文写入**，只做操作者侧日志与连续老化告警。
- **`<<<TURN_END>>>` 协议（常驻）**：系统提示词注册中性收尾约定，`llm/stream` 跨 chunk 剥除标记，`agent/turn-stopping` 只记录遵从率（不发 user-role steer）。
- **残缺续走（`turn_continue` + `turn_end`）**：步收口明确残缺（无工具调用且无 `TURN_END`、声称有调用但未装配）时，在输出流尾合成一次 `turn_continue` 工具调用拉起下一步；恢复文案确定性地指示调用完成工具 `turn_end` 收尾（不再重试标记——标记采样失败对模型零感知），下一步的普通收尾即健康停止。显式 `max-tokens` 截断交还 DSH 原生处理，不被拉起。按回合限次（默认 3），耗尽后以 DSH 错误收场。两工具硬隔离于所有按工具名筛选的护栏之外，会话状态存于有界 LRU 表（512 会话）。设计见 `../docs/CLEAN-VIEW-WATCHDOG.md`；**安装必配**：把 `turn_continue` 合并进 `@deepseek-ai/dsh-repeat-tool-reminder` 的 `config.exclude`（合并方式见 `../docs/DEPLOY.md`）。

## 操作者侧信号

全部基础设施信号只进操作者日志（同步留档 `~/.dsh/logs/dsh-gateway-stabilizer.log`）：

1. `settlement gap detected` — 最终请求缺了某条已结算结果或用户消息（每缺口一次）。
2. `operator alert` — 同一缺口连续 `ESCALATION_AGING_LIMIT`（默认 3）步未愈合。
3. `re-anchor signal` — 同签名重放连续超过 `reanchorAfter`（默认 4）次。
4. `turn-end: marker-compliant stop` / `clean stop WITHOUT marker` — 收尾标记遵从率记录。
5. `fallback: injected` / `fallback budget exhausted` — 残缺续走触发与预算耗尽。
6. `volatile config updated: <字段>` — 设置页热更新提交。

## 设置页（DSH 设置里的「网关稳态仪」分区）

首次安装或升级后重装并重启一次 DSH 即可看到分区（`lib/client.js` 免构建客户端注册）；之后改动无需重启，暴露的开关**双向即时生效**。免装机预览可直接用浏览器打开 `../design/settings-preview.html`（直连本文件）。

界面采用 3 张默认折叠的卡片（主开关置顶，有覆盖项时头部显示「已自定义 N 项」）：

1. **重复调用去重**（主开关一键启停三项策略）：展开后可细调链式重放（`all` / `mutating` / `off`）、触发次数（整数 ≥ 2，仅作用于链式重放）、读类窗口回放（`replay` / `annotate` / `off`）、副作用折叠（`fold` / `off`）。
2. **残缺续走**（标有 `TURN_END 协议常驻`）：主开关控制 `fallbackContinue`（默认 `true`；关闭即注销 `turn_continue`，打开即重新注册）；展开后可调每回合上限（`fallbackMaxPerTurn`，整数 ≥ 1）。
3. **高级**（默认收起）：看门狗遥测（`annotate` / `off`）与排除名单（每行一个工具名，作用于三项去重策略；误删 `turn_continue` 或轮询工具可能影响正常流程）。

`DGS_DISABLE=1` 为启动级总开关，生效时整页停用并显示横幅（`cordis.patch.yml` 的 `envLockDisable` 启动表达式负责把该事实传给页面，不要手改）。

## 配置与环境开关

全部配置键与默认值以 **`lib/config.js`** 为准（`apply()` 末尾的 `active:` 汇总行只打印核心摘要）。环境开关：

- `DGS_DISABLE=1` — 整体禁用（零监听、零恢复工具），用于 A/B；unset 并重启后恢复。

安装、升级与验证见 `../docs/DEPLOY.md`；测试入口见 `../REPRODUCE.md`；设计正本见 `../docs/CLEAN-VIEW-WATCHDOG.md`。

## 联系与许可

- **联系邮箱**：[infraredsaw@gmail.com](mailto:infraredsaw@gmail.com)
- **开源协议**：[MIT](LICENSE)
