// evidence.mjs — 证据与断言：SSE 帧解析、会话/guard/NDJSON/网关留痕事实汇总（buildEvidence）与断言求值。
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe } from './runtime.mjs';
import { parseJsonLine } from './capture.mjs';
import { RECOVERY_CALL_PREFIX } from './constants.mjs';
import { messageTextOf } from './analysis.mjs';
// ---------------------------------------------------------------- 证据与断言

function pad3(n) {
  return String(n).padStart(3, '0');
}

function readTextSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function tailLines(text, n) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  return lines.slice(-n);
}

function splitSseFrames(rawText) {
  return String(rawText ?? '').split('\n\n').map((f) => f.trim()).filter((f) => f.length > 0);
}

function frameDataOf(frameText) {
  for (const line of String(frameText ?? '').split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') return { done: true };
    try {
      const obj = JSON.parse(payload);
      const choice = obj?.choices?.[0] ?? {};
      return { obj, delta: choice.delta ?? {}, finish: choice.finish_reason ?? null };
    } catch {
      return {};
    }
  }
  return {};
}

/** SSE 帧列表的形状信息：正文串、正文字符数、工具调用帧、finish、[DONE]。 */
function sseInfo(frames) {
  const info = { frameCount: frames.length, content: '', contentChars: 0, hasToolCalls: false, finish: null, hasDone: false };
  for (const f of frames) {
    const data = frameDataOf(f);
    if (data.done) {
      info.hasDone = true;
      continue;
    }
    const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
    if (text) {
      info.content += text;
      info.contentChars += text.length;
    }
    if (Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0) info.hasToolCalls = true;
    if (data.finish) info.finish = data.finish;
  }
  return info;
}

/** 交付/原始 SSE 文本里的工具调用清单：按 delta.index 装配 id/name/arguments。 */
function toolCallsOf(text) {
  const calls = new Map();
  for (const f of splitSseFrames(text)) {
    const data = frameDataOf(f);
    for (const tc of Array.isArray(data.delta?.tool_calls) ? data.delta.tool_calls : []) {
      const idx = typeof tc.index === 'number' ? tc.index : 0;
      const cur = calls.get(idx) ?? { id: null, name: null, args: '' };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name = tc.function.name;
      if (typeof tc.function?.arguments === 'string') cur.args += tc.function.arguments;
      calls.set(idx, cur);
    }
  }
  return [...calls.entries()].map(([index, c]) => ({ index, ...c }));
}

/** 会话记录事实：tool/call 与 tool/result 事件计数、非空结果数与总字符。 */
function sessionFacts(result) {
  const file = result.sessionLog?.copied;
  const facts = { sessionFile: file ?? null, sessionLogPresent: Boolean(result.sessionLog?.present), toolCallCount: 0, toolResultCount: 0, nonEmptyResults: 0, resultChars: 0, callsByName: {}, recoveryCallIds: [], assistantMessages: [] };
  if (!file || !fs.existsSync(file)) return facts;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (!event) continue;
    if (event.type === 'tool/call') {
      facts.toolCallCount += 1;
      const name = typeof event.data?.name === 'string' ? event.data.name : '(unknown)';
      facts.callsByName[name] = (facts.callsByName[name] ?? 0) + 1;
      if (typeof event.data?.callId === 'string' && event.data.callId.startsWith(RECOVERY_CALL_PREFIX)) facts.recoveryCallIds.push(event.data.callId);
    } else if (event.type === 'tool/result') {
      const message = event.data?.message;
      const text = messageTextOf(message);
      facts.toolResultCount += 1;
      facts.resultChars += text.length;
      if (text.trim().length > 0) facts.nonEmptyResults += 1;
    } else if (event.type === 'assistant/message') {
      const message = event.data?.message;
      const text = messageTextOf(message);
      const parts = Array.isArray(message?.content) ? message.content : [];
      const toolCallIds = parts.filter((part) => part?.type === 'tool-call').map((part) => part.id).filter(Boolean);
      // 形状证据：part 类型顺序（text 在前 = 原输出保留，tool-call 接在其后）
      // 与 text part 的原文拼接（用于和网关交付字节逐字符比对）。
      facts.assistantMessages.push({
        seq: typeof event.seq === 'number' ? event.seq : null,
        textChars: text.length,
        textHead: text.slice(0, 60),
        toolCallIds,
        partKinds: parts.map((part) => part?.type ?? '(unknown)'),
        textOfParts: parts.filter((part) => part?.type === 'text').map((part) => (typeof part?.text === 'string' ? part.text : '')).join(''),
        toolCalls: parts.filter((part) => part?.type === 'tool-call').map((part) => ({ id: part?.id ?? null, name: part?.name ?? null, args: typeof part?.arguments === 'string' ? part.arguments : null })),
      });
    }
  }
  return facts;
}

/** guard 操作者日志（logger-less 宿主的文件兜底，JSONL）事实。 */
function operatorLogFacts(result) {
  const file = result.guardLog?.copied;
  const facts = { present: Boolean(result.guardLog?.present), path: file ?? null, lines: 0, fallbackInjected: 0, budgetExhausted: 0, injectedCallIds: [], injectedReasons: [], other: [] };
  if (!file || !fs.existsSync(file)) return facts;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    facts.lines += 1;
    const rec = parseJsonLine(line);
    const message = typeof rec?.message === 'string' ? rec.message : line;
    if (message.includes('fallback: injected')) {
      facts.fallbackInjected += 1;
      const match = message.match(/tlg-continue-[\w-]+/);
      if (match) facts.injectedCallIds.push(match[0]);
      facts.injectedReasons.push(message.slice(0, 200));
    } else if (message.includes('fallback budget exhausted')) {
      facts.budgetExhausted += 1;
    } else {
      facts.other.push(message.slice(0, 120));
    }
  }
  return facts;
}

/**
 * 假模型请求记录事实（模型侧证据的采集点）：请求文件计数、agent 类请求
 * （tools 非空）计数与 agent 请求体——重试耗尽的「模型侧零 agent 请求」与
 * healthy 的「模型实际收到工具结果」都按这里的记录核对。
 */
function modelRequestFacts(result) {
  const dir = result.dirs.modelDir;
  const facts = { dir: dir ?? null, requestCount: 0, agentRequestCount: 0, agentBodies: [] };
  if (!dir || !fs.existsSync(dir)) return facts;
  const files = fs.readdirSync(dir).filter((f) => /^req-\d+-request\.json$/.test(f)).sort();
  for (const file of files) {
    const body = readJsonSafe(path.join(dir, file));
    if (!body) continue;
    facts.requestCount += 1;
    if (Array.isArray(body?.tools) && body.tools.length > 0) {
      facts.agentRequestCount += 1;
      facts.agentBodies.push(body);
    }
  }
  return facts;
}

/** 插件观测日志（五沉默分类 JSONL）事实。 */
function streamLogFacts(result) {
  const file = result.streamLog?.copied;
  const facts = { present: Boolean(result.streamLog?.present), classes: [], records: [] };
  if (!file || !fs.existsSync(file)) return facts;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const rec = parseJsonLine(line);
    if (!rec) continue;
    facts.records.push({ class: rec.class ?? null, finish: rec.finish ?? null, end: rec.end ?? null, turn: rec.turn ?? null, toolCallChunks: rec.toolCallChunks ?? null, textChunks: rec.textChunks ?? null });
    if (typeof rec.class === 'string') facts.classes.push(rec.class);
  }
  return facts;
}

/** headless NDJSON 事件事实：操作者可见信号的另一面（进程级）。 */
function eventsFacts(result) {
  const facts = { lines: 0, hasToolCallEvent: false, hasToolResultEvent: false, turnEndReason: null, finalReason: null, finalTextChars: 0, statusPhases: [], toolCallEvents: [] };
  const file = path.join(result.dirs.outDir, 'headless-events.jsonl');
  if (!fs.existsSync(file)) return facts;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (!event) continue;
    facts.lines += 1;
    if (event.type === 'tool_call') {
      facts.hasToolCallEvent = true;
      facts.toolCallEvents.push({ callId: typeof event.callId === 'string' ? event.callId : null, tool: typeof event.tool === 'string' ? event.tool : null });
    }
    if (event.type === 'tool_result') facts.hasToolResultEvent = true;
    if (event.type === 'status' && event.phase === 'turn_end') facts.turnEndReason = event.reason?.kind ?? null;
    if (event.type === 'final') {
      facts.finalReason = event.reason?.kind ?? null;
      facts.finalTextChars = typeof event.text === 'string' ? event.text.length : 0;
    }
  }
  return facts;
}

/** 网关两端留痕：每个 agent 请求/响应的 DSH 侧与模型侧字节与结构化 diff。 */
function gatewayEvidence(dir) {
  const index = [];
  const indexFile = path.join(dir, 'gw-requests.jsonl');
  if (fs.existsSync(indexFile)) {
    for (const line of fs.readFileSync(indexFile, 'utf8').split(/\r?\n/)) {
      const event = parseJsonLine(line);
      if (event) index.push(event);
    }
  }
  const agentResponses = [];
  for (const entry of index.filter((e) => e.kind === 'agent')) {
    const rawText = readTextSafe(path.join(dir, `gw-resp-${pad3(entry.n)}-model-raw.txt`));
    const outText = readTextSafe(path.join(dir, `gw-resp-${pad3(entry.n)}-dsh-out.txt`));
    agentResponses.push({
      n: entry.n,
      entry,
      rawText,
      outText,
      rawInfo: sseInfo(splitSseFrames(rawText)),
      outInfo: sseInfo(splitSseFrames(outText)),
      dshSent: readJsonSafe(path.join(dir, `gw-req-${pad3(entry.n)}-dsh-sent.json`)),
      forwarded: readJsonSafe(path.join(dir, `gw-req-${pad3(entry.n)}-forwarded.json`)),
      diff: readJsonSafe(path.join(dir, `gw-diff-${pad3(entry.n)}.json`)),
    });
  }
  return { dir, index, agentAttempts: index.filter((e) => e.kind === 'agent').length, agentResponses };
}

/** 三面证据汇总：model-visible（网关留痕）、session（DSH 记录）、operator。 */
function buildEvidence(result) {
  return {
    arm: result.arm,
    model: {
      dir: result.dirs.modelDir,
      requestCount: result.finalRequest?.count ?? 0,
      finalBody: result.finalRequest?.final?.body ?? null,
      ...modelRequestFacts(result),
    },
    gateway: result.gateway ? gatewayEvidence(result.gateway.dir) : null,
    session: sessionFacts(result),
    sessionLegal: result.sessionLegal ?? null,
    resume: result.resume ?? null,
    operator: {
      exitCode: result.headless.exitCode,
      timedOut: Boolean(result.headless.timedOut),
      completed: result.headless.completed,
      finalReason: result.headless.finalReason,
      answer: result.headless.answer,
      events: eventsFacts(result),
      stderrTail: tailLines(readTextSafe(path.join(result.dirs.outDir, 'headless-stderr.log')), 12),
      streamLog: streamLogFacts(result),
      guardLog: operatorLogFacts(result),
      installExitCode: result.install?.exitCode ?? null,
      receiptInFinalRequest: result.analysis?.receiptInFinalRequest ?? null,
    },
  };
}

/** 断言求值：check 抛错按失败计，绝不让断言异常冒泡成测试台崩溃。 */
function evaluateAssertions(scenarioCfg, ev) {
  if (!scenarioCfg.assertions) return null;
  return scenarioCfg.assertions.map((a) => {
    let check;
    try {
      check = a.check(ev);
    } catch (error) {
      check = { pass: false, observed: { assertionError: String(error?.message ?? error) } };
    }
    return { id: a.id, scope: a.scope, expect: a.expect, pass: check?.pass === true, observed: check?.observed ?? null };
  });
}

export { toolCallsOf, buildEvidence, evaluateAssertions };
