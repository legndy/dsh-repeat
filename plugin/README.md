# tool-ledger-guard（@local/tool-ledger-guard）

DSH（DeepSeek Harness）profile 级插件：按 agent 记录工具调用及其结果去向，让不可靠上游链路对模型不可见——故障与缺口留在模型之外；插件写入的会话消息全部为合法 UserMessage，不破坏 DSH 的重启、恢复与分叉校验。版本以 `package.json` 为准。装在 profile 里，不修改 DSH 本体。

## 能力

- **缺口看门狗（干净视角）**：以模型本轮实际看到的最终请求完整可见序列为对照面判定已结算结果是否可见；缺口处理零写入，只产生操作者侧遥测；健康回合保持安静。
- **同签名重放**：对缺失结果体重发参数完全一致的调用时返回真实缓存结果（`replayed: NOT re-executed`），副作用不二次执行；读类工具另有窗口路径，副作用工具另有轮窗折叠——三条路径同属一族，由设置页「同签名重放」组统一控制（共享排除名单，任一路径被排除名单挡住即真实执行）。
- **宣告尾检查**：assistant 以“宣告”收尾却无 tool_use 发射时，turn-stopping 检出并可 steer 提醒补发（限频）。
- **TURN_END 回合收尾协议**：协议段常驻注册、文本随生效档位渲染（`off` 渲染为空）；`llm/stream` 剥除标记，shadow 只记遵从率，active 发有界续走 steer。
- **残缺续走**：步收口明确残缺时，在模型输出流尾合成一次专用恢复工具 `turn_continue` 调用；结果以固定三层中性协议提示回到下一请求，原输出原样保留；按回合计注入（默认上限 3），耗尽后回合以 DSH 错误收场交操作者。恢复工具是插件自身协议通道，不进入同签名重放、读类窗口回放、副作用折叠、指纹等按工具名筛选的护栏（用户名单覆盖亦不生效），同回合第二次恢复调用照常执行并返回同一固定文案。预算与步位置按会话分片存于一张有界会话表（512 个会话，LRU 淘汰；新回合立即清旧回合预算），无定时器、无整表清空。设计见 `../docs/CLEAN-VIEW-WATCHDOG.md`。
- **其他护栏**：变更指纹、卡片幂等、已答卡片变体回放、破坏性近重复拦截、create 近重复、re-anchor 升级、stale-write 回读提示。

## 操作者侧信号

全部基础设施信号只进操作者日志（同时留档 `~/.dsh/logs/tool-ledger-guard.log`），模型上下文没有对应的核对、重发或补偿协议：

1. 缺口日志：完整视图确缺已结算结果时记一条 `settlement gap detected`（每缺口一次）。
2. 老化告警：同一缺口连续 `ESCALATION_AGING_LIMIT`（默认 3）步未愈合升级 `operator alert`。
3. re-anchor 信号：同签名重放连续超过 `reanchorAfter`（默认 4）次仍重复时记一条 `re-anchor signal`。
4. fallback 日志：每次注入记一条 `fallback: injected`，预算耗尽记 `fallback budget exhausted` 并以 DSH 错误收场。
5. 非法整数告警：运行时 volatile 更新携带越界的 `replayAfter` / `fallbackMaxPerTurn` 时沿用启动 floor 并记一条 warn（每次变值一条，与枚举字段的同类告警同型）。
6. volatile 更新日志：每次 volatile 配置提交记一条 `volatile config updated: <字段>`（设置页保存开关走此通道），列出被改动的字段。

## 残缺续走开关与前提

- `fallbackContinue`（默认 `true`）— 设置页开关，双向即时：改关后恢复工具从请求工具声明里注销、停止记录与注入；改开（含启动时为关的场景）无需重载即重新注册。结构性前提损坏（协议段服务不可用、剥除器装不上）时如实降级并记一条 warn，恢复工具不注册。注册/注销被宿主拒绝时记 warn 按操作者可见方式降级：启动或开关更新后的失败先排一次微任务立即重试，之后每个 pre-step 再试；pre-step 内的成功从下一步请求生效（本步工具声明在此之前已捕获），注销成功前注入保持关闭。
- `fallbackMaxPerTurn`（默认 `3`）— 每回合注入上限；耗尽后下一残缺步以 DSH error 收场。
- 前提联动：续走只在 TURN_END 协议完整生效时运行（`v3Mode` 非 `off` + 协议段注册成功 + 完成标记剥除器安装成功）。协议段注册一次、文本随生效档位渲染（`off` 渲染为空，改开后下个请求重新出现）；任一前提不满足即整体停用并记一条说明当前状态的日志；协议 `off` 时正常无工具收尾不再判残缺，答复不残留完成标记（剥除器各档位常驻）。

## 设置页（DSH 设置里的 tool-ledger-guard 分区）

首次安装或升级后，重装插件并重启一次 DSH，设置里即出现 `tool-ledger-guard` 分区（`lib/client.js` 免构建客户端注册）；此后本页改动无需重启 DSH，是否即时生效见下方「热更新方向」。页面只展示与写入，运行时联动由插件主逻辑强制。5 组控件：

1. **TURN_END 协议**：模式 `off` / `shadow` / `active`。
2. **残缺续走**：开关 + 每回合注入上限（整数 ≥ 1）。TURN_END 为 `off` 时（含 `TLG_V3=off` 启动锁定的组合）两者显示为不可用并注明"依赖 TURN_END 协议"（实际注入由主逻辑前提联动强制）。
3. **同签名重放**：链式重放模式 `all` / `mutating` / `off` + 链式触发次数（整数 ≥ 2）+ 读类窗口回放 `off` / `annotate` / `replay` + 副作用折叠 `off` / `fold` + 排除名单（每行一个工具名）。页面注明：触发次数只约束链式重放；排除名单同时约束链式重放、读类窗口回放与副作用折叠；三者全部 `off` 时同签名重复调用全部真实执行。
4. **看门狗遥测**：`annotate` / `off`。
5. **宣告尾检查**：开关 + 自动提醒开关；TURN_END 非 `off` 时自动提醒显示为不可用（协议自身接管收尾提醒，此开关暂不生效）。

生效口径（与主逻辑一致，离线验证见 `../tests/settings.test.mjs`）：

- **热更新方向**：暴露的开关**双向即时生效**——开→关、关→开都在下回合/下请求生效，无需重启 DSH 或重载插件（协议段与恢复工具的注册随 `v3Mode` / `fallbackContinue` 动态装配，启动时未装配不影响改开；动态装配失败时记 warn 并自动重试，pre-step 内成功从下一步请求起生效）。
- **环境变量启动级优先**：`TLG_V3` 生效时模式选择显示为不可用并注明当前生效档位；该档位同时驱动续走与自动提醒的可用性呈现（依赖展示一律按生效值推导）。`TLG_DISABLE=1` 时整页停用并显示横幅（插件零监听，改按钮不改变生效值）。三项事实由挂载行的启动表达式（`cordis.patch.yml` 的 `envLockV3` / `envV3Mode` / `envLockDisable` 诊断字段）带进页面，不要手改这三个字段。
- **写入通道**：页面读写当前 profile 的插件配置（DSH 设置服务的 volatile 字段，宿主做完整 Config 校验与版本冲突处理）；保存失败时页面回显宿主当前值并给出提示。

## 配置与开关

配置键与默认值以 `index.js` 的 `apply()` 末尾汇总日志为准。环境开关：

- `TLG_DISABLE=1` — 整体禁用（零监听、零回执、零 steer、零 observe），用于 A/B；unset 恢复。
- `TLG_V3=off|shadow|active` — TURN_END 档位，env 优先于 config `v3Mode`（默认 `shadow`）。

安装、升级与验证见 `../docs/DEPLOY.md`；测试入口见 `../REPRODUCE.md`；设计正本见 `../docs/CLEAN-VIEW-WATCHDOG.md`。
