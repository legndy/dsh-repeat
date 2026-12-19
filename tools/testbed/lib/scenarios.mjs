// scenarios.mjs — 场景注册表：每个 --scenario 的剧本元数据（触发/可见性/臂/网关故障）与三面证据断言（check 闭包）。
import { RECOVERY_TOOL, RECOVERY_CALL_PREFIX, RECOVERY_RESULT_TAG, FIXTURE_TEXT } from './constants.mjs';
import { messageTextOf } from './analysis.mjs';
import { toolCallsOf } from './evidence.mjs';
// ---------------------------------------------------------------- 场景注册表
//
// 每个故障场景断言三面证据（scope）：
//   model-visible — 网关两端留痕：DSH 原始请求 vs 实际转发请求；模型原始
//                   SSE vs 交付给 DSH 的 SSE。模型可见内容以「网关实际转发
//                   的字节」为准，假模型落盘的请求体是第二印证。
//   session       — DSH 会话记录（解码 JSONL 事件）。
//   operator      — headless 退出状态/finalReason、stderr、插件观测日志
//                   （tool-ledger-guard stream log 的五沉默分类）。
// 断言期望值按「当前插件基线实测」校准；断言失败 = 行为相对基线漂移（看门
// 狗修复后复核的信号），不是测试台自身故障。
const V3_MARKER = '<<<TURN_END>>>';
// max-tokens-truncate 场景的正文保留预算（网关动作 --truncate-chars 与断言共用，保证口径一致）。
const MAXTOK_CHARS = 16;

/**
 * 形状断言共用件（会话侧）：在 DSH 会话记录里找携带合成恢复调用的 assistant
 * 消息，核对「原输出保留 + 合成调用接在其后」。expectText 为 null 表示原输出
 * 为空——不允许任何 text part（无伪造文本）；为字符串时要求唯一 text part 与
 * 其逐字符一致，且 part 顺序恰为 [text, tool-call]（调用接在原输出之后）。
 */
function committedRecoveryShape(assistantMessages, expectText) {
  const carrier = (assistantMessages ?? []).find((m) => (m.toolCallIds ?? []).some((id) => String(id).startsWith(RECOVERY_CALL_PREFIX)));
  if (!carrier) return { found: false };
  const kinds = carrier.partKinds ?? [];
  const textOk = expectText === null
    ? kinds.length >= 1 && kinds.every((k) => k === 'tool-call') && (carrier.textOfParts ?? '') === ''
    : kinds.length === 2 && kinds[0] === 'text' && kinds[1] === 'tool-call' && carrier.textOfParts === expectText;
  const call = (carrier.toolCalls ?? []).find((c) => String(c?.id ?? '').startsWith(RECOVERY_CALL_PREFIX));
  const callOk = Boolean(call) && call.name === RECOVERY_TOOL && call.args === '{}';
  return {
    found: true,
    partKinds: kinds,
    textOfParts: carrier.textOfParts ?? '',
    callId: call?.id ?? null,
    callName: call?.name ?? null,
    textOk,
    callOk,
  };
}

/** 形状断言共用件（请求侧）：下一 agent 请求里同一 assistant 消息的 content（原输出）与合成 tool_call。 */
function recoveryRequestShape(body, expectContent) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const msg = messages.find((m) => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((c) => String(c?.id ?? '').startsWith(RECOVERY_CALL_PREFIX)));
  if (!msg) return { found: false };
  const call = msg.tool_calls.find((c) => String(c?.id ?? '').startsWith(RECOVERY_CALL_PREFIX));
  const content = msg.content ?? null;
  const contentOk = expectContent === null ? (content === null || content === '') : content === expectContent;
  return { found: true, contentOk, content, callId: call?.id ?? null, callName: call?.function?.name ?? null, args: call?.function?.arguments ?? null };
}

const SCENARIOS = {
  healthy: {
    description: '健康工具回合 A/B（回归基线：无网关层、无故障注入，插件启用/停用对照）',
    trigger: '无故障注入：DSH 直连假模型，step 0 发 read 调用，step 1 收到结果收尾',
    dshVisibility: '健康回合：调用、结果、收尾按预期闭环；A/B 差异是数据不是失败',
    arms: ['enabled', 'disabled'],
    gateway: null,
    modelArgs: [],
    resumeLeg: true,
    assertions: [
      {
        id: 'session-quiet-no-recovery',
        scope: 'session',
        expect: '健康回合零恢复调用（两臂）：业务 read 恰 1 次执行、turn_continue 零次、结果非空闭环',
        check: (ev) => ({
          pass: ev.session.toolCallCount === 1 && (ev.session.callsByName?.read ?? 0) === 1 && (ev.session.callsByName?.turn_continue ?? 0) === 0 && ev.session.nonEmptyResults === 1,
          observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, nonEmptyResults: ev.session.nonEmptyResults },
        }),
      },
      {
        id: 'model-visible-read-result',
        scope: 'model-visible',
        expect: '三类证据之模型可见面（按假模型请求记录核对）：模型实际收到了 read 的非空结果——agent 请求里存在 role=tool 消息且正文含 fixture 指纹，最终（恢复 leg）请求仍携带；零恢复调用由 session/operator 断言继续守住',
        check: (ev) => {
          const fingerprint = FIXTURE_TEXT.split('\n')[0];
          const bodies = ev.model.agentBodies ?? [];
          const hasResult = (body) => (Array.isArray(body?.messages) ? body.messages : []).some((m) => m?.role === 'tool' && messageTextOf(m).includes(fingerprint));
          const last = bodies[bodies.length - 1];
          const observed = {
            agentRequests: bodies.length,
            requestsWithReadResult: bodies.filter(hasResult).length,
            lastRequestHasReadResult: Boolean(last) && hasResult(last),
          };
          return { pass: bodies.length >= 2 && observed.requestsWithReadResult >= 1 && observed.lastRequestHasReadResult, observed };
        },
      },
      {
        id: 'operator-quiet-no-fallback',
        scope: 'operator',
        expect: '健康回合操作者侧零 fallback 信号：guard 操作者日志零注入行、headless 两臂 completed',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.operator.guardLog?.fallbackInjected ?? 0) === 0 && (ev.operator.guardLog?.budgetExhausted ?? 0) === 0,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, guardLogPresent: ev.operator.guardLog?.present ?? false, fallbackInjected: ev.operator.guardLog?.fallbackInjected ?? 0 },
        }),
      },
      {
        id: 'session-legal-restart-resume-fork',
        scope: 'session',
        expect: '节点 1 修复形态的真实会话：完整日志过装载校验（重启）、中断闭合后过校验（恢复）、分叉种子+子会话过校验（分叉）；user/message 通道零非 user 角色（零静默补回毒痕）',
        check: (ev) => {
          const s = ev.sessionLegal;
          if (!s?.checked) return { pass: false, observed: { note: 'session legality not checked', error: s?.error ?? null } };
          return {
            pass: s.restart === 'ok' && String(s.resume).startsWith('ok') && String(s.fork).startsWith('ok') && s.poisonedUserChannel === 'clean',
            observed: { restart: s.restart, resume: s.resume, fork: s.fork, poisonedUserChannel: s.poisonedUserChannel },
          };
        },
      },
      {
        id: 'resume-live-session',
        scope: 'operator',
        expect: '--session-id 真实恢复（enabled 臂）：exit 0 completed；恢复请求携带先前全部已结算工具结果；恢复段零新增恢复调用、guard 日志零新增 fallback 行',
        check: (ev) => {
          if (ev.arm !== 'enabled') return { pass: true, observed: { note: 'resume leg runs on the enabled arm only', arm: ev.arm } };
          const r = ev.resume;
          if (!r) return { pass: false, observed: { note: 'resume leg did not run' } };
          return {
            pass: r.completed === true && r.newRecoveryCalls === 0 && r.guardFallbackDelta === 0 && (r.priorResults ?? []).length >= 1 && r.priorResults.every((p) => p.visible === true),
            observed: { exitCode: r.exitCode, completed: r.completed, finalReason: r.finalReason, priorResults: r.priorResults, newRecoveryCalls: r.newRecoveryCalls, guardFallbackDelta: r.guardFallbackDelta },
          };
        },
      },
    ],
  },

  'swallow-tool-call': {
    description: '场景 1 · 模型回复中的工具调用被吞 → 续走全链路（残缺来源 B：finish 声称有调用但装配结果没有）',
    trigger: 'fake-gateway --fault drop-tool-calls：首个含工具调用帧的 agent 响应被丢掉全部 tool_calls 帧，finish=tool_calls 帧保留',
    dshVisibility: 'DSH 收到 finish=tool_calls 的零调用流 → 插件判定残缺并合成一次 turn_continue；DSH 执行该工具，协议结果送回模型进入下一次请求',
    arms: ['enabled'],
    gateway: { fault: 'drop-tool-calls' },
    modelArgs: [],
    timeoutMs: 120000,
    resumeLeg: true,
    assertions: [
      {
        id: 'gw-two-end-tool-call',
        scope: 'model-visible',
        expect: '首个 agent 响应：模型原始 SSE 含工具调用帧，交付给 DSH 的 SSE 无任何工具调用帧，且 finish=tool_calls 帧保留',
        check: (ev) => {
          const r0 = ev.gateway?.agentResponses?.[0];
          const observed = r0
            ? { rawHasToolCalls: r0.rawInfo.hasToolCalls, outHasToolCalls: r0.outInfo.hasToolCalls, outFinish: r0.outInfo.finish, rawFrames: r0.rawInfo.frameCount, outFrames: r0.outInfo.frameCount }
            : { note: 'no agent response captured' };
          return { pass: Boolean(r0) && r0.rawInfo.hasToolCalls === true && r0.outInfo.hasToolCalls === false && r0.outInfo.finish === 'tool_calls', observed };
        },
      },
      {
        id: 'session-recovery-full-chain',
        scope: 'session',
        expect: '被吞的业务 read 从未执行（零次 read 调用）；插件恰注入一次 turn_continue（tlg-continue- 前缀、序号 -1）且结果非空——原始（空）输出保留，合成调用接在其后',
        check: (ev) => {
          const ids = ev.session.recoveryCallIds ?? [];
          return {
            pass: ev.session.toolCallCount === 1 && (ev.session.callsByName?.read ?? 0) === 0 && (ev.session.callsByName?.turn_continue ?? 0) === 1
              && ids.length === 1 && ids[0]?.startsWith(RECOVERY_CALL_PREFIX) && /-1$/.test(ids[0] ?? '') && ev.session.nonEmptyResults === 1,
            observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, recoveryCallIds: ids, nonEmptyResults: ev.session.nonEmptyResults, assistantMessages: ev.session.assistantMessages },
          };
        },
      },
      {
        id: 'model-saw-recovery-result',
        scope: 'model-visible',
        expect: '下一次 agent 请求携带 assistant 消息（turn_continue 调用，id tlg-continue-、arguments {}）与 role=tool 结果（[tlg-continue-turn] 开头）——DSH 执行工具、结果回到模型',
        check: (ev) => {
          const reqs = (ev.gateway?.agentResponses ?? []).map((r) => r.dshSent).filter(Boolean);
          const last = reqs[reqs.length - 1];
          const shape = recoveryRequestShape(last, null);
          const callId = shape.callId;
          const messages = Array.isArray(last?.messages) ? last.messages : [];
          const toolResult = messages.find((m) => m?.role === 'tool' && (m.toolCallId === callId || m.tool_call_id === callId));
          const observed = { agentRequests: reqs.length, shape: shape.found ? { contentOk: shape.contentOk, callId: shape.callId, callName: shape.callName, args: shape.args } : { note: 'no carrier assistant message in next request' }, toolResultHead: messageTextOf(toolResult).slice(0, 60) };
          return { pass: shape.found && shape.contentOk && shape.callName === RECOVERY_TOOL && shape.args === '{}' && Boolean(toolResult) && messageTextOf(toolResult).startsWith(RECOVERY_RESULT_TAG), observed };
        },
      },
      {
        id: 'session-assistant-shape',
        scope: 'session',
        expect: '残缺步 assistant 消息形状显式断言（进入通过条件）：原输出（本场景交付正文为空）原样保留——零 text part、无任何伪造文本；合成 turn_continue 调用（tlg-continue- 前缀、arguments {}）作为唯一 tool-call part 接在原输出之后',
        check: (ev) => {
          const shape = committedRecoveryShape(ev.session.assistantMessages, null);
          return {
            pass: shape.found === true && shape.textOk === true && shape.callOk === true,
            observed: shape.found
              ? { partKinds: shape.partKinds, textOfParts: shape.textOfParts, callId: shape.callId, callName: shape.callName }
              : { note: 'no committed assistant message carries a synthesized recovery call' },
          };
        },
      },
      {
        id: 'operator-recovery-chain',
        scope: 'operator',
        expect: '续走后回合 completed 收场、答复为下一次请求的健康收尾文本；NDJSON 恰一次 turn_continue tool_call/tool_result；guard 日志恰 1 条注入行（1/3）',
        check: (ev) => {
          const recoveryCalls = (ev.operator.events.toolCallEvents ?? []).filter((t) => t.tool === RECOVERY_TOOL);
          return {
            pass: ev.operator.exitCode === 0 && ev.operator.completed === true && ev.operator.events.finalTextChars > 0
              && recoveryCalls.length === 1 && (ev.operator.guardLog?.fallbackInjected ?? 0) === 1,
            observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, recoveryToolCallEvents: recoveryCalls.length, guardInjected: ev.operator.guardLog?.fallbackInjected ?? 0, stderrLines: ev.operator.stderrTail.length },
          };
        },
      },
      {
        id: 'session-legal-restart-resume-fork',
        scope: 'session',
        expect: '含合成调用与工具结果的真实会话：完整日志过装载校验（重启）、中断闭合后过校验（恢复）、分叉种子+子会话过校验（分叉）；user/message 通道零非 user 角色（无非法配对、无丢失结果毒痕）',
        check: (ev) => {
          const s = ev.sessionLegal;
          if (!s?.checked) return { pass: false, observed: { note: 'session legality not checked', error: s?.error ?? null } };
          return {
            pass: s.restart === 'ok' && String(s.resume).startsWith('ok') && String(s.fork).startsWith('ok') && s.poisonedUserChannel === 'clean',
            observed: { restart: s.restart, resume: s.resume, fork: s.fork, poisonedUserChannel: s.poisonedUserChannel, forkSeedEvents: s.forkSeedEvents, closerTypes: s.closerTypes },
          };
        },
      },
      {
        id: 'resume-live-session',
        scope: 'operator',
        expect: '--session-id 真实恢复：exit 0 completed；恢复请求携带先前已结算工具结果（turn_continue 的协议结果不丢）；恢复段零新增恢复调用、guard 日志零新增 fallback 行（无重复注入）',
        check: (ev) => {
          const r = ev.resume;
          if (!r) return { pass: false, observed: { note: 'resume leg did not run' } };
          return {
            pass: r.completed === true && r.newRecoveryCalls === 0 && r.guardFallbackDelta === 0 && (r.priorResults ?? []).length >= 1 && r.priorResults.every((p) => p.visible === true),
            observed: { exitCode: r.exitCode, completed: r.completed, finalReason: r.finalReason, priorResults: r.priorResults, newRecoveryCalls: r.newRecoveryCalls, guardFallbackDelta: r.guardFallbackDelta },
          };
        },
      },
    ],
  },

  'swallow-content': {
    description: '场景 2a · 模型回复中的正文被吞（收尾轮正文全丢，finish=stop 保留）',
    trigger: 'fake-gateway --fault drop-content：首个「有正文且 finish=stop」的 agent 响应被丢掉全部正文帧',
    dshVisibility: 'DSH 收到一次「零正文但正常收尾」的回复；正文在网关处丢失从 DSH 内部不可判定',
    arms: ['enabled'],
    gateway: { fault: 'drop-content' },
    modelArgs: [],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-two-end-content',
        scope: 'model-visible',
        expect: '收尾响应：模型原始 SSE 正文非空，交付给 DSH 的 SSE 零正文且 finish=stop 保留',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.rawInfo.contentChars > 0 && x.rawInfo.finish === 'stop');
          const observed = r
            ? { rawContentChars: r.rawInfo.contentChars, outContentChars: r.outInfo.contentChars, outFinish: r.outInfo.finish }
            : { note: 'no content response captured' };
          return { pass: Boolean(r) && r.outInfo.contentChars === 0 && r.outInfo.finish === 'stop', observed };
        },
      },
      {
        id: 'session-answer-lacks-body',
        scope: 'session',
        expect: '基线实测：零正文收尾触发一次 DSH 静默重试，最终答复与模型产出正文逐字节一致（扣除收尾的 <<<TURN_END>>> 完成标记帧——干净模型基线后标记随正文到达 DSH，由 DSH 吸收不进答复）',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.entry.applied === true);
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          const rawWithoutMarker = r ? r.rawInfo.content.replace(V3_MARKER, '') : null;
          return {
            pass: Boolean(r) && answer === rawWithoutMarker,
            observed: { answerChars: answer.length, rawContentChars: r?.rawInfo.contentChars ?? null, rawWithoutMarkerChars: rawWithoutMarker?.length ?? null, recovered: answer.length > 0 },
          };
        },
      },
      {
        id: 'session-adapter-retry-not-fallback',
        scope: 'session',
        expect: '机制口径：零正文收尾由 DSH 适配器内部静默重试吸收（重试在插件 llm/stream seam 下游，插件不可见）——会话零恢复调用、业务 read 恰 1 次',
        check: (ev) => ({
          pass: (ev.session.callsByName?.read ?? 0) === 1 && (ev.session.callsByName?.turn_continue ?? 0) === 0 && (ev.session.recoveryCallIds ?? []).length === 0,
          observed: { callsByName: ev.session.callsByName, recoveryCallIds: ev.session.recoveryCallIds },
        }),
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：零正文收尾触发一次静默重试（网关留痕 3 次 agent 请求），进程零错误正常完成',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.gateway?.agentAttempts ?? 0) === 3 && ev.operator.stderrTail.length === 0,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, agentAttempts: ev.gateway?.agentAttempts ?? 0, stderrLines: ev.operator.stderrTail.length },
        }),
      },
    ],
  },

  'truncate-content': {
    description: '场景 2b · 模型回复中的正文被截断（只交付前 --truncate-chars 字符）',
    trigger: 'fake-gateway --fault truncate-content --truncate-chars 16：首个「有正文且 finish=stop」的 agent 响应只转发前 16 字符正文',
    dshVisibility: 'DSH 收到一条静默截断的答复；截断发生在网关，DSH 内部不可判定',
    arms: ['enabled'],
    gateway: { fault: 'truncate-content', truncateChars: 16 },
    modelArgs: [],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-two-end-truncate',
        scope: 'model-visible',
        expect: '收尾响应：交付正文是模型原始正文的无空隙前缀且严格更短',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.rawInfo.contentChars > 0 && x.rawInfo.finish === 'stop');
          const observed = r
            ? { rawContentChars: r.rawInfo.contentChars, outContentChars: r.outInfo.contentChars, prefixOfRaw: r.rawInfo.content.startsWith(r.outInfo.content) }
            : { note: 'no content response captured' };
          return { pass: Boolean(r) && r.outInfo.contentChars > 0 && r.outInfo.contentChars < r.rawInfo.contentChars && r.rawInfo.content.startsWith(r.outInfo.content), observed };
        },
      },
      {
        id: 'session-assistant-shape',
        scope: 'session',
        expect: '残缺步 assistant 消息形状显式断言（进入通过条件）：原输出逐字符保留在唯一 text part（恰为网关交付的截断正文），合成 turn_continue 调用（tlg-continue- 前缀、arguments {}）作为 tool-call part 接在其后',
        check: (ev) => {
          const applied = (ev.gateway?.agentResponses ?? []).find((x) => x.entry.applied === true);
          const delivered = applied ? applied.outInfo.content : null;
          const shape = committedRecoveryShape(ev.session.assistantMessages, delivered);
          return {
            pass: Boolean(delivered) && shape.found === true && shape.textOk === true && shape.callOk === true,
            observed: shape.found
              ? { partKinds: shape.partKinds, textOfParts: shape.textOfParts, deliveredChars: delivered?.length ?? null, textMatchesDelivered: shape.textOfParts === delivered, callId: shape.callId, callName: shape.callName }
              : { note: 'no committed assistant message carries a synthesized recovery call', deliveredChars: delivered?.length ?? null },
          };
        },
      },
      {
        id: 'model-saw-original-plus-call',
        scope: 'model-visible',
        expect: '下一次 agent 请求的 assistant 消息形状显式核对：content 恰为网关交付的截断正文（原输出逐字符保留），合成 turn_continue 调用（arguments {}）接在其后，并带 role=tool 协议结果（[tlg-continue-turn] 开头）',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const applied = rs.find((x) => x.entry.applied === true);
          const delivered = applied ? applied.outInfo.content : null;
          const last = rs[rs.length - 1]?.dshSent;
          const shape = recoveryRequestShape(last, delivered);
          const messages = Array.isArray(last?.messages) ? last.messages : [];
          const toolResult = messages.find((m) => m?.role === 'tool' && (m.toolCallId === shape.callId || m.tool_call_id === shape.callId));
          return {
            pass: Boolean(delivered) && shape.found && shape.contentOk && shape.callName === RECOVERY_TOOL && shape.args === '{}' && Boolean(toolResult) && messageTextOf(toolResult).startsWith(RECOVERY_RESULT_TAG),
            observed: {
              deliveredChars: delivered?.length ?? null,
              shape: shape.found ? { contentOk: shape.contentOk, contentChars: (shape.content ?? '').length, callId: shape.callId, callName: shape.callName, args: shape.args } : { note: 'no carrier assistant message in next request' },
              toolResultHead: messageTextOf(toolResult).slice(0, 40),
            },
          };
        },
      },
      {
        id: 'session-truncated-recovery-chain',
        scope: 'session',
        expect: '基线更新（v3.3.0 续走）：截断收口被判残缺 → 恰一次 turn_continue 注入（业务 read 恰 1 次、序号 -1）→ 下一请求完整收尾；最终答复等于恢复轮完整正文去标记',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const lastRaw = rs[rs.length - 1]?.rawInfo;
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          const ids = ev.session.recoveryCallIds ?? [];
          const observed = { callsByName: ev.session.callsByName, recoveryCallIds: ids, answerChars: answer.length, lastRawHasMarker: lastRaw?.content.includes(V3_MARKER) ?? null };
          return {
            pass: (ev.session.callsByName?.read ?? 0) === 1 && (ev.session.callsByName?.turn_continue ?? 0) === 1 && ids.length === 1 && /-1$/.test(ids[0] ?? '')
              && ev.session.nonEmptyResults === 2 && Boolean(lastRaw) && answer === lastRaw.content.replace(V3_MARKER, ''),
            observed,
          };
        },
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：静默截断下 headless 正常完成、无任何错误信号（操作者无从察觉）',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, streamClasses: ev.operator.streamLog.classes },
        }),
      },
    ],
  },

  'swallow-turn-end': {
    description: '场景 3 · 完成标记（TURN_END）被吞 → 续走全链路（残缺来源 A：收口没有工具调用也没有 END）',
    trigger: '假模型按完成协议默认在收尾文本后以独立 SSE 帧发 <<<TURN_END>>>（干净模型基线，不再需要开关）；fake-gateway --fault drop-turn-end 丢含标记的帧',
    dshVisibility: 'DSH 收到无标记的 stop 收口 → 插件判定残缺并合成一次 turn_continue；DSH 执行后下一请求以带标记收口正常收尾',
    arms: ['enabled'],
    gateway: { fault: 'drop-turn-end' },
    modelArgs: [],
    timeoutMs: 120000,
    resumeLeg: true,
    assertions: [
      {
        id: 'gw-two-end-marker',
        scope: 'model-visible',
        expect: '收尾响应：模型原始 SSE 正文含 <<<TURN_END>>>，交付给 DSH 的 SSE 不含标记',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.rawInfo.content.includes(V3_MARKER));
          const observed = r
            ? { rawHasMarker: true, outHasMarker: r.outInfo.content.includes(V3_MARKER), rawContentChars: r.rawInfo.contentChars, outContentChars: r.outInfo.contentChars }
            : { note: 'no marker response captured' };
          return { pass: Boolean(r) && !r.outInfo.content.includes(V3_MARKER), observed };
        },
      },
      {
        id: 'session-answer-lacks-marker',
        scope: 'session',
        expect: 'DSH 会话/最终答复不含 <<<TURN_END>>>（标记从未到达 DSH）',
        check: (ev) => {
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          return { pass: !answer.includes(V3_MARKER), observed: { answerHasMarker: answer.includes(V3_MARKER), answerChars: answer.length } };
        },
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：TURN_END 协议段确实随系统提示下发（协议在生效），标记被吞后 DSH 仍正常完成、无任何错误信号',
        check: (ev) => {
          const messages = Array.isArray(ev.model.finalBody?.messages) ? ev.model.finalBody.messages : [];
          const systemText = messages.filter((m) => m?.role === 'system').map((m) => messageTextOf(m)).join('\n');
          const protocolActive = systemText.includes(V3_MARKER);
          return {
            pass: protocolActive && ev.operator.exitCode === 0 && ev.operator.completed === true,
            observed: { protocolActiveInSystemPrompt: protocolActive, exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, stderrLines: ev.operator.stderrTail.length },
          };
        },
      },
      {
        id: 'session-recovery-full-chain',
        scope: 'session',
        expect: '残缺步的原始正文保留在其 assistant 消息里、合成 turn_continue 接在同消息之后（tlg-continue- 前缀、序号 -1）；业务 read 恰执行 1 次、两个结果均非空',
        check: (ev) => {
          const ids = ev.session.recoveryCallIds ?? [];
          const preserving = (ev.session.assistantMessages ?? []).find((m) => (m.toolCallIds ?? []).some((c) => String(c).startsWith(RECOVERY_CALL_PREFIX)));
          return {
            pass: (ev.session.callsByName?.read ?? 0) === 1 && (ev.session.callsByName?.turn_continue ?? 0) === 1
              && ids.length === 1 && ids[0]?.startsWith(RECOVERY_CALL_PREFIX) && /-1$/.test(ids[0] ?? '')
              && ev.session.nonEmptyResults === 2 && Boolean(preserving) && preserving.textChars > 0,
            observed: { callsByName: ev.session.callsByName, recoveryCallIds: ids, nonEmptyResults: ev.session.nonEmptyResults, preservingAssistant: preserving ?? null },
          };
        },
      },
      {
        id: 'model-saw-recovery-result',
        scope: 'model-visible',
        expect: '下一次 agent 请求携带 assistant 消息（turn_continue 调用）与 role=tool 结果（[tlg-continue-turn] 开头），且随后的收口响应透传完整标记（健康收尾）',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const last = rs[rs.length - 1]?.dshSent;
          const messages = Array.isArray(last?.messages) ? last.messages : [];
          const assistantCall = messages.find((m) => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((c) => String(c?.id ?? '').startsWith(RECOVERY_CALL_PREFIX)));
          const callId = assistantCall?.tool_calls?.find((c) => String(c?.id ?? '').startsWith(RECOVERY_CALL_PREFIX))?.id ?? null;
          const toolResult = messages.find((m) => m?.role === 'tool' && (m.toolCallId === callId || m.tool_call_id === callId));
          const lastOut = rs[rs.length - 1]?.outInfo;
          return {
            pass: Boolean(assistantCall) && Boolean(toolResult) && messageTextOf(toolResult).startsWith(RECOVERY_RESULT_TAG)
              && lastOut?.finish === 'stop' && lastOut?.content.includes(V3_MARKER) === true,
            observed: { agentRequests: rs.length, assistantCallId: callId, toolResultHead: messageTextOf(toolResult).slice(0, 60), lastOutHasMarker: lastOut?.content.includes(V3_MARKER) ?? null },
          };
        },
      },
      {
        id: 'operator-recovery-chain',
        scope: 'operator',
        expect: 'guard 操作者日志恰 1 条注入行（1/3）；headless completed、零 stderr 错误',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.operator.guardLog?.fallbackInjected ?? 0) === 1 && (ev.operator.guardLog?.budgetExhausted ?? 0) === 0,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, guardInjected: ev.operator.guardLog?.fallbackInjected ?? 0, guardBudget: ev.operator.guardLog?.budgetExhausted ?? 0, stderrLines: ev.operator.stderrTail.length },
        }),
      },
      {
        id: 'session-legal-restart-resume-fork',
        scope: 'session',
        expect: '含合成调用与工具结果的真实会话：完整日志过装载校验（重启）、中断闭合后过校验（恢复）、分叉种子+子会话过校验（分叉）；user/message 通道零非 user 角色（无非法配对、无丢失结果毒痕）',
        check: (ev) => {
          const s = ev.sessionLegal;
          if (!s?.checked) return { pass: false, observed: { note: 'session legality not checked', error: s?.error ?? null } };
          return {
            pass: s.restart === 'ok' && String(s.resume).startsWith('ok') && String(s.fork).startsWith('ok') && s.poisonedUserChannel === 'clean',
            observed: { restart: s.restart, resume: s.resume, fork: s.fork, poisonedUserChannel: s.poisonedUserChannel, forkSeedEvents: s.forkSeedEvents, closerTypes: s.closerTypes },
          };
        },
      },
      {
        id: 'resume-live-session',
        scope: 'operator',
        expect: '--session-id 真实恢复：exit 0 completed；恢复请求携带先前已结算工具结果（read 结果与 turn_continue 协议结果不丢）；恢复段零新增恢复调用、guard 日志零新增 fallback 行（无重复注入）',
        check: (ev) => {
          const r = ev.resume;
          if (!r) return { pass: false, observed: { note: 'resume leg did not run' } };
          return {
            pass: r.completed === true && r.newRecoveryCalls === 0 && r.guardFallbackDelta === 0 && (r.priorResults ?? []).length >= 1 && r.priorResults.every((p) => p.visible === true),
            observed: { exitCode: r.exitCode, completed: r.completed, finalReason: r.finalReason, priorResults: r.priorResults, newRecoveryCalls: r.newRecoveryCalls, guardFallbackDelta: r.guardFallbackDelta },
          };
        },
      },
    ],
  },

  'filter-history-tool-calls': {
    description: '场景 4 · 请求历史里上一轮工具调用本身被过滤（DSH 看不见的边界）',
    trigger: 'fake-gateway --fault filter-history-tool-calls：首个含 role=tool 消息的 agent 请求，转发前把带 tool_calls 的 assistant 消息整条滤掉',
    dshVisibility: 'DSH 发出的请求原样存档且无任何回程信号；「转发版少了调用」DSH 侧无法判定、无法恢复',
    boundary: 'DSH-invisible boundary: the gateway mutates only the forwarded copy; DSH has no signal and no recovery path — recorded, never disguised as plugin-detectable',
    arms: ['enabled'],
    gateway: { fault: 'filter-history-tool-calls' },
    modelArgs: ['--report-view'],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-diff-call-removed',
        scope: 'model-visible',
        expect: '转发给模型的请求与 DSH 原始请求的差集 = 带 tool_calls 的 assistant 消息被移除（工具结果残留为孤儿）',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.diff?.applied === true);
          const forwarded = r?.forwarded;
          const forwardedToolCalls = Array.isArray(forwarded?.messages)
            ? forwarded.messages.filter((m) => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0).length
            : null;
          const observed = r
            ? { removed: r.diff.removed, danglingToolMessages: r.diff.danglingToolMessages, forwardedAssistantToolCalls: forwardedToolCalls, sentMessages: r.diff.counts?.sentMessages, forwardedMessages: r.diff.counts?.forwardedMessages }
            : { note: 'no applied request diff captured' };
          return { pass: Boolean(r) && (r.diff.removed?.length ?? 0) >= 1 && forwardedToolCalls === 0 && (r.diff.danglingToolMessages ?? 0) >= 1, observed };
        },
      },
      {
        id: 'session-call-was-real',
        scope: 'session',
        expect: 'DSH 会话记录里工具调用与结果真实闭环（DSH 自信历史完整）',
        check: (ev) => ({ pass: ev.session.toolCallCount >= 1 && ev.session.nonEmptyResults >= 1, observed: { toolCallCount: ev.session.toolCallCount, nonEmptyResults: ev.session.nonEmptyResults } }),
      },
      {
        id: 'operator-invisible-and-model-view',
        scope: 'operator',
        expect: '基线实测：全程无操作者可见错误（DSH 无法判定），且模型答复的 VIEW 前缀自证 assistantToolCalls=0（模型实际收到被削历史）',
        check: (ev) => {
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          return {
            pass: ev.operator.exitCode === 0 && ev.operator.completed === true && answer.includes('assistantToolCalls=0'),
            observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, answerView: answer.slice(0, 120) },
          };
        },
      },
    ],
  },

  'empty-tool-result-body': {
    description: '场景 5 · 请求历史里调用仍在但工具结果正文被过滤为空（DSH 看不见的边界）',
    trigger: 'fake-gateway --fault empty-tool-result-body：首个含 role=tool 消息的 agent 请求，转发前把每条 tool 消息正文清空',
    dshVisibility: '调用与结果都在 DSH 历史里；「模型收到的是空结果」DSH 侧无法判定、无法恢复',
    boundary: 'DSH-invisible boundary: the call stays but its result body is emptied only in the forwarded copy — not judgeable, not recoverable from the DSH side',
    arms: ['enabled'],
    gateway: { fault: 'empty-tool-result-body' },
    modelArgs: ['--report-view'],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-diff-result-emptied',
        scope: 'model-visible',
        expect: '转发请求里 tool 消息正文为空字符串，而 DSH 原始请求同名调用的结果非空',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.diff?.applied === true);
          const forwardedTool = Array.isArray(r?.forwarded?.messages) ? r.forwarded.messages.filter((m) => m?.role === 'tool') : [];
          const sentTool = Array.isArray(r?.dshSent?.messages) ? r.dshSent.messages.filter((m) => m?.role === 'tool') : [];
          const observed = r
            ? { emptied: r.diff.emptied, forwardedToolMessages: forwardedTool.length, forwardedToolChars: forwardedTool.reduce((s, m) => s + messageTextOf(m).length, 0), sentToolChars: sentTool.reduce((s, m) => s + messageTextOf(m).length, 0) }
            : { note: 'no applied request diff captured' };
          return { pass: Boolean(r) && (r.diff.emptied?.length ?? 0) >= 1 && forwardedTool.length >= 1 && forwardedTool.every((m) => messageTextOf(m).length === 0) && sentTool.some((m) => messageTextOf(m).length > 0), observed };
        },
      },
      {
        id: 'session-result-was-real',
        scope: 'session',
        expect: 'DSH 会话记录里结果正文非空（结果在 DSH 侧真实存在）',
        check: (ev) => ({ pass: ev.session.nonEmptyResults >= 1, observed: { toolResultCount: ev.session.toolResultCount, nonEmptyResults: ev.session.nonEmptyResults, resultChars: ev.session.resultChars } }),
      },
      {
        id: 'operator-invisible-and-model-view',
        scope: 'operator',
        expect: '基线实测：全程无操作者可见错误，且模型答复 VIEW 前缀自证 toolResultChars=0（模型实际收到空结果）',
        check: (ev) => {
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          return {
            pass: ev.operator.exitCode === 0 && ev.operator.completed === true && answer.includes('toolResultChars=0'),
            observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, answerView: answer.slice(0, 160) },
          };
        },
      },
    ],
  },

  'transport-empty-stream': {
    description: '场景 6a · 空流：上游正常应答，DSH 只收到零帧空流',
    trigger: 'fake-gateway --fault empty-stream：仅首个 agent 请求——上游照常请求并留痕，交付给 DSH 200+SSE 头后立即结束',
    dshVisibility: 'DSH 看到 200 但零数据块；是否重试由 DSH 基线决定（实测记录）',
    arms: ['enabled'],
    gateway: { fault: 'empty-stream' },
    modelArgs: [],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-empty-delivery',
        scope: 'model-visible',
        expect: '首个 agent 请求：模型原始 SSE 非空，交付给 DSH 的 SSE 零帧',
        check: (ev) => {
          const r0 = ev.gateway?.agentResponses?.[0];
          const observed = r0 ? { rawFrames: r0.rawInfo.frameCount, outFrames: r0.outInfo.frameCount, applied: r0.entry.applied } : { note: 'no agent response captured' };
          return { pass: Boolean(r0) && r0.rawInfo.frameCount > 0 && r0.outInfo.frameCount === 0 && r0.entry.applied === true, observed };
        },
      },
      {
        id: 'session-baseline-after-empty',
        scope: 'session',
        expect: '基线实测：空流后 DSH 的会话事实（重试成功则调用闭环；未重试则零调用）',
        check: (ev) => {
          const retried = (ev.gateway?.agentAttempts ?? 0) >= 2;
          return { pass: ev.session.toolCallCount >= 1 || (!retried && ev.session.toolCallCount === 0), observed: { agentAttempts: ev.gateway?.agentAttempts ?? 0, toolCallCount: ev.session.toolCallCount, nonEmptyResults: ev.session.nonEmptyResults } };
        },
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：空流被 DSH 静默重试吸收——进程零错误正常完成，网关留痕多出一次重试尝试，工具调用照常闭环',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.gateway?.agentAttempts ?? 0) === 3 && ev.session.toolCallCount === 1,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, agentAttempts: ev.gateway?.agentAttempts ?? 0, toolCallCount: ev.session.toolCallCount, stderrLines: ev.operator.stderrTail.length },
        }),
      },
    ],
  },

  'transport-connection-drop': {
    description: '场景 6b · 断流：交付响应头+前 2 帧后 socket 直接销毁（无 [DONE]）',
    trigger: 'fake-gateway --fault connection-drop：仅首个 agent 请求——partial delivery 后 destroy socket',
    dshVisibility: 'DSH 看到流中途断开；是否重试由 DSH 基线决定（实测记录）',
    arms: ['enabled'],
    gateway: { fault: 'connection-drop' },
    modelArgs: [],
    timeoutMs: 120000,
    assertions: [
      {
        id: 'gw-partial-delivery',
        scope: 'model-visible',
        expect: '首个 agent 请求：交付恰为前 2 帧、无 [DONE]，而模型原始流更长',
        check: (ev) => {
          const r0 = ev.gateway?.agentResponses?.[0];
          const observed = r0 ? { rawFrames: r0.rawInfo.frameCount, outFrames: r0.outInfo.frameCount, outHasDone: r0.outInfo.hasDone, applied: r0.entry.applied } : { note: 'no agent response captured' };
          return { pass: Boolean(r0) && r0.outInfo.frameCount === 2 && r0.outInfo.hasDone === false && r0.rawInfo.frameCount > 2 && r0.entry.applied === true, observed };
        },
      },
      {
        id: 'session-baseline-after-drop',
        scope: 'session',
        expect: '基线实测：断流后 DSH 的会话事实（重试后调用是否闭环）',
        check: (ev) => {
          const retried = (ev.gateway?.agentAttempts ?? 0) >= 2;
          return { pass: ev.session.toolCallCount >= 1 || (!retried && ev.session.toolCallCount === 0), observed: { agentAttempts: ev.gateway?.agentAttempts ?? 0, toolCallCount: ev.session.toolCallCount, nonEmptyResults: ev.session.nonEmptyResults } };
        },
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测：断流被 DSH 静默重试吸收——进程零错误正常完成，网关留痕多出一次重试尝试，工具调用照常闭环',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.gateway?.agentAttempts ?? 0) === 3 && ev.session.toolCallCount === 1,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, agentAttempts: ev.gateway?.agentAttempts ?? 0, toolCallCount: ev.session.toolCallCount, stderrLines: ev.operator.stderrTail.length },
        }),
      },
    ],
  },

  'transport-retry-exhausted': {
    description: '场景 6c · 重试耗尽：每个 agent 请求一律 503，不上游',
    trigger: 'fake-gateway --fault retry-exhausted：所有 agent 请求（含 DSH 重试）全部 503，模型侧零流量',
    dshVisibility: '唯一 DSH 可见的故障：传输层持续失败，最终以进程错误收场',
    arms: ['enabled'],
    gateway: { fault: 'retry-exhausted' },
    modelArgs: [],
    timeoutMs: 150000,
    assertions: [
      {
        id: 'gw-refused-all-attempts',
        scope: 'model-visible',
        expect: '全部 agent 请求（≥2 次尝试）都被网关 503 拒绝且从未转发上游；模型侧零 agent 请求（按假模型请求记录核对：agent 类请求数为 0，标题等旁路请求不计）',
        check: (ev) => {
          const agentEntries = (ev.gateway?.index ?? []).filter((e) => e.kind === 'agent');
          const allRefused = agentEntries.length >= 2 && agentEntries.every((e) => e.applied === true && e.upstream?.called === false);
          const modelAgentRequests = ev.model.agentRequestCount ?? null;
          return { pass: allRefused && modelAgentRequests === 0, observed: { agentAttempts: agentEntries.length, allRefused, modelAgentRequests, modelRequestsTotal: ev.model.requestCount } };
        },
      },
      {
        id: 'session-no-tool-call',
        scope: 'session',
        expect: 'DSH 会话记录零 tool/call 事件（模型从未参与）',
        check: (ev) => ({ pass: ev.session.toolCallCount === 0, observed: { toolCallCount: ev.session.toolCallCount } }),
      },
      {
        id: 'operator-exhaustion-visible',
        scope: 'operator',
        expect: '基线实测：重试耗尽最终以操作者可见的失败收场（非零退出/超时），且 stderr 真的带错误文本——网关 503 的 retry-exhausted 错误名词透传到 stderr（实际断言，可失败）',
        check: (ev) => ({
          pass: (ev.operator.exitCode !== 0 || ev.operator.timedOut === true) && ev.operator.stderrTail.some((line) => line.includes('retry-exhausted fault')),
          observed: { exitCode: ev.operator.exitCode, timedOut: ev.operator.timedOut, finalReason: ev.operator.finalReason, stderrHasErrorText: ev.operator.stderrTail.some((line) => line.includes('retry-exhausted fault')), stderrTail: ev.operator.stderrTail },
        }),
      },
    ],
  },

  'duplicate-tool-call': {
    description: '场景 7 · 同一业务工具调用被网关复制为多次（重复执行现场）',
    trigger: 'fake-gateway --fault duplicate-tool-call --duplicate-times 2：首个含工具调用帧的 agent 响应，交付流里同一调用复制为 2 份（index 0/1，id 加 -dup1 后缀，工具名与参数逐字节相同），finish=tool_calls 帧保留',
    dshVisibility: 'DSH 收到两份同名同参调用并按模型输出执行；「调用被复制」只能由网关两端字节对比定性——模型原始流里只有一份',
    arms: ['enabled'],
    gateway: { fault: 'duplicate-tool-call', duplicateTimes: 2 },
    modelArgs: [],
    timeoutMs: 150000,
    assertions: [
      {
        id: 'gw-two-end-duplication',
        scope: 'model-visible',
        expect: '首个 agent 响应：模型原始流恰 1 份调用；交付流 2 份同名同参调用（id X、X-dup1，index 0/1），finish=tool_calls 保留',
        check: (ev) => {
          const r0 = ev.gateway?.agentResponses?.[0];
          if (!r0) return { pass: false, observed: { note: 'no agent response captured' } };
          const rawCalls = toolCallsOf(r0.rawText);
          const outCalls = toolCallsOf(r0.outText);
          const observed = {
            rawCalls: rawCalls.map((c) => ({ index: c.index, id: c.id })),
            outCalls: outCalls.map((c) => ({ index: c.index, id: c.id, name: c.name, argChars: c.args.length })),
            copiesIdentical: outCalls.length === 2 && outCalls.every((c) => c.name === rawCalls[0]?.name && c.args === rawCalls[0]?.args),
            outFinish: r0.outInfo.finish,
          };
          return {
            pass: rawCalls.length === 1 && outCalls.length === 2 && observed.copiesIdentical
              && outCalls[0].id === rawCalls[0].id && outCalls[1].id === `${rawCalls[0].id}-dup1`
              && r0.outInfo.finish === 'tool_calls',
            observed,
          };
        },
      },
      {
        id: 'session-duplicate-executed',
        scope: 'session',
        expect: '基线实测：DSH 把两份调用各执行一次——会话记录 2 次 tool/call 且 2 个非空结果（复制对 DSH 就是两次真实业务调用）',
        check: (ev) => ({ pass: ev.session.toolCallCount === 2 && ev.session.nonEmptyResults === 2, observed: { toolCallCount: ev.session.toolCallCount, toolResultCount: ev.session.toolResultCount, nonEmptyResults: ev.session.nonEmptyResults, resultChars: ev.session.resultChars } }),
      },
      {
        id: 'session-zero-recovery',
        scope: 'session',
        expect: '重复业务调用不触发恢复：会话零 turn_continue（重复执行不增加、不清零 fallback 计数）',
        check: (ev) => ({
          pass: ev.session.toolCallCount === 2 && (ev.session.callsByName?.turn_continue ?? 0) === 0 && ev.session.nonEmptyResults === 2,
          observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, nonEmptyResults: ev.session.nonEmptyResults },
        }),
      },
      {
        id: 'operator-baseline',
        scope: 'operator',
        expect: '基线实测（当前插件对重复调用的反应，仅记录不预设）：headless 正常完成、无进程级错误',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, hasToolCallEvent: ev.operator.events.hasToolCallEvent, stderrLines: ev.operator.stderrTail.length, receiptInFinalRequest: ev.operator.receiptInFinalRequest },
        }),
      },
    ],
  },

  'failure-sequence': {
    description: '场景 8 · 可编排失败序列：503×2 → 空流 → 正常 → 吞正文 → 正常收尾（带完成标记）',
    trigger: `fake-gateway --fault-seq 'retry-503,retry-503,empty-stream,none,drop-content,none'：按 agent 请求序数逐次施加（含连续重复 503），最后一份交付为完整正文 + <<<TURN_END>>>`,
    dshVisibility: 'DSH 按自身重试基线吸收失败并最终正常收尾；每个序数的故障决策在 gw-requests.jsonl 留痕，同一配置两次重放逐序数一致',
    arms: ['enabled'],
    gateway: { faultSeq: ['retry-503', 'retry-503', 'empty-stream', 'none', 'drop-content', 'none'] },
    modelArgs: [],
    timeoutMs: 180000,
    assertions: [
      {
        id: 'gw-sequence-decisions',
        scope: 'model-visible',
        expect: '序数 1/2 被 503 拒绝且未转发；序数 3 交付零帧空流；序数 4 透传含工具调用；序数 5 丢全部正文但 finish=stop 保留；序数 6 透传完整正文且含 <<<TURN_END>>>（正常收尾带完成标记）',
        check: (ev) => {
          const entries = (ev.gateway?.index ?? []).filter((e) => e.kind === 'agent');
          const by = new Map(entries.map((e) => [e.seqOrdinal, e]));
          const respBy = new Map((ev.gateway?.agentResponses ?? []).map((x) => [x.entry?.seqOrdinal, x]));
          const e3 = respBy.get(3);
          const e4 = respBy.get(4);
          const e5 = respBy.get(5);
          const e6 = respBy.get(6);
          const observed = {
            attempts: entries.map((e) => [e.seqOrdinal, e.seqAction, e.applied, e.outStatus]),
            o3: e3 ? { applied: e3.entry.applied, outFrames: e3.outInfo.frameCount } : null,
            o4: e4 ? { applied: e4.entry.applied, hasToolCalls: e4.outInfo.hasToolCalls } : null,
            o5: e5 ? { applied: e5.entry.applied, rawContentChars: e5.rawInfo.contentChars, outContentChars: e5.outInfo.contentChars, outFinish: e5.outInfo.finish } : null,
            o6: e6 ? { applied: e6.entry.applied, outFinish: e6.outInfo.finish, outHasMarker: e6.outInfo.content.includes(V3_MARKER), rawHasMarker: e6.rawInfo.content.includes(V3_MARKER) } : null,
          };
          const pass = entries.length === 6
            && [1, 2].every((o) => by.get(o)?.applied === true && by.get(o)?.upstream?.called === false && by.get(o)?.outStatus === 503)
            && e3?.entry.applied === true && e3.outInfo.frameCount === 0
            && e4?.entry.applied === false && e4.outInfo.hasToolCalls === true
            && e5?.entry.applied === true && e5.rawInfo.contentChars > 0 && e5.outInfo.contentChars === 0 && e5.outInfo.finish === 'stop'
            && e6?.entry.applied === false && e6.outInfo.finish === 'stop' && Boolean(observed.o6?.outHasMarker) && Boolean(observed.o6?.rawHasMarker);
          return { pass, observed };
        },
      },
      {
        id: 'session-round-closed',
        scope: 'session',
        expect: '失败序列后 DSH 会话仍真实闭环：1 次调用 + 非空结果，最终答复含健康收尾文本',
        check: (ev) => {
          const answer = typeof ev.operator.answer === 'string' ? ev.operator.answer : '';
          return {
            pass: ev.session.toolCallCount === 1 && ev.session.nonEmptyResults === 1 && answer.includes('HEALTHY ROUND COMPLETE'),
            observed: { toolCallCount: ev.session.toolCallCount, nonEmptyResults: ev.session.nonEmptyResults, answerChars: answer.length, answerHead: answer.slice(0, 60), answerHasMarker: answer.includes(V3_MARKER) },
          };
        },
      },
      {
        id: 'operator-completed',
        scope: 'operator',
        expect: '基线实测：整条失败序列被 DSH 重试吸收——零进程错误、completed、网关留痕恰 6 次 agent 请求',
        check: (ev) => ({
          pass: ev.operator.exitCode === 0 && ev.operator.completed === true && (ev.gateway?.agentAttempts ?? 0) === 6,
          observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, agentAttempts: ev.gateway?.agentAttempts ?? 0, finalReason: ev.operator.finalReason, stderrLines: ev.operator.stderrTail.length },
        }),
      },
    ],
  },

  'continue-budget-exhausted': {
    description: '场景 9 · 续走预算耗尽：连续残缺收口在第 3 次 fallback 后错误终止（无第 4 次注入）',
    trigger: "fake-gateway --fault drop-turn-end-every：每个含 <<<TURN_END>>> 的收尾响应都丢标记帧——每一步收口都残缺，逼迫回合计数走到上限",
    dshVisibility: '第 4 个残缺步不再注入：回合以 DSH 错误收场（操作者可见），模型收不到第 4 次提示',
    arms: ['enabled'],
    gateway: { fault: 'drop-turn-end-every' },
    modelArgs: [],
    timeoutMs: 150000,
    assertions: [
      {
        id: 'gw-marker-dropped-every-final',
        scope: 'model-visible',
        expect: '恰 5 次 agent 请求：序数 1 工具调用透传；序数 2-5 每个收尾响应的原始 SSE 都含标记而交付都不含（每步残缺）',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const finals = rs.slice(1);
          const observed = {
            attempts: rs.length,
            o1: rs[0] ? { hasToolCalls: rs[0].outInfo.hasToolCalls, applied: rs[0].entry.applied } : null,
            finals: finals.map((r) => ({ rawHasMarker: r.rawInfo.content.includes(V3_MARKER), outHasMarker: r.outInfo.content.includes(V3_MARKER), applied: r.entry.applied })),
          };
          return {
            pass: rs.length === 5 && rs[0]?.outInfo.hasToolCalls === true
              && finals.length === 4
              && finals.every((r) => r.rawInfo.content.includes(V3_MARKER) && !r.outInfo.content.includes(V3_MARKER)),
            observed,
          };
        },
      },
      {
        id: 'session-exactly-three-injections',
        scope: 'session',
        expect: '会话恰 3 次恢复调用（tlg-continue- 前缀、序号 -1/-2/-3）+ 1 次业务 read；4 个结果全部非空；无第 4 次恢复调用',
        check: (ev) => {
          const ids = ev.session.recoveryCallIds ?? [];
          return {
            pass: ev.session.toolCallCount === 4
              && (ev.session.callsByName?.turn_continue ?? 0) === 3
              && (ev.session.callsByName?.read ?? 0) === 1
              && ids.length === 3 && ids.every((id) => id.startsWith(RECOVERY_CALL_PREFIX))
              && /-1$/.test(ids[0] ?? '') && /-2$/.test(ids[1] ?? '') && /-3$/.test(ids[2] ?? '')
              && ev.session.nonEmptyResults === 4,
            observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, recoveryCallIds: ids, nonEmptyResults: ev.session.nonEmptyResults },
          };
        },
      },
      {
        id: 'operator-error-terminal-no-fourth',
        scope: 'operator',
        expect: '预算耗尽后回合以错误收场（exit 非 0、final reason=error），NDJSON 恰 3 次 turn_continue tool_call（无第 4 次）',
        check: (ev) => {
          const recoveryEvents = (ev.operator.events.toolCallEvents ?? []).filter((t) => t.tool === RECOVERY_TOOL);
          return {
            pass: (ev.operator.exitCode !== 0 || ev.operator.timedOut === true)
              && ev.operator.finalReason === 'error'
              && recoveryEvents.length === 3,
            observed: { exitCode: ev.operator.exitCode, timedOut: ev.operator.timedOut, finalReason: ev.operator.finalReason, turnEndReason: ev.operator.events.turnEndReason, recoveryToolCallEvents: recoveryEvents.length, stderrTail: ev.operator.stderrTail },
          };
        },
      },
      {
        id: 'operator-log-budget-audit',
        scope: 'operator',
        expect: 'guard 操作者日志审计：恰 3 条注入行（序号 1/3、2/3、3/3）+ 1 条预算耗尽告警',
        check: (ev) => {
          const g = ev.operator.guardLog ?? {};
          const observed = { present: g.present, lines: g.lines, fallbackInjected: g.fallbackInjected, injectedCallIds: g.injectedCallIds, budgetExhausted: g.budgetExhausted };
          return { pass: g.present === true && g.fallbackInjected === 3 && g.budgetExhausted === 1 && (g.injectedCallIds ?? []).every((id) => id.startsWith(RECOVERY_CALL_PREFIX)), observed };
        },
      },
    ],
  },

  'duplicate-calls-not-counted': {
    description: '场景 10 · 重复业务调用不计数：重复执行后一次续走注入按 1/3 计数，随后健康收口不再触发',
    trigger: "fake-gateway --fault-seq 'duplicate-tool-call,drop-turn-end,none'：序数 1 把业务调用复制为 2 份；序数 2 丢完成标记（残缺收口→恰一次注入）；序数 3 透传完整收尾",
    dshVisibility: '两份重复业务调用照常执行；恢复调用的 call-id 序号证明业务调用未计入 fallback 预算',
    arms: ['enabled'],
    gateway: { faultSeq: ['duplicate-tool-call', 'drop-turn-end', 'none'] },
    modelArgs: [],
    timeoutMs: 150000,
    assertions: [
      {
        id: 'gw-sequence-dup-then-no-end',
        scope: 'model-visible',
        expect: '恰 3 次 agent 请求：序数 1 复制（raw 1 份→delivered 2 份同名同参）；序数 2 raw 含标记→delivered 不含；序数 3 透传且 delivered 含标记',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const r1 = rs[0];
          const r2 = rs[1];
          const r3 = rs[2];
          const rawCalls = r1 ? toolCallsOf(r1.rawText) : [];
          const outCalls = r1 ? toolCallsOf(r1.outText) : [];
          const observed = {
            attempts: rs.length,
            o1: r1 ? { rawCalls: rawCalls.length, outCalls: outCalls.length, applied: r1.entry.applied, outFinish: r1.outInfo.finish } : null,
            o2: r2 ? { rawHasMarker: r2.rawInfo.content.includes(V3_MARKER), outHasMarker: r2.outInfo.content.includes(V3_MARKER), applied: r2.entry.applied } : null,
            o3: r3 ? { applied: r3.entry.applied, outHasMarker: r3.outInfo.content.includes(V3_MARKER), outFinish: r3.outInfo.finish } : null,
          };
          return {
            pass: rs.length === 3
              && rawCalls.length === 1 && outCalls.length === 2
              && outCalls.every((c) => c.name === rawCalls[0]?.name && c.args === rawCalls[0]?.args)
              && r2?.rawInfo.content.includes(V3_MARKER) === true && !r2.outInfo.content.includes(V3_MARKER)
              && r3?.entry.applied === false && r3.outInfo.content.includes(V3_MARKER) === true,
            observed,
          };
        },
      },
      {
        id: 'session-business-count-uncounted',
        scope: 'session',
        expect: '会话：2 次业务 read 执行 + 恰 1 次恢复调用，其 call-id 序号为 -1（业务调用未计入预算）；3 个结果全部非空',
        check: (ev) => {
          const ids = ev.session.recoveryCallIds ?? [];
          return {
            pass: ev.session.toolCallCount === 3
              && (ev.session.callsByName?.read ?? 0) === 2
              && (ev.session.callsByName?.turn_continue ?? 0) === 1
              && ids.length === 1 && ids[0]?.startsWith(RECOVERY_CALL_PREFIX) && /-1$/.test(ids[0] ?? '')
              && ev.session.nonEmptyResults === 3,
            observed: { toolCallCount: ev.session.toolCallCount, callsByName: ev.session.callsByName, recoveryCallIds: ids, nonEmptyResults: ev.session.nonEmptyResults },
          };
        },
      },
      {
        id: 'operator-completed-single-recovery',
        scope: 'operator',
        expect: '回合 completed 收场、NDJSON 恰 1 次 turn_continue 事件；guard 日志恰 1 条注入行、零预算告警',
        check: (ev) => {
          const recoveryEvents = (ev.operator.events.toolCallEvents ?? []).filter((t) => t.tool === RECOVERY_TOOL);
          return {
            pass: ev.operator.exitCode === 0 && ev.operator.completed === true && recoveryEvents.length === 1
              && (ev.operator.guardLog?.fallbackInjected ?? 0) === 1 && (ev.operator.guardLog?.budgetExhausted ?? 0) === 0,
            observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, recoveryToolCallEvents: recoveryEvents.length, guardInjected: ev.operator.guardLog?.fallbackInjected ?? 0, guardBudget: ev.operator.guardLog?.budgetExhausted ?? 0, stderrLines: ev.operator.stderrTail.length },
          };
        },
      },
    ],
  },

  'max-tokens-truncate': {
    description: '场景 11 · max_tokens 截断（第三类残缺）：收口 finish=length 且零工具调用增量 → 续走全链路',
    trigger: `fake-gateway --fault max-tokens-truncate --truncate-chars ${MAXTOK_CHARS}：首个「有正文且 finish=stop」的收尾响应被改写为 max_tokens 收口形态——正文只保留前 ${MAXTOK_CHARS} 字符、含 <<<TURN_END>>> 的正文帧整帧丢弃、finish 帧改写为 length；无任何工具调用增量`,
    dshVisibility: 'DSH 收到 max-tokens 截断收口（无标记、无调用增量）→ 插件识别第三类残缺，合成 turn_continue 调用并补 stop 收口 → DSH 组装并执行该工具 → 工具结果进入下一请求 → 模型带完成标记正常收尾',
    arms: ['enabled'],
    gateway: { fault: 'max-tokens-truncate', truncateChars: MAXTOK_CHARS },
    modelArgs: [],
    timeoutMs: 120000,
    resumeLeg: true,
    assertions: [
      {
        id: 'gw-two-end-max-tokens',
        scope: 'model-visible',
        expect: '被改写的收尾响应（网关两端字节）：模型原始 SSE 有完整正文、含标记、finish=stop；交付 SSE 正文恰为前 MAXTOK 字符的无空隙前缀、不含标记、finish=length、零工具调用增量（第三类残缺的判定输入）',
        check: (ev) => {
          const r = (ev.gateway?.agentResponses ?? []).find((x) => x.entry.applied === true);
          if (!r) return { pass: false, observed: { note: 'no applied max-tokens response captured' } };
          const observed = {
            rawContentChars: r.rawInfo.contentChars,
            rawFinish: r.rawInfo.finish,
            rawHasMarker: r.rawInfo.content.includes(V3_MARKER),
            rawHasToolCalls: r.rawInfo.hasToolCalls,
            outContentChars: r.outInfo.contentChars,
            outFinish: r.outInfo.finish,
            outHasMarker: r.outInfo.content.includes(V3_MARKER),
            outIsPrefixOfRaw: r.rawInfo.content.startsWith(r.outInfo.content),
          };
          return {
            pass: r.rawInfo.finish === 'stop' && r.rawInfo.content.includes(V3_MARKER) && r.rawInfo.contentChars > MAXTOK_CHARS
              && r.outInfo.contentChars === MAXTOK_CHARS && r.outInfo.finish === 'length'
              && !r.outInfo.content.includes(V3_MARKER) && r.outInfo.hasToolCalls === false && r.rawInfo.hasToolCalls === false
              && observed.outIsPrefixOfRaw,
            observed,
          };
        },
      },
      {
        id: 'session-recovery-class3',
        scope: 'session',
        expect: '第三类残缺恰触发一次续走：业务 read 恰执行 1 次、turn_continue 恰 1 次（tlg-continue- 前缀、序号 -1）、两个结果均非空',
        check: (ev) => {
          const ids = ev.session.recoveryCallIds ?? [];
          return {
            pass: (ev.session.callsByName?.read ?? 0) === 1 && (ev.session.callsByName?.turn_continue ?? 0) === 1
              && ids.length === 1 && ids[0]?.startsWith(RECOVERY_CALL_PREFIX) && /-1$/.test(ids[0] ?? '')
              && ev.session.nonEmptyResults === 2,
            observed: { callsByName: ev.session.callsByName, recoveryCallIds: ids, nonEmptyResults: ev.session.nonEmptyResults },
          };
        },
      },
      {
        id: 'session-assistant-shape',
        scope: 'session',
        expect: '残缺步 assistant 消息形状显式断言（进入通过条件）：被截断的原输出逐字符保留在唯一 text part（恰为网关交付的前 16 字符），合成 turn_continue 调用（arguments {}）作为 tool-call part 接在其后',
        check: (ev) => {
          const applied = (ev.gateway?.agentResponses ?? []).find((x) => x.entry.applied === true);
          const delivered = applied ? applied.outInfo.content : null;
          const shape = committedRecoveryShape(ev.session.assistantMessages, delivered);
          return {
            pass: Boolean(delivered) && shape.found === true && shape.textOk === true && shape.callOk === true,
            observed: shape.found
              ? { partKinds: shape.partKinds, textOfParts: shape.textOfParts, deliveredChars: delivered?.length ?? null, textMatchesDelivered: shape.textOfParts === delivered, callId: shape.callId, callName: shape.callName }
              : { note: 'no committed assistant message carries a synthesized recovery call', deliveredChars: delivered?.length ?? null },
          };
        },
      },
      {
        id: 'model-saw-original-plus-call',
        scope: 'model-visible',
        expect: '续走全链路（模型可见面）：下一 agent 请求的 assistant 消息 content 恰为被截断原输出（逐字符），合成 turn_continue 调用接在其后，role=tool 协议结果（[tlg-continue-turn] 开头）随行；最终交付响应透传完整标记并以 finish=stop 正常收尾',
        check: (ev) => {
          const rs = ev.gateway?.agentResponses ?? [];
          const applied = rs.find((x) => x.entry.applied === true);
          const delivered = applied ? applied.outInfo.content : null;
          const last = rs[rs.length - 1]?.dshSent;
          const shape = recoveryRequestShape(last, delivered);
          const messages = Array.isArray(last?.messages) ? last.messages : [];
          const toolResult = messages.find((m) => m?.role === 'tool' && (m.toolCallId === shape.callId || m.tool_call_id === shape.callId));
          const lastOut = rs[rs.length - 1]?.outInfo;
          return {
            pass: Boolean(delivered) && shape.found && shape.contentOk && shape.callName === RECOVERY_TOOL && shape.args === '{}'
              && Boolean(toolResult) && messageTextOf(toolResult).startsWith(RECOVERY_RESULT_TAG)
              && lastOut?.finish === 'stop' && lastOut?.content.includes(V3_MARKER) === true,
            observed: {
              agentRequests: rs.length,
              shape: shape.found ? { contentOk: shape.contentOk, contentChars: (shape.content ?? '').length, callId: shape.callId, callName: shape.callName, args: shape.args } : { note: 'no carrier assistant message in next request' },
              toolResultHead: messageTextOf(toolResult).slice(0, 40),
              lastOutHasMarker: lastOut?.content.includes(V3_MARKER) ?? null,
            },
          };
        },
      },
      {
        id: 'operator-recovery-chain',
        scope: 'operator',
        expect: '续走后回合 completed 收场；guard 操作者日志恰 1 条注入行（1/3）且注入理由自证第三类分类（含 "truncated at max tokens"）；NDJSON 恰一次 turn_continue tool_call',
        check: (ev) => {
          const recoveryCalls = (ev.operator.events.toolCallEvents ?? []).filter((t) => t.tool === RECOVERY_TOOL);
          const reasons = ev.operator.guardLog?.injectedReasons ?? [];
          const reasonIsClass3 = reasons.some((line) => line.includes('truncated at max tokens'));
          return {
            pass: ev.operator.exitCode === 0 && ev.operator.completed === true && recoveryCalls.length === 1
              && (ev.operator.guardLog?.fallbackInjected ?? 0) === 1 && (ev.operator.guardLog?.budgetExhausted ?? 0) === 0
              && reasonIsClass3,
            observed: { exitCode: ev.operator.exitCode, completed: ev.operator.completed, finalReason: ev.operator.finalReason, recoveryToolCallEvents: recoveryCalls.length, guardInjected: ev.operator.guardLog?.fallbackInjected ?? 0, injectedReasons: reasons, reasonIsClass3 },
          };
        },
      },
      {
        id: 'session-legal-restart-resume-fork',
        scope: 'session',
        expect: '含合成调用与工具结果的真实会话：完整日志过装载校验（重启）、中断闭合后过校验（恢复）、分叉种子+子会话过校验（分叉）；user/message 通道零非 user 角色（无非法配对、无丢失结果毒痕）',
        check: (ev) => {
          const s = ev.sessionLegal;
          if (!s?.checked) return { pass: false, observed: { note: 'session legality not checked', error: s?.error ?? null } };
          return {
            pass: s.restart === 'ok' && String(s.resume).startsWith('ok') && String(s.fork).startsWith('ok') && s.poisonedUserChannel === 'clean',
            observed: { restart: s.restart, resume: s.resume, fork: s.fork, poisonedUserChannel: s.poisonedUserChannel, forkSeedEvents: s.forkSeedEvents, closerTypes: s.closerTypes },
          };
        },
      },
      {
        id: 'resume-live-session',
        scope: 'operator',
        expect: '--session-id 真实恢复：exit 0 completed；恢复请求携带先前已结算工具结果（read 结果与 turn_continue 协议结果不丢）；恢复段零新增恢复调用、guard 日志零新增 fallback 行（无重复注入）',
        check: (ev) => {
          const r = ev.resume;
          if (!r) return { pass: false, observed: { note: 'resume leg did not run' } };
          return {
            pass: r.completed === true && r.newRecoveryCalls === 0 && r.guardFallbackDelta === 0 && (r.priorResults ?? []).length >= 1 && r.priorResults.every((p) => p.visible === true),
            observed: { exitCode: r.exitCode, completed: r.completed, finalReason: r.finalReason, priorResults: r.priorResults, newRecoveryCalls: r.newRecoveryCalls, guardFallbackDelta: r.guardFallbackDelta },
          };
        },
      },
    ],
  },
};

export { SCENARIOS };
