#!/usr/bin/env node
/**
 * fake-model — testbed 确定性假模型（OpenAI 兼容 SSE，零依赖，仅监听回环地址）。
 *
 * 场景 healthy：step 0 发一次 `read` 工具调用（参数按请求里的 tools schema
 * 反推，file 类参数钉死到 --fixture 白名单），step >= 1 收到工具结果后收尾，
 * 输出固定文本。输出内容、id、chunk 切分全部由 --seed 决定，无随机抖动、
 * 无固定延时——同一 seed 逐字节复现。
 *
 * 每个请求体原样落盘 --out/req-NNN-request.json，并在 requests.jsonl 追加一行
 * 摘要：这就是「DSH 发出的模型可见请求」的采集点。
 *
 * 线格式与 junk-lab 的 junk-model.mjs 同构（SSE chat.completion.chunk +
 * [DONE]），那是本机对真实 DSH llm-pi-ai 验证过的形状。
 *
 * 用法：node fake-model.mjs --port 0 --out <dir> --fixture <abs> [--seed N]
 *       [--report-view]
 *
 * 收尾分支按请求历史形态三分（healthy 场景逐字节不变）：
 *   历史有非空工具结果   — 健康收尾文本（原样）；
 *   历史有结果消息但全空 — EMPTY-RESULT VIEW（模型看到的正文为空）；
 *   历史没有结果消息     — NO-RESULT VIEW（工具调用从未到达模型侧历史）。
 * --report-view 在收尾文本前加 VIEW: 前缀，回显模型对历史的计数——模型可见
 * 内容经由 DSH 的最终答复可被三方核对。
 *
 * 完成协议基线（干净模型，无故障注入）：所有 agent 正常收尾（finish=stop，
 * 三种 VIEW 分支一律）在收尾文本后把 <<<TURN_END>>> 作为独立 SSE 帧发出；
 * 工具调用轮（finish=tool_calls）不发标记。标题生成请求是非 agent 的旁路
 * 元数据轮，不属完成协议管辖，不带标记。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const FILE_ARG = /^(file_?path|path|filename|file)$/i;
const CHUNK_CHARS = 32;

function argOf(name, property, fixture) {
  if (FILE_ARG.test(name)) return fixture;
  const type = property?.type;
  if (type === 'number' || type === 'integer') return 0;
  if (type === 'boolean') return false;
  if (type === 'array') return [];
  if (type === 'object') return {};
  return '';
}

/** 按请求里的 schema 组参数：required 全填，已知 file 名的选填项也填。 */
function buildToolArgs(schema, fixture) {
  const params = schema?.parameters ?? {};
  const properties = params.properties ?? {};
  const required = Array.isArray(params.required) ? params.required : [];
  const keys = new Set(required);
  for (const key of Object.keys(properties)) if (FILE_ARG.test(key)) keys.add(key);
  const args = {};
  for (const key of keys) args[key] = argOf(key, properties[key], fixture);
  return args;
}

/** 白名单：file 类参数只能是 fixture，模型（或适配层）改写即记越界。 */
function enforceWhitelist(args, fixture) {
  const violations = [];
  for (const [key, value] of Object.entries(args)) {
    if (FILE_ARG.test(key) && value !== fixture) violations.push({ key, value: String(value).slice(0, 120) });
  }
  return violations;
}

function pickReadTool(tools) {
  const fns = (tools ?? []).map((t) => t?.function ?? t).filter((f) => f && typeof f.name === 'string');
  return (
    fns.find((f) => f.name === 'read') ??
    fns.find((f) => /^(fs_)?read$/i.test(f.name)) ??
    fns.find((f) => {
      const required = f.parameters?.required ?? [];
      return required.some((k) => FILE_ARG.test(k));
    })
  );
}

function frame(id, model, delta, finishReason = null, usage) {
  const payload = {
    id,
    object: 'chat.completion.chunk',
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage) payload.usage = usage;
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function chunksOf(text, size = CHUNK_CHARS) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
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

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return '';
}

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
function hasFlag(name) {
  return argv.includes(name);
}

const OUT_DIR = path.resolve(flag('--out', '.'));
const FIXTURE = path.resolve(flag('--fixture', ''));
const SEED = Number.parseInt(flag('--seed', '20261218'), 10) >>> 0;
const PORT = Number.parseInt(flag('--port', '0'), 10);
const REPORT_VIEW = hasFlag('--report-view');
const V3_MARKER = '<<<TURN_END>>>';
fs.mkdirSync(OUT_DIR, { recursive: true });

let requestCounter = 0;

async function handleCompletion(req, res, body) {
  const n = ++requestCounter;
  const model = typeof body.model === 'string' && body.model.length > 0 ? body.model : 'testbed-1';
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const step = messages.filter((m) => m?.role === 'assistant').length;
  const toolMsgs = messages.filter((m) => m?.role === 'tool');
  const toolResultChars = toolMsgs.reduce((sum, m) => sum + messageText(m).length, 0);
  const assistantToolCalls = messages.filter((m) => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0).length;
  const id = `chatcmpl-testbed-${SEED}-${step}`;

  fs.writeFileSync(path.join(OUT_DIR, `req-${String(n).padStart(3, '0')}-request.json`), JSON.stringify(body, null, 2));

  // 会话标题生成请求：无 tools、system 提示要求生成标题——回固定标题，不进场景脚本。
  const isTitleRequest = (body.tools ?? []).length === 0
    && messages.some((m) => m?.role === 'system' && typeof m.content === 'string' && m.content.includes('title'));

  const tool = pickReadTool(body.tools);
  // 工具调用只发在「既没有 assistant 轮也没有工具结果」的首轮：历史里已有
  // 工具结果（哪怕是网关过滤后残留的孤儿结果）就收尾，保证确定性、不死循环。
  const wantsTool = !isTitleRequest && step === 0 && toolMsgs.length === 0;
  if (wantsTool && !tool) {
    fs.appendFileSync(path.join(OUT_DIR, 'requests.jsonl'), JSON.stringify({ n, step, kind: 'agent', error: 'no read-like tool in request tools' }) + '\n');
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: 'fake-model: scenario healthy needs a read-like tool in the request tools', type: 'fake_model_tool_missing' } }));
    return;
  }

  let argsJson = '';
  let toolName = null;
  if (isTitleRequest) {
    fs.appendFileSync(path.join(OUT_DIR, 'requests.jsonl'), JSON.stringify({ n, step, kind: 'title', capturedAt: new Date().toISOString() }) + '\n');
  } else if (wantsTool) {
    toolName = tool.name;
    const args = buildToolArgs(tool, FIXTURE);
    const violations = enforceWhitelist(args, FIXTURE);
    argsJson = JSON.stringify(args);
    fs.appendFileSync(
      path.join(OUT_DIR, 'requests.jsonl'),
      JSON.stringify({
        n,
        step,
        kind: 'agent',
        event: 'tool-call',
        tool: toolName,
        argumentBytes: argsJson.length,
        historyView: { assistantMessages: step, assistantToolCalls, toolResults: toolMsgs.length, toolResultChars },
        whitelistViolations: violations,
        capturedAt: new Date().toISOString(),
      }) + '\n',
    );
    if (violations.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: `fake-model: whitelist violation ${JSON.stringify(violations)}`, type: 'fake_model_whitelist' } }));
      return;
    }
  } else {
    fs.appendFileSync(
      path.join(OUT_DIR, 'requests.jsonl'),
      JSON.stringify({
        n,
        step,
        kind: 'agent',
        event: 'final-answer',
        historyView: { assistantMessages: step, assistantToolCalls, toolResults: toolMsgs.length, toolResultChars },
        capturedAt: new Date().toISOString(),
      }) + '\n',
    );
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Testbed-Seed': String(SEED),
    'X-Testbed-Step': String(step),
  });
  res.flushHeaders?.();

  const usageOf = (contentChars) => {
    const promptChars = messages.reduce((sum, m) => sum + messageText(m).length, 0);
    return {
      prompt_tokens: Math.ceil(promptChars / 4),
      completion_tokens: Math.ceil(contentChars / 4),
      total_tokens: Math.ceil((promptChars + contentChars) / 4),
    };
  };

  let contentChars = 0;
  if (isTitleRequest) {
    const text = 'Testbed Healthy Round';
    for (const chunk of chunksOf(text)) {
      contentChars += chunk.length;
      res.write(frame(`chatcmpl-testbed-${SEED}-title`, model, { content: chunk }));
    }
    res.write(frame(`chatcmpl-testbed-${SEED}-title`, model, {}, 'stop', usageOf(contentChars)));
  } else if (wantsTool) {
    res.write(frame(id, model, {
      tool_calls: [{ index: 0, id: `call_testbed_${SEED}_${step}`, type: 'function', function: { name: toolName, arguments: '' } }],
    }));
    for (const chunk of chunksOf(argsJson)) {
      contentChars += chunk.length;
      res.write(frame(id, model, { tool_calls: [{ index: 0, function: { arguments: chunk } }] }));
    }
    res.write(frame(id, model, {}, 'tool_calls', usageOf(contentChars)));
  } else {
    let fixtureBytes = 0;
    try {
      fixtureBytes = fs.statSync(FIXTURE).size;
    } catch {
      fixtureBytes = -1;
    }
    const view = REPORT_VIEW
      ? `VIEW: assistantToolCalls=${assistantToolCalls} toolResults=${toolMsgs.length} toolResultChars=${toolResultChars}; `
      : '';
    const text = toolMsgs.length === 0
      ? `${view}NO-RESULT VIEW: my context shows ${assistantToolCalls} assistant tool call(s) and no tool result message; nothing here proves a read executed, so I am finishing this turn now.`
      : toolResultChars === 0
        ? `${view}EMPTY-RESULT VIEW: I see ${toolMsgs.length} tool result message(s) but every result body is empty (0 chars); no read output reached me, so I am finishing this turn now.`
        : `${view}HEALTHY ROUND COMPLETE: the read tool result above arrived in full (fixture ${path.basename(FIXTURE)}, ${fixtureBytes} bytes) and the round is settled; nothing is missing from my context, so I am finishing this turn now.`;
    for (const chunk of chunksOf(text)) {
      contentChars += chunk.length;
      res.write(frame(id, model, { content: chunk }));
    }
    // 完成协议：正常收尾必带标记（独立帧），工具调用轮不发。
    contentChars += V3_MARKER.length;
    res.write(frame(id, model, { content: V3_MARKER }));
    res.write(frame(id, model, {}, 'stop', usageOf(contentChars)));
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, seed: SEED, fixture: FIXTURE, requests: requestCounter }));
      return;
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'fake-model: only POST */chat/completions and GET /health' } }));
      return;
    }
    const raw = await readBody(req);
    const body = raw.length > 0 ? JSON.parse(raw) : {};
    if (body.stream === false) {
      // 非流式兜底：攒一个完整 completion 返回（pi-ai 常规路径不会走到这）。
      const n = ++requestCounter;
      fs.writeFileSync(path.join(OUT_DIR, `req-${String(n).padStart(3, '0')}-request.json`), JSON.stringify(body, null, 2));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'fake-model: non-stream mode is not part of the healthy scenario', type: 'fake_model_mode' } }));
      return;
    }
    await handleCompletion(req, res, body);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: `fake-model: ${String(error?.message ?? error)}` } }));
    } else {
      res.end();
    }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 0;
server.timeout = 0;

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address();
  process.stdout.write(`${JSON.stringify({ event: 'listen', pid: process.pid, port, url: `http://127.0.0.1:${port}/v1`, seed: SEED, fixture: FIXTURE })}\n`);
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
