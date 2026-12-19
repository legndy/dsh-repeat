# DEPLOY — 部署与升级手册

`plugin/` 是零依赖、零构建的 DSH profile 插件 bundle；测试只依赖本机 node（`@deepseek-ai/*` 已 vendor 进 `node_modules/`）。全流程不依赖公网。

## 安装 / 卸载

- 安装：DSH 会话内 `plugin_manager` → `install_bundle`，target = 本仓 `plugin/` 的绝对路径；或 DSH UI：Plugins → Add plugin 选该目录
- 打包安装：`plugin/` 的 `npm pack` 产物经 CLI `dsh plugin --profile <name> add <tgz>` 安装（本地真 DSH 测试台即此路径）；挂载靠包内 `cordis.patch.yml`（`package.json` 的 `dsh.bundle.patch` 声明、`files` 清单随包分发），缺它则安装后不挂载
- 停用：`set_plugin target=include:tool-ledger-guard enabled=false`（不必卸载）；卸载：`remove_bundle`
- 全部配置键与默认值见 `plugin/index.js` 的 `apply()` 末尾汇总日志

## 验证生效

`plugin_manager list_plugins` 找 `include:tool-ledger-guard`：`enabled:true` 且 `fiberPhase: active`；显示 `restart-required` 则重启该 profile 会话。**模块按进程加载一次：盘上有新版 ≠ 进程在跑新版**——重装/改动后必须重启再验证。辅助核验：guard 的汇总与全部操作者行以 JSONL 追加 `~/.dsh/logs/tool-ledger-guard.log`（带时间戳；headless 这类宿主 logger 无 exporter 的形态下它是唯一落盘证据）——重启后文件出现新时间戳的 `active:` 汇总行即当前版在场。

## 设置页（web/desktop profile）

首次安装或升级后**重装插件并重启一次 DSH**，设置里出现 `tool-ledger-guard` 分区（5 组子功能开关，见 `plugin/README.md`）；之后页面上改开关无需重启 DSH：

- 暴露的开关**双向即时生效**（开→关、关→开都在下回合/下请求生效，无需重载插件或重启 DSH）：协议段文本与恢复工具的注册随 `v3Mode` / `fallbackContinue` 的当前值动态装配——机制启动时未装配不再是「改开要重载」的理由。
- `TLG_V3` / `TLG_DISABLE` 是启动级环境变量，优先于页面；生效时页面如实注明当前生效档位（事实来自挂载行的 `envLockV3` / `envV3Mode` / `envLockDisable` 启动表达式，不要手改）。headless 这类无设置服务的组合没有设置页，插件行为不受影响。
- 只有「首次添加设置页」或设置页客户端（`lib/client.js`）本身有改动时，才需要升级安装并重启一次 DSH 来挂上新分区/新控件。

## 测试依赖：@deepseek-ai（vendored）

`tests/` 解析的 `@deepseek-ai/*` 已随库 vendor 进 `node_modules/`（git 跟踪实文件），clone 即可解析，无需操作。仅当该目录缺失、或升级循环需要与装机 DSH 版本对齐时，才重建符号链接指向安装树（npm 布局）或源码 checkout 的 packages 下同名 scope 目录：

```sh
mkdir -p node_modules
ln -sfn <DSH_INSTALL_DIR>/node_modules/@deepseek-ai node_modules/@deepseek-ai
```

## 升级循环（DSH 升级后，全程约 10 分钟）

1. 跑回归（命令见根 `REPRODUCE.md`，唯一测试入口）→ 绿 = 无需动作。
2. 红 = 按稳定锚文本在新版安装树重定位插件挂的五条瀑布缝（事件名字符串是稳定锚，调用方语义不变）：

   ```sh
   NM="$DSH_INSTALL_DIR/node_modules/@deepseek-ai"   # 源码 checkout 则指到 packages 下同名包
   grep -rn "'tools/pre-execute'"  "$NM/dsh-tools/src/"
   grep -rn "'tools/execute'"      "$NM/dsh-tools/src/"
   grep -rn "'tools/post-execute'" "$NM/dsh-tools/src/"
   grep -rn "'tools/result'"       "$NM/dsh-tools/src/"
   grep -rn "'agent/pre-step'"     "$NM/dsh-agent-loop/src/"
   ```

3. 五条缝都在 → 插件无需改动；缝改名或决策契约变 → 改 `plugin/index.js` 对应缝的事件名或返回形状（预期 ≤10 行），重跑至绿。
4. 运行态探针（每次重装/重启后，约 30 秒）：同参数 read 同一文件两次 → 第二次带 `[tool-ledger-guard] replayed:` 横幅且未重执行 = 重放路径在场；write 一个探针文件后对它发必失败的 edit → 错误带 `stale-write-suspected` = 失败写入提示路径在场。只见回放横幅而无 stale-write 提示，说明进程里是旧版——先重启再排查。

## 内网边界（诚实清单）

- 回归、演示、插件运行全部本地自洽；npm 发布/拉取默认不可用也不需要。
- 若走内部 registry：`plugin/package.json` 改 name 为内部 scope、删 `"private": true`，publish 后其他机器用包名安装（测试 import 磁盘 `plugin/index.js`，与包名无关）。
- 上游链路抖动本身不可本地重放——活体观察只能靠真实会话，插件横幅会当场标记。

wire 层热补丁的部署是另一条线，见 `skill/dsh-pairing-hotfix/SKILL.md`。
