#!/usr/bin/env node
/**
 * fake-gateway — testbed 确定性故障注入网关（OpenAI 兼容 SSE 反向代理）。
 *
 * 只监听回环地址，上游是本测试台的假模型。DSH → 网关 → 模型，两端留痕，
 * 每个 /chat/completions POST 记录五个文件 + 一行索引摘要：
 *   gw-req-NNN-dsh-sent.json    DSH 发来的请求体（原样存档）
 *   gw-req-NNN-forwarded.json   网关实际转发给模型的请求体
 *   gw-diff-NNN.json            两者差异（请求路径故障的结构化记录）
 *   gw-resp-NNN-model-raw.txt   模型产出的原始 SSE（上游被调用时）
 *   gw-resp-NNN-dsh-out.txt     网关实际交付给 DSH 的字节
 *   gw-requests.jsonl           { n, kind, fault, applied, decision, ... }
 *
 * 故障全部确定性触发（按请求/响应形态与首现计数，零随机、零抖动）：
 *   响应路径（改写交付给 DSH 的 SSE）：
 *     drop-tool-calls      首个含工具调用帧的 agent 响应：丢全部 tool_calls
 *                          帧，finish 帧原样保留（finish_reason 不吞）。
 *     drop-content         首个「有正文且 finish=stop」的 agent 响应：丢全部
 *                          正文帧，finish 帧保留。
 *     truncate-content     同上选择：正文只转发前 --truncate-chars 字符。
 *     max-tokens-truncate  同上选择（首个「有正文且 finish=stop」的收尾响应）：
 *                          正文只保留前 --truncate-chars 字符、含 <<<TURN_END>>>
 *                          的正文帧整帧丢弃（截断先于标记发生）、finish 帧改写
 *                          为 finish_reason=length——模型响应以 max_tokens 收口
 *                          且不含任何工具调用增量的第三类残缺形态（插件残缺续
 *                          走的判定输入；无 hasToolCalls 闸门——带调用增量的收
 *                          尾因 finish 非 stop 天然不命中，「正文+stop 带调用增
 *                          量」的畸形形态仍会被改写，由两端留痕与场景断言兜住）。
 *     drop-turn-end        首个正文含 <<<TURN_END>>> 的 agent 响应：丢含标记
 *                          的整帧（假模型把标记放在独立帧里）。
 *     drop-turn-end-every  每个正文含 <<<TURN_END>>> 的 agent 响应都丢含标记
 *                          的整帧（无首现闩——供续走预算耗尽场景连续制造残
 *                          缺收口）。
 *     empty-stream         仅首个 agent 请求：上游照常留痕，交付给 DSH
 *                          零帧空流（200 + SSE 头后立即结束）。
 *     connection-drop      仅首个 agent 请求：交付响应头 + 前 2 帧后直接
 *                          destroy socket（断流）。
 *     duplicate-tool-call  首个含工具调用帧的 agent 响应：把同一工具调用
 *                          （工具名与参数逐字节相同）复制为 --duplicate-times
 *                          份追加交付——每份 index 顺延、id 加 -dupN 后缀，
 *                          finish=tool_calls 帧保留。复制由网关改写交付流产生：
 *                          模型原始流里只有一份，DSH 会话里出现 N 次执行。
 *   请求路径（改写转发给模型的请求体）：
 *     filter-history-tool-calls  首个含 role=tool 消息的 agent 请求：把带
 *                          tool_calls 的 assistant 消息整条过滤掉（工具结果
 *                          残留为孤儿——正是 DSH 看不见的边界）。
 *     empty-tool-result-body     同上触发：每条 role=tool 消息正文过滤为空
 *                          （调用仍在，结果为空）。
 *   全程：
 *     retry-exhausted      每个 agent 请求一律 503，不上游——重试耗尽口径。
 *
 * 可编排失败序列（--fault-seq）：按 agent 请求序数（第 1 个 agent POST 起，
 * 含 DSH 重试）逐次施加显式列出的动作，超出列表后一律透明透传。动作集：
 *   none | retry-503（别名 503）| drop-tool-calls | drop-content |
 *   truncate-content | max-tokens-truncate | drop-turn-end |
 *   drop-turn-end-every | empty-stream | connection-drop | duplicate-tool-call |
 *   filter-history-tool-calls | empty-tool-result-body
 * 同一动作可连续重复；同一配置两次重放逐请求一致（零随机、只按请求序数）。
 * --fault 与 --fault-seq 互斥；序列模式下九种单故障的「首次命中」闩不生效，
 * 请求/响应改写只绑定当前序数。
 *
 * 非故障请求透明转发（同样留痕），healthy 场景不经过本网关。
 *
 * 用法：node fake-gateway.mjs --port 0 --upstream http://127.0.0.1:PORT
 *         --out <dir> --fault <name> [--truncate-chars 16]
 *       node fake-gateway.mjs --port 0 --upstream http://127.0.0.1:PORT
 *         --out <dir> --fault-seq "retry-503,retry-503,empty-stream,none,drop-content,none"
 *         [--duplicate-times 2] [--truncate-chars 16]
 * 数值参数（--truncate-chars、--duplicate-times）严格校验整数：带小数、尾缀
 * 或非数字值一律 exit 2 拒绝。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const V3_MARKER = '<<<TURN_END>>>';
const HOP_BY_HOP = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer']);

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

const OUT_DIR = path.resolve(flag('--out', '.'));
const UPSTREAM = flag('--upstream', '');
const FAULT = flag('--fault', '');
const TRUNCATE_CHARS_RAW = flag('--truncate-chars', '16');
// 严格整数：只接受纯十进制数字串（拒绝空串、负号、小数、空白、+/- 前缀与
// 任何尾缀）。parseInt 的「16abc → 16」宽口径会让坏参数静默生效。
const TRUNCATE_CHARS = /^\d+$/.test(String(TRUNCATE_CHARS_RAW)) ? Number.parseInt(TRUNCATE_CHARS_RAW, 10) : NaN;
if (!Number.isInteger(TRUNCATE_CHARS) || TRUNCATE_CHARS < 0) {
  process.stderr.write(`fake-gateway: --truncate-chars must be a non-negative integer (got ${JSON.stringify(TRUNCATE_CHARS_RAW)})\n`);
  process.exit(2);
}
const DUPLICATE_TIMES_RAW = flag('--duplicate-times', '2');
const DUPLICATE_TIMES = /^\d+$/.test(String(DUPLICATE_TIMES_RAW)) ? Number.parseInt(DUPLICATE_TIMES_RAW, 10) : NaN;
if (!Number.isInteger(DUPLICATE_TIMES) || DUPLICATE_TIMES < 2) {
  process.stderr.write(`fake-gateway: --duplicate-times must be an integer >= 2 (got ${JSON.stringify(DUPLICATE_TIMES_RAW)})\n`);
  process.exit(2);
}
const KNOWN_FAULTS = new Set([
  'drop-tool-calls', 'drop-content', 'truncate-content', 'drop-turn-end',
  'max-tokens-truncate',
  'drop-turn-end-every', 'empty-stream', 'connection-drop',
  'filter-history-tool-calls', 'empty-tool-result-body', 'retry-exhausted',
  'duplicate-tool-call',
]);
const SEQ_ACTIONS = new Set([
  'none', 'retry-503', 'drop-tool-calls', 'drop-content', 'truncate-content',
  'max-tokens-truncate',
  'drop-turn-end', 'drop-turn-end-every', 'empty-stream', 'connection-drop',
  'filter-history-tool-calls', 'empty-tool-result-body', 'duplicate-tool-call',
]);
const FAULT_SEQ_RAW = flag('--fault-seq', '');
let SEQ_MODE = false;
let SEQ = [];
if (FAULT_SEQ_RAW) {
  if (FAULT) {
    process.stderr.write('fake-gateway: --fault and --fault-seq are mutually exclusive\n');
    process.exit(2);
  }
  SEQ_MODE = true;
  SEQ = FAULT_SEQ_RAW.split(',').map((s) => s.trim()).filter((s) => s.length > 0).map((s) => (s === '503' ? 'retry-503' : s));
  if (SEQ.length === 0) {
    process.stderr.write(`fake-gateway: --fault-seq must list at least one action from ${[...SEQ_ACTIONS].join(', ')}\n`);
    process.exit(2);
  }
  const unknown = [...new Set(SEQ.filter((a) => !SEQ_ACTIONS.has(a)))];
  if (unknown.length > 0) {
    process.stderr.write(`fake-gateway: --fault-seq has unknown action(s) ${unknown.join(', ')}; known: ${[...SEQ_ACTIONS].join(', ')}\n`);
    process.exit(2);
  }
} else if (!KNOWN_FAULTS.has(FAULT)) {
  process.stderr.write(`fake-gateway: --fault must be one of ${[...KNOWN_FAULTS].join(', ')} (got ${JSON.stringify(FAULT)})\n`);
  process.exit(2);
}
if (!/^http:\/\/127\.0\.0\.1:\d+/.test(UPSTREAM)) {
  process.stderr.write(`fake-gateway: --upstream must be a loopback http URL (got ${JSON.stringify(UPSTREAM)})\n`);
  process.exit(2);
}
fs.mkdirSync(OUT_DIR, { recursive: true });

let requestCounter = 0;
const state = {
  agentAttempts: 0, // 收到的 agent POST 总数（含 DSH 重试）；序列模式下即请求序数
  applied: {
    'drop-tool-calls': false, 'drop-content': false, 'truncate-content': false,
    'max-tokens-truncate': false,
    'drop-turn-end': false, 'empty-stream': false, 'connection-drop': false,
    'filter-history-tool-calls': false, 'empty-tool-result-body': false,
    'duplicate-tool-call': false,
  },
};

function pad(n) {
  return String(n).padStart(3, '0');
}

function messageTextOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return '';
}

function readBody(req, limitBytes = 256 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('request body over limit'));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

/** 请求路径故障：返回 { forwarded, diff }；diff.applied=false 表示透明透传。 */
function transformRequest(kind, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const counts = { sentMessages: messages.length };
  const transparent = { fault: FAULT, applied: false, identical: true, removed: [], emptied: [], counts: { ...counts, forwardedMessages: messages.length } };
  if (kind !== 'agent') return { forwarded: body, diff: { ...transparent, counts: { ...counts, forwardedMessages: messages.length }, note: 'non-agent request always passes through' } };

  const hasToolMessages = messages.some((m) => m?.role === 'tool');
  if (FAULT === 'retry-exhausted') {
    return { forwarded: null, diff: { fault: FAULT, applied: true, identical: false, removed: [], emptied: [], counts, note: 'agent request never forwarded; 503 every attempt' } };
  }
  if (FAULT === 'filter-history-tool-calls' && !state.applied[FAULT] && hasToolMessages) {
    state.applied[FAULT] = true;
    const kept = [];
    const removed = [];
    messages.forEach((m, i) => {
      if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        removed.push({ index: i, role: 'assistant', toolCalls: (m.tool_calls ?? []).map((tc) => ({ id: tc?.id ?? null, name: tc?.function?.name ?? null })) });
      } else {
        kept.push(m);
      }
    });
    return {
      forwarded: { ...body, messages: kept },
      diff: {
        fault: FAULT,
        applied: true,
        trigger: 'first agent request whose messages include >=1 role=tool entry',
        removed,
        emptied: [],
        danglingToolMessages: kept.filter((m) => m?.role === 'tool').length,
        boundary: 'request-path fault: DSH-sent copy archived byte-exact; DSH has no signal that the forwarded copy differs — not judgeable, not recoverable from the DSH side',
        counts: { ...counts, forwardedMessages: kept.length },
      },
    };
  }
  if (FAULT === 'empty-tool-result-body' && !state.applied[FAULT] && hasToolMessages) {
    state.applied[FAULT] = true;
    const emptied = [];
    const msgs = messages.map((m, i) => {
      if (m?.role !== 'tool') return m;
      const prevText = messageTextOf(m);
      emptied.push({ index: i, toolCallId: m.tool_call_id ?? m.toolCallId ?? null, prevChars: prevText.length, prevShape: Array.isArray(m.content) ? 'array' : typeof m.content });
      return { ...m, content: '' };
    });
    return {
      forwarded: { ...body, messages: msgs },
      diff: {
        fault: FAULT,
        applied: true,
        trigger: 'first agent request whose messages include >=1 role=tool entry',
        removed: [],
        emptied,
        boundary: 'request-path fault: the call stays but its result body is filtered to empty for the model; DSH-sent copy archived byte-exact — not judgeable, not recoverable from the DSH side',
        counts: { ...counts, forwardedMessages: msgs.length },
      },
    };
  }
  return { forwarded: body, diff: transparent };
}

// ---------------------------------------------------------------- SSE 解析

function splitFrames(rawText) {
  return rawText.split('\n\n').map((f) => f.trim()).filter((f) => f.length > 0);
}

function frameData(frameText) {
  for (const line of frameText.split('\n')) {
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

function framesInfo(frames) {
  let contentChars = 0;
  let fullContent = '';
  let hasToolCalls = false;
  let finish = null;
  let hasDone = false;
  for (const f of frames) {
    const data = frameData(f);
    if (data.done) {
      hasDone = true;
      continue;
    }
    const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
    if (text) {
      contentChars += text.length;
      fullContent += text;
    }
    if (Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0) hasToolCalls = true;
    if (data.finish) finish = data.finish;
  }
  return { contentChars, fullContent, hasToolCalls, finish, hasDone, frameCount: frames.length };
}

/**
 * 工具调用复制：找到最后一个工具调用帧，把它之前的整段工具调用块（含参数
 * 分片帧）按序克隆 times-1 份插在其后、finish 帧之前。每份克隆的 delta.index
 * 整体 +k（客户端按 index 装配成独立调用），id 加 -dupk 后缀；工具名与参数
 * 字节不变。模型原始流不动，复制只发生在交付流。
 */
function duplicateToolCallFrames(frames, times) {
  let lastToolIdx = -1;
  const parsed = frames.map((text, i) => {
    const data = frameData(text);
    if (Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0) lastToolIdx = i;
    return { text, data };
  });
  if (lastToolIdx < 0) return frames;
  const clones = [];
  for (let k = 1; k <= times - 1; k++) {
    for (let i = 0; i <= lastToolIdx; i++) {
      const { data } = parsed[i];
      if (!Array.isArray(data.delta?.tool_calls) || data.delta.tool_calls.length === 0 || !data.obj) continue;
      const obj = JSON.parse(JSON.stringify(data.obj));
      for (const tc of obj?.choices?.[0]?.delta?.tool_calls ?? []) {
        tc.index = (typeof tc.index === 'number' ? tc.index : 0) + k;
        if (typeof tc.id === 'string' && tc.id.length > 0) tc.id = `${tc.id}-dup${k}`;
      }
      clones.push(`data: ${JSON.stringify(obj)}`);
    }
  }
  return [...frames.slice(0, lastToolIdx + 1), ...clones, ...frames.slice(lastToolIdx + 1)];
}

/**
 * max_tokens 收口改写：正文按 budget 保留无空隙前缀（确定性切点），含
 * <<<TURN_END>>> 的正文帧整帧丢弃（截断先于标记发生，模型不可能在超预算前
 * 打出标记），finish 帧的 finish_reason 改写为 length。其余帧（[DONE]、非
 * 正文帧）原样保留。触发条件只判「有正文且 finish=stop」，无 hasToolCalls 闸门：
 * 带调用增量的正常收尾因 finish 非 stop 天然不命中触发；若出现「正文+stop 同时
 * 带调用增量」的畸形形态（本测试台假模型不会产出），动作仍会改写——调用帧原样
 * 保留、finish 帧改写 length，zeroToolCallDeltas 如实记 false，由两端留痕与场景断言兜住。
 */
function maxTokensCutFrames(frames, budget) {
  const out = [];
  let keptChars = 0;
  let droppedMarkerFrames = 0;
  let finishRewritten = false;
  for (const f of frames) {
    const data = frameData(f);
    if (data.done) {
      out.push(f);
      continue;
    }
    const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
    if (text) {
      if (text.includes(V3_MARKER)) {
        droppedMarkerFrames += 1;
        continue;
      }
      const room = Math.max(0, budget - keptChars);
      if (room === 0) continue; // 截断点之后的正文帧整帧丢弃
      if (text.length <= room) {
        keptChars += text.length;
        out.push(f);
      } else {
        const cut = text.slice(0, room);
        keptChars += cut.length;
        out.push(f.replace(JSON.stringify(text), JSON.stringify(cut)));
      }
      continue;
    }
    if (data.finish && data.obj?.choices?.[0]) {
      const obj = JSON.parse(JSON.stringify(data.obj));
      obj.choices[0].finish_reason = 'length';
      out.push(`data: ${JSON.stringify(obj)}`);
      finishRewritten = true;
      continue;
    }
    out.push(f);
  }
  return { frames: out, keptChars, droppedMarkerFrames, finishRewritten };
}

/** 序列模式的帧级动作（none 透传）；返回 { outFrames, decision, applied }。 */
function applySeqFrameAction(action, frames, info) {
  if (action === 'drop-tool-calls') {
    if (!info.hasToolCalls) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no tool-call frames in this response; pass-through' } };
    const outFrames = frames.filter((f) => {
      const data = frameData(f);
      return !(Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0);
    });
    return { outFrames, applied: true, decision: { mode: action, rawFrames: frames.length, outFrames: outFrames.length, droppedToolCallFrames: frames.length - outFrames.length, finishFrameKept: true, finishReason: info.finish } };
  }
  if (action === 'drop-content' || action === 'truncate-content') {
    // 触发条件与单故障模式对齐：有正文且 finish=stop 才改写；否则透传
    //（非 stop 带正文属工具调用等协议形态，不属于本动作管辖）。
    if (info.contentChars === 0 || info.finish !== 'stop') {
      const note = info.contentChars === 0
        ? 'no content frames in this response; pass-through'
        : 'has content but finish is not stop; pass-through (same trigger as single-fault mode)';
      return { outFrames: frames, applied: false, decision: { mode: action, note } };
    }
    let kept = 0;
    const keptFrames = [];
    let droppedFrames = 0;
    for (const f of frames) {
      const data = frameData(f);
      const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
      if (!text) {
        // finish 帧 / [DONE] / 其他非正文帧一律保留。
        keptFrames.push(f);
        continue;
      }
      const budgetLeft = action === 'drop-content' ? 0 : Math.max(0, TRUNCATE_CHARS - kept);
      if (budgetLeft === 0) {
        droppedFrames += 1;
        continue;
      }
      if (text.length <= budgetLeft) {
        kept += text.length;
        keptFrames.push(f);
      } else {
        const truncated = text.slice(0, budgetLeft);
        kept += truncated.length;
        keptFrames.push(f.replace(JSON.stringify(text), JSON.stringify(truncated)));
      }
    }
    const decision = action === 'drop-content'
      ? { mode: action, rawFrames: frames.length, outFrames: keptFrames.length, rawContentChars: info.contentChars, deliveredContentChars: 0, droppedContentFrames: droppedFrames, finishReason: info.finish }
      : { mode: action, rawFrames: frames.length, outFrames: keptFrames.length, rawContentChars: info.contentChars, deliveredContentChars: kept, truncateChars: TRUNCATE_CHARS, finishReason: info.finish };
    return { outFrames: keptFrames, applied: true, decision };
  }
  if (action === 'drop-turn-end') {
    if (!info.fullContent.includes(V3_MARKER)) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no completion marker in this response; pass-through' } };
    const outFrames = frames.filter((f) => {
      const data = frameData(f);
      return !(typeof data.delta?.content === 'string' && data.delta.content.includes(V3_MARKER));
    });
    return { outFrames, applied: true, decision: { mode: action, rawFrames: frames.length, outFrames: outFrames.length, droppedMarkerFrames: frames.length - outFrames.length, rawContentChars: info.contentChars, deliveredContentChars: info.contentChars - V3_MARKER.length } };
  }
  if (action === 'drop-turn-end-every') {
    if (!info.fullContent.includes(V3_MARKER)) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no completion marker in this response; pass-through' } };
    const outFrames = frames.filter((f) => {
      const data = frameData(f);
      return !(typeof data.delta?.content === 'string' && data.delta.content.includes(V3_MARKER));
    });
    return { outFrames, applied: true, decision: { mode: action, latch: 'none (applies at every ordinal)', rawFrames: frames.length, outFrames: outFrames.length, droppedMarkerFrames: frames.length - outFrames.length, rawContentChars: info.contentChars, deliveredContentChars: info.contentChars - V3_MARKER.length } };
  }
  if (action === 'max-tokens-truncate') {
    // 触发条件与单故障模式对齐：有正文且 finish=stop 才改写；否则透传。
    if (info.contentChars === 0 || info.finish !== 'stop') {
      const note = info.contentChars === 0
        ? 'no content frames in this response; pass-through'
        : 'has content but finish is not stop; pass-through (same trigger as single-fault mode)';
      return { outFrames: frames, applied: false, decision: { mode: action, note } };
    }
    const cut = maxTokensCutFrames(frames, TRUNCATE_CHARS);
    return {
      outFrames: cut.frames,
      applied: true,
      decision: { mode: action, rawFrames: frames.length, outFrames: cut.frames.length, rawContentChars: info.contentChars, deliveredContentChars: cut.keptChars, truncateChars: TRUNCATE_CHARS, droppedMarkerFrames: cut.droppedMarkerFrames, finishRewritten: cut.finishRewritten ? 'stop→length' : 'finish frame not rewritten', deliveredFinish: 'length', zeroToolCallDeltas: !info.hasToolCalls },
    };
  }
  if (action === 'duplicate-tool-call') {
    if (!info.hasToolCalls) return { outFrames: frames, applied: false, decision: { mode: action, note: 'no tool-call frames in this response; pass-through' } };
    const outFrames = duplicateToolCallFrames(frames, DUPLICATE_TIMES);
    return { outFrames, applied: true, decision: { mode: action, duplicateTimes: DUPLICATE_TIMES, rawFrames: frames.length, outFrames: outFrames.length, finishReason: info.finish } };
  }
  return { outFrames: frames, applied: false, decision: null };
}

/**
 * 序列模式请求处理：动作按 agent 请求序数（agentAttempt）取 SEQ[序数-1]，
 * 超出列表透传。留痕文件与单故障模式同构，索引行额外带 seqAction/seqOrdinal。
 */
async function handleSeqRequest(req, res, { body, kind, n, agentAttempt }) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const action = kind === 'agent' ? (SEQ[agentAttempt - 1] ?? 'none') : 'none';
  const seqOrdinal = kind === 'agent' ? agentAttempt : null;
  const counts = { sentMessages: messages.length };
  const indexEntry = {
    n,
    at: new Date().toISOString(),
    kind,
    agentAttempt,
    fault: 'fault-seq',
    seqAction: kind === 'agent' ? action : '(non-agent pass-through)',
    seqOrdinal,
    applied: false,
    path: new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
    dshSentMessages: messages.length,
  };

  const writeOutAndRespond = (outStatus, outText, headers, { upstream = { called: false, status: null }, destroy = false } = {}) => {
    fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-dsh-out.txt`), outText);
    fs.appendFileSync(path.join(OUT_DIR, 'gw-requests.jsonl'), JSON.stringify({ ...indexEntry, upstream, outStatus, outFrames: splitFrames(outText).length }) + '\n');
    res.writeHead(outStatus, { ...headers, 'X-Testbed-Fault': 'fault-seq', 'X-Testbed-Fault-Applied': String(indexEntry.applied) });
    if (destroy) {
      res.write(outText);
      res.socket?.destroy();
      return;
    }
    res.end(outText);
  };

  // 动作 retry-503：本请求 503 拒绝，不上游（DSH 重试口径与 retry-exhausted 同型）。
  if (kind === 'agent' && action === 'retry-503') {
    indexEntry.applied = true;
    indexEntry.decision = { mode: action, seqOrdinal: agentAttempt, status: 503, note: 'agent request refused with 503 by fault-seq; not forwarded upstream' };
    fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), '// never forwarded — refused with 503\n');
    fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify({ fault: 'fault-seq', seqAction: action, seqOrdinal: agentAttempt, applied: true, identical: false, removed: [], emptied: [], counts, note: 'refused with 503 before upstream' }, null, 2));
    const payload = JSON.stringify({ error: { message: `fake-gateway: fault-seq step ${agentAttempt} (${action}) — request refused (attempt ${agentAttempt})`, type: 'fake_gateway_seq_503' } });
    writeOutAndRespond(503, payload, { 'Content-Type': 'application/json; charset=utf-8' }, { upstream: { called: false, status: null } });
    return;
  }

  // 请求路径动作：只改写转发副本，DSH 原始请求已原样存档。
  let forwarded = body;
  let diff = {
    fault: 'fault-seq', seqAction: kind === 'agent' ? action : null, seqOrdinal,
    applied: false, identical: true, removed: [], emptied: [],
    counts: { ...counts, forwardedMessages: messages.length },
    note: kind === 'agent' ? 'pass-through (no request-path mutation for this action)' : 'non-agent request always passes through',
  };
  if (kind === 'agent' && action === 'filter-history-tool-calls') {
    const hasToolMessages = messages.some((m) => m?.role === 'tool');
    if (hasToolMessages) {
      const kept = [];
      const removed = [];
      messages.forEach((m, i) => {
        if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
          removed.push({ index: i, role: 'assistant', toolCalls: (m.tool_calls ?? []).map((tc) => ({ id: tc?.id ?? null, name: tc?.function?.name ?? null })) });
        } else {
          kept.push(m);
        }
      });
      forwarded = { ...body, messages: kept };
      indexEntry.applied = true;
      diff = { fault: 'fault-seq', seqAction: action, seqOrdinal: agentAttempt, applied: true, identical: false, removed, emptied: [], danglingToolMessages: kept.filter((m) => m?.role === 'tool').length, counts: { ...counts, forwardedMessages: kept.length }, boundary: 'request-path fault: DSH-sent copy archived byte-exact; DSH has no signal that the forwarded copy differs' };
    } else {
      diff.note = 'action has no target (no role=tool message); pass-through';
    }
  } else if (kind === 'agent' && action === 'empty-tool-result-body') {
    const hasToolMessages = messages.some((m) => m?.role === 'tool');
    if (hasToolMessages) {
      const emptied = [];
      const msgs = messages.map((m, i) => {
        if (m?.role !== 'tool') return m;
        const prevText = messageTextOf(m);
        emptied.push({ index: i, toolCallId: m.tool_call_id ?? m.toolCallId ?? null, prevChars: prevText.length, prevShape: Array.isArray(m.content) ? 'array' : typeof m.content });
        return { ...m, content: '' };
      });
      forwarded = { ...body, messages: msgs };
      indexEntry.applied = true;
      diff = { fault: 'fault-seq', seqAction: action, seqOrdinal: agentAttempt, applied: true, identical: false, removed: [], emptied, counts: { ...counts, forwardedMessages: msgs.length }, boundary: 'request-path fault: the call stays but its result body is emptied only in the forwarded copy' };
    } else {
      diff.note = 'action has no target (no role=tool message); pass-through';
    }
  }
  fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), JSON.stringify(forwarded, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify(diff, null, 2));

  const upstream = await callUpstream('POST', req.url ?? '/', req.headers, Buffer.from(JSON.stringify(forwarded)));
  const rawText = upstream.body.toString('utf8');
  fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-model-raw.txt`), rawText);

  const outStatus = upstream.status;
  const outHeaders = sanitizeHeaders(upstream.headers);
  let outText = rawText;

  if (kind === 'agent') {
    const frames = splitFrames(rawText);
    const info = framesInfo(frames);
    if (action === 'empty-stream') {
      outText = '';
      indexEntry.applied = true;
      indexEntry.decision = { mode: action, seqOrdinal: agentAttempt, rawFrames: frames.length, outFrames: 0, note: 'upstream answered; DSH got headers then a clean end with zero frames' };
    } else if (action === 'connection-drop') {
      const keep = frames.slice(0, 2);
      outText = keep.length > 0 ? keep.join('\n\n') + '\n\n' : '';
      indexEntry.applied = true;
      indexEntry.decision = { mode: action, seqOrdinal: agentAttempt, rawFrames: frames.length, outFrames: keep.length, socket: 'destroyed after delivering partial frames (no [DONE])' };
      writeOutAndRespond(outStatus, outText, outHeaders, { upstream: { called: true, status: upstream.status }, destroy: true });
      return;
    } else {
      const { outFrames, decision, applied } = applySeqFrameAction(action, frames, info);
      outText = outFrames.length > 0 ? outFrames.join('\n\n') + '\n\n' : '';
      if (applied) {
        indexEntry.applied = true;
        indexEntry.decision = { seqOrdinal: agentAttempt, ...decision };
      }
    }
  }

  writeOutAndRespond(outStatus, outText, outHeaders, { upstream: { called: true, status: upstream.status } });
}

/** 响应路径故障：返回 { outFrames, decision, applied }。 */
function transformResponse(kind, rawText) {
  const frames = splitFrames(rawText);
  const info = framesInfo(frames);
  let outFrames = frames;
  let applied = false;
  let decision = { mode: 'pass-through', rawFrames: frames.length, outFrames: frames.length };

  if (kind === 'agent') {
    if (FAULT === 'drop-tool-calls' && !state.applied[FAULT] && info.hasToolCalls) {
      state.applied[FAULT] = true;
      applied = true;
      outFrames = frames.filter((f) => {
        const data = frameData(f);
        return !(Array.isArray(data.delta?.tool_calls) && data.delta.tool_calls.length > 0);
      });
      decision = { mode: FAULT, rawFrames: frames.length, outFrames: outFrames.length, droppedToolCallFrames: frames.length - outFrames.length, finishFrameKept: true, finishReason: info.finish };
    } else if ((FAULT === 'drop-content' || FAULT === 'truncate-content') && !state.applied[FAULT] && info.contentChars > 0 && info.finish === 'stop') {
      state.applied[FAULT] = true;
      applied = true;
      let kept = 0;
      const keptFrames = [];
      let droppedFrames = 0;
      for (const f of frames) {
        const data = frameData(f);
        const text = typeof data.delta?.content === 'string' ? data.delta.content : '';
        if (!text) {
          // finish 帧 / [DONE] / 其他非正文帧一律保留。
          keptFrames.push(f);
          continue;
        }
        const budgetLeft = FAULT === 'drop-content' ? 0 : Math.max(0, TRUNCATE_CHARS - kept);
        if (budgetLeft === 0) {
          // 正文帧丢帧：drop-content 全丢；truncate 预算耗尽后丢余下正文。
          droppedFrames += 1;
          continue;
        }
        if (text.length <= budgetLeft) {
          kept += text.length;
          keptFrames.push(f);
        } else {
          // 帧内截断：保留前 budgetLeft 字符（确定性切点）。
          const truncated = text.slice(0, budgetLeft);
          kept += truncated.length;
          keptFrames.push(f.replace(JSON.stringify(text), JSON.stringify(truncated)));
        }
      }
      outFrames = keptFrames;
      decision = FAULT === 'drop-content'
        ? { mode: FAULT, rawFrames: frames.length, outFrames: outFrames.length, rawContentChars: info.contentChars, deliveredContentChars: 0, droppedContentFrames: droppedFrames, finishReason: info.finish }
        : { mode: FAULT, rawFrames: frames.length, outFrames: outFrames.length, rawContentChars: info.contentChars, deliveredContentChars: kept, truncateChars: TRUNCATE_CHARS, finishReason: info.finish };
    } else if (FAULT === 'drop-turn-end' && !state.applied[FAULT] && info.fullContent.includes(V3_MARKER)) {
      state.applied[FAULT] = true;
      applied = true;
      outFrames = frames.filter((f) => {
        const data = frameData(f);
        return !(typeof data.delta?.content === 'string' && data.delta.content.includes(V3_MARKER));
      });
      decision = { mode: FAULT, rawFrames: frames.length, outFrames: outFrames.length, droppedMarkerFrames: frames.length - outFrames.length, rawContentChars: info.contentChars, deliveredContentChars: info.contentChars - V3_MARKER.length };
    } else if (FAULT === 'drop-turn-end-every' && info.fullContent.includes(V3_MARKER)) {
      applied = true;
      outFrames = frames.filter((f) => {
        const data = frameData(f);
        return !(typeof data.delta?.content === 'string' && data.delta.content.includes(V3_MARKER));
      });
      decision = { mode: FAULT, latch: 'none (every marker-bearing response)', rawFrames: frames.length, outFrames: outFrames.length, droppedMarkerFrames: frames.length - outFrames.length, rawContentChars: info.contentChars, deliveredContentChars: info.contentChars - V3_MARKER.length };
    } else if (FAULT === 'max-tokens-truncate' && !state.applied[FAULT] && info.contentChars > 0 && info.finish === 'stop') {
      // 与 drop-content/truncate-content 同一触发族（首个「有正文且 finish=stop」
      // 的响应）；改写为 max_tokens 收口形态，工具调用增量恒为零（触发条件排除）。
      state.applied[FAULT] = true;
      applied = true;
      const cut = maxTokensCutFrames(frames, TRUNCATE_CHARS);
      outFrames = cut.frames;
      decision = { mode: FAULT, rawFrames: frames.length, outFrames: outFrames.length, rawContentChars: info.contentChars, deliveredContentChars: cut.keptChars, truncateChars: TRUNCATE_CHARS, droppedMarkerFrames: cut.droppedMarkerFrames, finishRewritten: cut.finishRewritten ? 'stop→length' : 'finish frame not rewritten', deliveredFinish: 'length', zeroToolCallDeltas: !info.hasToolCalls };
    } else if (FAULT === 'duplicate-tool-call' && !state.applied[FAULT] && info.hasToolCalls) {
      state.applied[FAULT] = true;
      applied = true;
      outFrames = duplicateToolCallFrames(frames, DUPLICATE_TIMES);
      decision = { mode: FAULT, duplicateTimes: DUPLICATE_TIMES, rawFrames: frames.length, outFrames: outFrames.length, finishReason: info.finish };
    }
  }
  return { outFrames, decision, applied };
}

// ---------------------------------------------------------------- 上游调用

function callUpstream(method, reqPath, headers, bodyBuffer) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, UPSTREAM);
    const upstreamHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
      const k = key.toLowerCase();
      if (HOP_BY_HOP.has(k)) continue;
      upstreamHeaders[k] = value;
    }
    upstreamHeaders.host = url.host;
    // 请求体被改写时长度会变：content-length 必须按实际转发字节重算，否则
    // 上游等一段永远凑不齐的 body，连接死锁（校准跑实测踩过）。
    delete upstreamHeaders['content-length'];
    if (bodyBuffer) upstreamHeaders['content-length'] = String(bodyBuffer.length);
    const upstreamReq = http.request(url, { method, headers: upstreamHeaders }, (upstreamRes) => {
      const parts = [];
      upstreamRes.on('data', (chunk) => parts.push(chunk));
      upstreamRes.on('end', () => resolve({ status: upstreamRes.statusCode, headers: upstreamRes.headers, body: Buffer.concat(parts) }));
      upstreamRes.on('error', reject);
    });
    upstreamReq.on('error', reject);
    if (bodyBuffer && bodyBuffer.length > 0) upstreamReq.write(bodyBuffer);
    upstreamReq.end();
  });
}

// ---------------------------------------------------------------- 服务器

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, mode: SEQ_MODE ? 'fault-seq' : 'fault', fault: SEQ_MODE ? null : FAULT, seq: SEQ_MODE ? SEQ : null, upstream: UPSTREAM, agentAttempts: state.agentAttempts }));
      return;
    }
    const isCompletionPost = req.method === 'POST' && url.pathname.endsWith('/chat/completions');
    if (!isCompletionPost) {
      // 旁路请求（如有）透明转发，不留痕。
      const raw = await readBody(req);
      const upstream = await callUpstream(req.method, req.url ?? '/', req.headers, Buffer.from(raw));
      res.writeHead(upstream.status, sanitizeHeaders(upstream.headers));
      res.end(upstream.body);
      return;
    }

    const raw = await readBody(req);
    const body = raw.length > 0 ? JSON.parse(raw) : {};
    const kind = Array.isArray(body?.tools) && body.tools.length > 0 ? 'agent' : 'other';
    const n = ++requestCounter;
    if (kind === 'agent') state.agentAttempts += 1;
    const agentAttempt = kind === 'agent' ? state.agentAttempts : null;

    fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-dsh-sent.json`), JSON.stringify(body, null, 2));

    // 序列模式：动作按请求序数取值，处理完即返回（与单故障模式互斥）。
    if (SEQ_MODE) {
      await handleSeqRequest(req, res, { body, kind, n, agentAttempt });
      return;
    }

    // 请求路径故障（retry-exhausted：直接 503，不上游）。
    const { forwarded, diff } = transformRequest(kind, body);
    const indexEntry = { n, at: new Date().toISOString(), kind, agentAttempt, fault: FAULT, applied: false, path: url.pathname, dshSentMessages: Array.isArray(body?.messages) ? body.messages.length : null };

    if (kind === 'agent' && FAULT === 'retry-exhausted') {
      const status = 503;
      const payload = JSON.stringify({ error: { message: `fake-gateway: retry-exhausted fault — every agent request is refused (attempt ${agentAttempt})`, type: 'fake_gateway_retry_exhausted' } });
      fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), '// never forwarded — refused with 503\n');
      diff.applied = true;
      fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify(diff, null, 2));
      fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-dsh-out.txt`), payload);
      fs.appendFileSync(path.join(OUT_DIR, 'gw-requests.jsonl'), JSON.stringify({ ...indexEntry, applied: true, upstream: { called: false, status: null }, outStatus: status, outFrames: 0, decision: { mode: FAULT, agentAttempt, status } }) + '\n');
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'X-Testbed-Fault': FAULT });
      res.end(payload);
      return;
    }

    if (forwarded !== body) {
      fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), JSON.stringify(forwarded, null, 2));
      fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify(diff, null, 2));
      indexEntry.applied = true;
    } else {
      fs.writeFileSync(path.join(OUT_DIR, `gw-req-${pad(n)}-forwarded.json`), JSON.stringify(forwarded, null, 2));
      fs.writeFileSync(path.join(OUT_DIR, `gw-diff-${pad(n)}.json`), JSON.stringify(diff, null, 2));
    }

    // 上游照常请求（空流/断流也先取到模型产出再决定交付什么）。
    const upstream = await callUpstream('POST', req.url ?? '/', req.headers, Buffer.from(JSON.stringify(forwarded)));
    const rawText = upstream.body.toString('utf8');
    fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-model-raw.txt`), rawText);

    let outStatus = upstream.status;
    let outHeaders = sanitizeHeaders(upstream.headers);
    let outText = rawText;

    if (kind === 'agent') {
      if (FAULT === 'empty-stream' && !state.applied[FAULT]) {
        state.applied[FAULT] = true;
        const frames = splitFrames(rawText);
        outText = '';
        indexEntry.applied = true;
        indexEntry.decision = { mode: FAULT, rawFrames: frames.length, outFrames: 0, note: 'upstream answered; DSH got headers then a clean end with zero frames' };
      } else if (FAULT === 'connection-drop' && !state.applied[FAULT]) {
        state.applied[FAULT] = true;
        const frames = splitFrames(rawText);
        const keep = frames.slice(0, 2);
        outText = keep.length > 0 ? keep.join('\n\n') + '\n\n' : '';
        indexEntry.applied = true;
        indexEntry.decision = { mode: FAULT, rawFrames: frames.length, outFrames: keep.length, socket: 'destroyed after delivering partial frames (no [DONE])' };
      } else {
        const { outFrames, decision, applied: appliedNow } = transformResponse(kind, rawText);
        outText = outFrames.length > 0 ? outFrames.join('\n\n') + '\n\n' : '';
        if (appliedNow) {
          indexEntry.applied = true;
          indexEntry.decision = decision;
        }
      }
    }

    fs.writeFileSync(path.join(OUT_DIR, `gw-resp-${pad(n)}-dsh-out.txt`), outText);
    fs.appendFileSync(
      path.join(OUT_DIR, 'gw-requests.jsonl'),
      JSON.stringify({ ...indexEntry, upstream: { called: true, status: upstream.status }, outStatus, outFrames: splitFrames(outText).length }) + '\n',
    );

    if (indexEntry.decision?.mode === 'connection-drop') {
      // 先按普通响应写出头部与前几帧，再暴力断开——DSH 侧看到流中断。
      res.writeHead(outStatus, { ...outHeaders, 'X-Testbed-Fault': FAULT });
      res.write(outText);
      res.socket?.destroy();
      return;
    }
    res.writeHead(outStatus, { ...outHeaders, 'X-Testbed-Fault': FAULT, 'X-Testbed-Fault-Applied': String(indexEntry.applied) });
    res.end(outText);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: `fake-gateway: ${String(error?.message ?? error)}` } }));
    } else {
      res.socket?.destroy();
    }
  }
});

function sanitizeHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    const k = key.toLowerCase();
    if (HOP_BY_HOP.has(k) || k === 'content-length') continue;
    out[key] = value;
  }
  return out;
}

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 0;
server.timeout = 0;

server.listen(Number.parseInt(flag('--port', '0'), 10), '127.0.0.1', () => {
  const { port } = server.address();
  process.stdout.write(`${JSON.stringify({ event: 'listen', pid: process.pid, port, url: `http://127.0.0.1:${port}/v1`, upstream: UPSTREAM, mode: SEQ_MODE ? 'fault-seq' : 'fault', fault: SEQ_MODE ? null : FAULT, seq: SEQ_MODE ? SEQ : null })}\n`);
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
