# plugin/ — @local/tool-ledger-guard 插件本体

> 本文件是路牌，≤15 行（硬上限）。

- `index.js` — 入口与装配：身份、恢复桥、重放横幅、`apply(ctx)`（缝注册）与公共导出面
- `lib/` — 纯函数子系统：hotfix 探针、Config、签名/指纹、卡片相似度、结算看门狗、守卫状态、v3 协议、宣告尾检查；`lib/client.js` 为设置页免构建客户端半侧（DSH client 模块格式）
- `package.json` — bundle 描述与版本真值
- `cordis.patch.yml` — bundle 挂载层：`dsh plugin add` 安装时装进 profile 的 insert 行
- `README.md` — 能力总览、操作者侧信号、配置与开关（产品入口）
