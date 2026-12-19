// analysis.mjs — 采集分析：会话三路径合法性校验（真实 vendored @deepseek-ai/dsh-session）、恢复/预算计数、模型请求扫描、回执可见性证明与一臂观察汇总。
import fs from 'node:fs';
import path from 'node:path';
import * as dshSession from '@deepseek-ai/dsh-session';
import { readJsonSafe } from './runtime.mjs';
import { parseJsonLine } from './capture.mjs';
import { RECOVERY_CALL_PREFIX } from './constants.mjs';
// ---------------------------------------------------------------- 会话三路径

/** 解码捕获的会话 JSONL：首行 header + 其余事件（重排 seq）。 */
function parseSessionLogLines(sessionFile) {
  const lines = fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const parsed = lines.map((l) => parseJsonLine(l)).filter(Boolean);
  if (parsed.length === 0 || parsed[0]?.type !== 'session') return null;
  return { header: parsed[0], events: parsed.slice(1).map((e, i) => ({ ...e, seq: i })) };
}

/**
 * 真实存储三路径（全部由 vendored @deepseek-ai/dsh-session 执行，零重实现）：
 *   restart — 完整日志过真实装载校验（checkSessionLog）；
 *   resume  — 在最后一个 tool/result 后截断（模拟中断在开回合内），
 *             套真实 interruptedTurnClosers 后再过校验；
 *   fork    — 同一截点生成真实 buildForkSeed，子会话头 isSeeded 过校验。
 * 另记 poisonedUserChannel：user/message 通道里 role != "user" 的事件数
 * （节点 1 停用静默补回后必须恒为 0——tool 角色消息进用户通道即旧病灶）。
 */
function analyzeSessionLegality(sessionFile) {
  const out = { checked: false, restart: null, resume: null, fork: null, poisonedUserChannel: null, cutIndex: null, closerTypes: [], forkSeedEvents: null, error: null };
  if (!sessionFile || !fs.existsSync(sessionFile)) return out;
  try {
    const parsed = parseSessionLogLines(sessionFile);
    if (!parsed) {
      out.error = 'first line is not a session header';
      return out;
    }
    const { header, events } = parsed;
    out.checked = true;
    try {
      dshSession.checkSessionLog(header.id, header, events, undefined, 'snapshot');
      out.restart = 'ok';
    } catch (error) {
      out.restart = `threw: ${String(error?.message ?? error).slice(0, 200)}`;
    }
    const bad = events.filter((e) => e.type === 'user/message' && e.data?.role !== 'user');
    out.poisonedUserChannel = bad.length === 0 ? 'clean' : bad.map((e) => String(e.data?.role)).join(',');
    let lastResultIdx = -1;
    events.forEach((e, i) => {
      if (e.type === 'tool/result') lastResultIdx = i;
    });
    const cut = lastResultIdx >= 0 ? lastResultIdx + 1 : events.length;
    out.cutIndex = cut;
    const tail = events.slice(0, cut);
    const closers = dshSession.interruptedTurnClosers(tail);
    out.closerTypes = closers.map((c) => c.type);
    try {
      dshSession.checkSessionLog(header.id, header, [...tail, ...closers], undefined, 'snapshot');
      out.resume = `ok (tail ${tail.length} events + ${closers.length} closer(s))`;
    } catch (error) {
      out.resume = `threw: ${String(error?.message ?? error).slice(0, 200)}`;
    }
    const forkCut = cut - 1;
    const seed = dshSession.buildForkSeed(events, forkCut);
    out.forkSeedEvents = seed.length;
    try {
      const childHeader = dshSession.buildSessionHeader('testbed-fork-child', { isSeeded: true });
      dshSession.checkSessionLog('testbed-fork-child', childHeader, seed, forkCut + 1, 'snapshot');
      out.fork = `ok (seed ${seed.length} events, cut ${forkCut})`;
    } catch (error) {
      out.fork = `threw: ${String(error?.message ?? error).slice(0, 200)}`;
    }
  } catch (error) {
    out.error = String(error?.stack ?? error).slice(0, 400);
  }
  return out;
}

/** 会话里已结算（结果非空）的 call id 列表——恢复 leg 的「结果不丢」对照面。 */
function settledCallIdsOf(sessionFile) {
  if (!sessionFile || !fs.existsSync(sessionFile)) return [];
  const calls = new Map();
  const results = new Map();
  for (const line of fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (!event) continue;
    if (event.type === 'tool/call' && typeof event.data?.callId === 'string') calls.set(event.data.callId, true);
    else if (event.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId ?? event.data?.message?.tool_call_id;
      if (typeof callId === 'string' && messageTextOf(event.data?.message).trim().length > 0) results.set(callId, true);
    }
  }
  return [...calls.keys()].filter((callId) => results.get(callId) === true);
}

/** 恢复请求体里先前已结算的 call id 是否仍以 role=tool 结果可见。 */
function visibleToolResultsIn(body, callIds) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return callIds.map((callId) => ({
    callId,
    visible: messages.some((m) => m?.role === 'tool' && (m.toolCallId === callId || m.tool_call_id === callId)),
  }));
}

/** 会话日志中恢复调用（tlg-continue- 前缀）的 tool/call 事件数。 */
function countRecoveryCalls(sessionFile) {
  if (!sessionFile || !fs.existsSync(sessionFile)) return 0;
  let count = 0;
  for (const line of fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (event?.type === 'tool/call' && typeof event.data?.callId === 'string' && event.data.callId.startsWith(RECOVERY_CALL_PREFIX)) count += 1;
  }
  return count;
}

/** guard 操作者日志里的 fallback 注入行数（无文件计 0）。 */
function countGuardFallbackLines(file) {
  if (!file || !fs.existsSync(file)) return 0;
  let count = 0;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.includes('fallback: injected')) count += 1;
  }
  return count;
}

/** 从假模型采集目录读出请求清单与最终 agent 请求（标题等旁路请求不算）。 */
function analyzeRequests(modelDir) {
  const index = [];
  const indexFile = path.join(modelDir, 'requests.jsonl');
  if (fs.existsSync(indexFile)) {
    for (const line of fs.readFileSync(indexFile, 'utf8').split(/\r?\n/)) {
      const event = parseJsonLine(line);
      if (event) index.push(event);
    }
  }
  const requestFiles = fs.readdirSync(modelDir).filter((f) => /^req-\d+-request\.json$/.test(f)).sort();
  // 最终模型可见请求 = 最后一条 agent 请求（工具调用或收尾轮）；标题等旁路
  // 请求排除在 A/B 分析之外，只作 informational。
  const lastAgent = [...index].reverse().find((entry) => entry.kind === 'agent');
  let final = null;
  if (lastAgent) {
    const file = path.join(modelDir, `req-${String(lastAgent.n).padStart(3, '0')}-request.json`);
    final = { file, index: lastAgent.n, body: readJsonSafe(file), kind: 'agent' };
  } else if (requestFiles.length > 0) {
    const lastFile = requestFiles[requestFiles.length - 1];
    final = { file: path.join(modelDir, lastFile), index: requestFiles.length - 1, body: readJsonSafe(path.join(modelDir, lastFile)), kind: 'last-file-fallback' };
  }
  return { index, count: requestFiles.length, final };
}

const RECEIPT_MARKERS = [
  { id: 'receipt-marker', pattern: /\[tlg-receipt:(call|msg):/ },
  { id: 'receipt-header', pattern: /\[tool-ledger-guard\] settlement receipt/ },
];

function scanMessages(body, label) {
  const hits = [];
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  messages.forEach((message, index) => {
    const text = messageTextOf(message);
    const found = [];
    for (const marker of RECEIPT_MARKERS) if (marker.pattern.test(text)) found.push(marker.id);
    if (text.includes('[tlg-declaration-notice]')) found.push('declaration-notice');
    if (/\[tool-ledger-guard\] replayed:/.test(text)) found.push('replay-banner');
    if (found.length > 0) hits.push({ index, role: message.role, markers: found, excerpt: excerptAround(text, found) });
  });
  return { where: label, hits, any: hits.length > 0 };
}

function messageTextOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n');
  return '';
}

function excerptAround(text, markers) {
  const marker = markers[0];
  const re = marker === 'declaration-notice' ? /\[tlg-declaration-notice\]/ : RECEIPT_MARKERS.find((m) => m.id === marker).pattern;
  const at = text.search(re);
  if (at < 0) return text.slice(0, 200);
  return text.slice(Math.max(0, at - 120), at + 240);
}

/** 一臂的结构化观察：注入差异 + 会话证据。 */
function analyzeArm(result, fixturePath) {
  const finalScan = result.finalRequest?.final?.body ? scanMessages(result.finalRequest.final.body, 'final-request') : null;
  const allRequestsScan = [];
  if (result.finalRequest) {
    const modelDir = path.dirname(result.finalRequest.final?.file ?? '');
    if (modelDir) {
      for (const file of fs.readdirSync(modelDir).filter((f) => /^req-\d+-request\.json$/.test(f)).sort()) {
        const body = readJsonSafe(path.join(modelDir, file));
        if (body) allRequestsScan.push(scanMessages(body, path.basename(file)));
      }
    }
  }
  const receiptHits = (finalScan?.hits ?? []).filter((hit) => hit.markers.some((m) => m.startsWith('receipt-')));
  const receiptInFinalRequest = receiptHits.length > 0;
  // 假警闭环证明：回执点名的每个条目（call 或 msg）本就已出现在最终请求里。
  const namedItemsVisible = receiptHits.length > 0
    ? proofReceiptItemsVisible(result.finalRequest.final.body, receiptHits)
    : [];
  const allNamedVisible = namedItemsVisible.length > 0 && namedItemsVisible.every((item) => item.visible);
  const sessionProof = analyzeSessionLog(result.sessionLog?.copied, result.finalRequest?.final?.body, fixturePath);
  return {
    receiptInFinalRequest,
    receiptItems: namedItemsVisible,
    falseAlarmVerdict: receiptInFinalRequest
      ? (allNamedVisible && sessionProof.roundTripped
        ? 'false alarm: every receipt-named item is present in the final request and the healthy round settled'
        : 'receipt present; visibility proof incomplete (see receiptItems/sessionProof)')
      : (sessionProof.roundTripped ? 'no receipt — quiet healthy round' : 'no receipt; session round unproven'),
    pluginInjectionsFinal: finalScan?.hits ?? [],
    scansAllRequests: allRequestsScan.map((scan) => ({ where: scan.where, any: scan.any, hits: scan.hits })),
    sessionProof,
  };
}

/**
 * 回执条目可见性：从回执文本收割 [tlg-receipt:msg:<id>] / [tlg-receipt:call:<id>]
 * 标记，在最终请求的消息里逐条核对——call 按 toolCallId 命中 role=tool 消息；
 * msg 的内部 id 不随线上请求外发，按回执引用的正文片段在「非回执消息」里找
 * 同文（回执自己会引用正文，必须排除，否则平凡命中）。
 */
function proofReceiptItemsVisible(finalBody, receiptHits) {
  const messages = Array.isArray(finalBody?.messages) ? finalBody.messages : [];
  const receiptIndexes = new Set(receiptHits.map((hit) => hit.index));
  const named = new Map(); // id -> { kind, index(首个引用它的回执行) }
  for (const hit of receiptHits) {
    const text = messageTextOf(messages[hit.index] ?? {});
    for (const match of text.matchAll(/\[tlg-receipt:(call|msg):([^\]]+)\]/g)) {
      if (!named.has(match[2])) named.set(match[2], { kind: match[1], from: hit.index });
    }
  }
  const out = [];
  for (const [id, item] of named) {
    let visible = false;
    let how = null;
    if (item.kind === 'call') {
      const hit = messages.find((m) => m?.role === 'tool' && (m.toolCallId === id || m.tool_call_id === id));
      visible = Boolean(hit);
      how = hit ? 'tool-role message with matching toolCallId' : null;
    } else {
      // 回执行格式：- user message <id> | delivered <iso> | body: <正文>
      const receiptText = messageTextOf(messages[item.from] ?? {});
      const line = receiptText.split('\n').find((l) => l.includes(`[tlg-receipt:msg:${id}]`)) ?? '';
      const at = line.indexOf('| body: ');
      if (at >= 0) {
        const body = line.slice(at + 8).replace(/ ⏎ /g, '\n').trim();
        const probe = body.slice(0, Math.min(60, body.length));
        const idx = messages.findIndex((m, i) => !receiptIndexes.has(i) && messageTextOf(m).includes(probe));
        visible = idx >= 0;
        how = visible ? `receipt-quoted body found verbatim in final request message #${idx}` : null;
      }
    }
    out.push({ kind: item.kind, id, visible, how });
  }
  return out;
}

/**
 * 会话证据：健康回合是否真实闭环（tool/call + 带非空结果的 tool/result），
 * 且最终请求本就带着该结果（role=tool 且 toolCallId 命中）——两者同时成立时，
 * 「结果缺失」类回执即为假警。
 */
function analyzeSessionLog(sessionFile, finalBody, fixturePath) {
  const proof = {
    sessionFile,
    roundTripped: false,
    toolCalls: 0,
    toolResults: 0,
    settledCallIds: [],
    resultBodiesNonEmpty: 0,
    visibleInFinalRequest: [],
    verdict: 'unavailable',
  };
  if (!sessionFile || !fs.existsSync(sessionFile)) return proof;
  const calls = new Map();
  const results = new Map();
  for (const line of fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (!event) continue;
    if (event.type === 'tool/call' && typeof event.data?.callId === 'string') {
      calls.set(event.data.callId, { name: event.data.name, arguments: event.data.arguments });
    } else if (event.type === 'tool/result') {
      const message = event.data?.message;
      const callId = message?.toolCallId ?? message?.tool_call_id;
      if (typeof callId === 'string') {
        const text = messageTextOf(message);
        results.set(callId, { nonEmpty: text.trim().length > 0, chars: text.length });
      }
    }
  }
  proof.toolCalls = calls.size;
  proof.toolResults = results.size;
  for (const [callId, call] of calls) {
    const settle = results.get(callId);
    if (settle?.nonEmpty) {
      proof.settledCallIds.push(callId);
      proof.resultBodiesNonEmpty += 1;
      proof.toolName = call.name;
    }
  }
  proof.roundTripped = proof.settledCallIds.length > 0;

  const messages = Array.isArray(finalBody?.messages) ? finalBody.messages : [];
  for (const callId of proof.settledCallIds) {
    const hit = messages.find((m) => m?.role === 'tool' && (m.toolCallId === callId || m.tool_call_id === callId));
    proof.visibleInFinalRequest.push({ callId, visible: Boolean(hit), role: hit?.role ?? null });
  }
  const allVisible = proof.settledCallIds.length > 0 && proof.visibleInFinalRequest.every((v) => v.visible);
  const fixtureArgSeen = [...calls.values()].some((call) => typeof call.arguments === 'string' && call.arguments.includes(path.basename(fixturePath)));
  proof.fixtureRead = fixtureArgSeen;
  proof.verdict = proof.roundTripped && allVisible ? 'settled-and-visible — any missing-result receipt here is a false alarm' : proof.roundTripped ? 'settled but final request lacks the result (real gap?)' : 'no settled round in session log';
  return proof;
}

export { messageTextOf, analyzeSessionLegality, settledCallIdsOf, visibleToolResultsIn, countRecoveryCalls, countGuardFallbackLines, analyzeRequests, analyzeArm };
