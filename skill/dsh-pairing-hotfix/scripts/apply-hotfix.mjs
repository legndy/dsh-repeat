#!/usr/bin/env node
// dsh-pairing-hotfix v1.1 (2026-12-07)
// 目标：@deepseek-ai/dsh-llm-deepseek/lib/index.js 的 pending 配对校验器
// 把两个 throw（未应答 tool_use → LlmError → agent-loop 剥离结果 → 模型失明自锁）
// 改为合成占位 tool_result。duplicate-id / orphan-result 两个 throw 保留。
//
// 用法：node apply-hotfix.mjs <dsh-llm-deepseek/lib/index.js 的绝对路径>
//
// 反 ABA 设计（锚点匹配本质是 CAS：文本仍是 A ≠ 语义还是当初的 A）：
//   1. 四锚点各恰好匹配 1 次 —— 计数断言
//   2. 自由变量上下文断言 —— 注入代码引用的 results/messages 定义形态必须存在且唯一
//   3. 区域哈希 epoch 戳 —— pre-patch 区域 md5 等于 v0.2.2-rc.5 基线 → 干净；
//      不等但锚点+断言全过 → 照打，但打 DRIFT-WARNING 并 dump 补丁后区域（漂移不静默通过）
//   4. 任何 ABORT 前 dump 锚点周边区域原文 —— 让下一个维护者直接看到漂移形态
//   5. 行为验收只在真实 DSH 安装树上做（本 skill 不复制行为测试，避免双真相源）：
//      重启后 ≥25 行大读取内联到达
// 语义：幂等（检测 dsh-pairing-hotfix 标记）；写盘前自动备份 .bak-hotfix-<ts>。
import fs from "node:fs";
import crypto from "node:crypto";

const MARKER = "dsh-pairing-hotfix";
const target = process.argv[2];
if (!target || !fs.existsSync(target)) {
  console.error("usage: node apply-hotfix.mjs <dsh-llm-deepseek/lib/index.js>");
  process.exit(2);
}
let src = fs.readFileSync(target, "utf8");
const crlf = src.includes("\r\n");
const fx = (s) => (crlf ? s.replace(/\n/g, "\r\n") : s);
const md5 = (s) => crypto.createHash("md5").update(s).digest("hex");

if (src.includes(MARKER)) {
  console.log("ALREADY-PATCHED: marker found, nothing to do.");
  process.exit(0);
}

function dumpContext() {
  const lines = src.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.includes("let pending"));
  if (idx < 0) return "(no 'let pending' line found)";
  const s = Math.max(0, idx - 4);
  const e = Math.min(lines.length, idx + 22);
  return lines.slice(s, e).map((l, i) => `${String(s + i + 1).padStart(5)}: ${l}`).join("\n");
}

function abort(why) {
  console.error(`ABORT: ${why}`);
  console.error("--- 当前区域原文（供人工判断漂移形态）---");
  console.error(dumpContext());
  process.exit(1);
}

// ---- 编辑定义（锚点为 v0.2.2-rc.5 原文；版本漂移时须人工重新推导，勿盲改） ----
// E4 是承重代码：修复"wire 数组以 assistant(tool_use) 结尾"的尾部丢失形态，
// 复核报告曾误判为死代码（复刻器建模 bug 所致），不可删除。
const edits = [
  {
    name: "E1-helper",
    old: "\tlet pending = /* @__PURE__ */ new Set();\n",
    new:
      "\tlet pending = /* @__PURE__ */ new Set();\n" +
      "\tlet _dshHotfixCalls = [];\n" +
      "\tconst _dshHotfixPlaceholder = (id) => {\n" +
      "\t\tconst c = _dshHotfixCalls.find((b) => b.id === id);\n" +
      "\t\treturn { type: \"tool_result\", tool_use_id: id, content: \"[dsh-pairing-hotfix] tool result for \" + (c ? c.name : \"tool\") + \" (call \" + id + \") was lost in delivery. If you need its output, re-issue the call; otherwise continue.\" };\n" +
      "\t};\n",
  },
  {
    name: "E2-capture-calls",
    old: "\t\tpending = new Set(calls.map((block) => block.id));\n",
    new:
      "\t\t_dshHotfixCalls = calls;\n" +
      "\t\tpending = new Set(calls.map((block) => block.id));\n",
  },
  {
    name: "E3-immediate-results",
    old: "\t\tif (pending.size > 0) throw new LlmError(\"DeepSeek Messages tool calls need immediate results\", \"INVALID_REQUEST\");\n",
    new: "\t\tif (pending.size > 0) { for (const id of [...pending]) results.push(_dshHotfixPlaceholder(id)); pending = /* @__PURE__ */ new Set(); } // dsh-pairing-hotfix\n",
  },
  {
    name: "E4-ends-unresolved",
    old: "\tif (pending.size > 0) throw new LlmError(\"DeepSeek Messages history ends with unresolved tools\", \"INVALID_REQUEST\");\n",
    new: "\tif (pending.size > 0) { messages.push({ role: \"user\", content: [...pending].map((id) => _dshHotfixPlaceholder(id)) }); pending = /* @__PURE__ */ new Set(); } // dsh-pairing-hotfix\n",
  },
];

// ---- 反 ABA 第 1 层：锚点计数断言 ----
for (const e of edits) {
  const n = src.split(fx(e.old)).length - 1;
  if (n !== 1) abort(`anchor ${e.name} matched ${n} times (expected 1) — 版本漂移，勿盲改`);
}

// ---- 反 ABA 第 2 层：自由变量上下文断言（注入代码引用的名字必须仍按原形态定义） ----
const contextAsserts = [
  { name: "results-defined", text: "const results = message.content.filter((block) => block.type === \"tool_result\");" },
  { name: "messages-loop", text: "for (const message of messages) if (message.role === \"assistant\") {" },
];
for (const c of contextAsserts) {
  const n = src.split(fx(c.text)).length - 1;
  if (n !== 1) abort(`context assert ${c.name} matched ${n} times (expected 1) — 变量语义可能已漂移`);
}

// ---- 反 ABA 第 3 层：区域哈希 epoch 戳（v0.2.2-rc.5 基线 @ npx b86ed90107c62dab） ----
const baselineRegion = fx(
  "\tflushSystemUpdates();\n" +
  "\tlet pending = /* @__PURE__ */ new Set();\n" +
  "\tfor (const message of messages) if (message.role === \"assistant\") {\n" +
  "\t\tconst calls = message.content.filter((block) => block.type === \"tool_use\");\n" +
  "\t\tpending = new Set(calls.map((block) => block.id));\n" +
  "\t\tif (pending.size !== calls.length) throw new LlmError(\"DeepSeek Messages duplicate tool call id\", \"INVALID_REQUEST\");\n" +
  "\t} else if (message.role === \"user\") {\n" +
  "\t\tconst results = message.content.filter((block) => block.type === \"tool_result\");\n" +
  "\t\tfor (const result of results) if (!pending.delete(result.tool_use_id)) throw new LlmError(\"DeepSeek Messages tool result has no matching call\", \"INVALID_REQUEST\");\n" +
  "\t\tif (pending.size > 0) throw new LlmError(\"DeepSeek Messages tool calls need immediate results\", \"INVALID_REQUEST\");\n" +
  "\t\tmessage.content = [...results, ...message.content.filter((block) => block.type !== \"tool_result\")];\n" +
  "\t}\n" +
  "\tif (pending.size > 0) throw new LlmError(\"DeepSeek Messages history ends with unresolved tools\", \"INVALID_REQUEST\");\n"
);
const pristine = src.includes(baselineRegion);
if (!pristine) {
  console.error("DRIFT-WARNING: 目标区域与 v0.2.2-rc.5 基线不一致，但锚点与上下文断言全部命中——判定为可安全打补丁的良性漂移。");
  console.error(`基线区域 md5: ${md5(baselineRegion)}`);
}

// ---- 应用（先备份） ----
const backup = `${target}.bak-hotfix-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
fs.copyFileSync(target, backup);
const before = src.split(/\r?\n/).length;
for (const e of edits) src = src.replace(fx(e.old), fx(e.new));
fs.writeFileSync(target, src);

// ---- 写后自检 ----
const markerCount = src.split(MARKER).length - 1;
const after = src.split(/\r?\n/).length;
console.log(`PATCHED: ${target}`);
console.log(`BACKUP:  ${backup}`);
console.log(`DRIFT:   ${pristine ? "none (pristine v0.2.2-rc.5 region)" : "YES — 见上方 DRIFT-WARNING，请人工过目下方补丁区域"}`);
console.log(`LINES:   ${before} -> ${after} (pristine 时预期 +6)`);
console.log(`MARKER:  ${markerCount} (预期 3)`);
if (!pristine) {
  const lines = src.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.includes("let _dshHotfixCalls"));
  const s = Math.max(0, idx - 2);
  const e = Math.min(lines.length, idx + 20);
  console.log("--- 补丁后区域 ---\n" + lines.slice(s, e).map((l, i) => `${String(s + i + 1).padStart(5)}: ${l}`).join("\n"));
}
console.log("NEXT: node --check <target>; 重启 DSH 使补丁生效; 行为验收：重启后一次 ≥25 行读取正文内联到达");
