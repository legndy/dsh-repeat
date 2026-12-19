# 复现手册（REPRODUCE）

`@local/tool-ledger-guard` 的验证现场：clone 即可离线复跑全部测试，不依赖私有状态。

## 环境

- Node.js ≥ 18；依赖已 vendor 进 `node_modules/`，无需 `npm install`
- Windows / Linux / macOS 均可（纯 node 脚本）
- 测试以相对路径导入 `../plugin/index.js`，在仓库根目录执行

## 测试套件（期望全部通过）

```bash
node tests/regression.mjs            # 回归主套件，结尾 ALL GREEN
node tests/pairing-safety.test.mjs   # 配对安全：回执永不并入 user 消息
node tests/c41-pairing-safety.mjs    # C41 配对安全断言组
node tests/declaration-lint.test.mjs # 宣告尾检查用例
node tests/session-legality.test.mjs # 会话合法性：真实 vendored DSH 校验/恢复/分叉不变量
node tests/fallback-continue.test.mjs # 残缺续走：三类残缺判定、回合预算、恢复工具与流式契约
node tests/settings.test.mjs         # 设置页与开关：volatile 投影面、env 启动级优先、开关热更新、客户端模块注册
```

`tests/` 其余文件：`regression/` 与 `suite-home.mjs` 是套件基建（由常规套件导入，不单独运行）；`debug-*.mjs`、`repro_demo.mjs`、`calibration_check.mjs` 为一次性探针。两者均不属常规回归入口。

## 本地真 DSH 测试台

```bash
node tools/testbed/run.mjs --scenario healthy --json
node tools/testbed/run.mjs --scenario swallow-tool-call --json
node tools/testbed/run.mjs --scenario swallow-turn-end --json
node tools/testbed/run.mjs --scenario max-tokens-truncate --json
node tools/testbed/run.mjs --scenario continue-budget-exhausted --json
node tools/testbed/run.mjs --scenario duplicate-calls-not-counted --json
```

真实 DSH（版本钉死）headless + 本地确定性假模型/假网关，从 `npm pack` 产物安装插件，独立 DSH home/profile/用户目录/工作目录，只连 127.0.0.1；需要真实 DSH 全局安装与 pnpm。运行产物默认落 `.tmp/testbed/`，不进版本库。上面只列常用命令，全部场景的权威列表（含断言口径）、输出结构与边界见 `tools/testbed/README.md`，本页不重复维护场景表。

## 可复现边界

以上测试全部确定性、离线。线上网关丢块病态现场需要旧版组合（rc.2 网关 + v2.1.12 及更早插件）才能观察，只在 Git 历史里；当前设计口径见 `docs/CLEAN-VIEW-WATCHDOG.md`。

两层产物：Agent 层插件 `plugin/`（检测、缓冲、续走）；Wire 层热补丁 `skill/dsh-pairing-hotfix/`（配对校验器放大器）。
