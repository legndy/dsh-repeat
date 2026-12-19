// Tier B — NATIVE dangling-pair repair (real @deepseek-ai/dsh-session import).
import { check, section } from './harness.mjs'
// ---------------------------------------------------------------------------
// Tier B — NATIVE P0 pairing guarantee (real dsh-session import)
// ---------------------------------------------------------------------------

section('Tier B: native dangling-pair repair (@deepseek-ai/dsh-session)')

const session = await import('@deepseek-ai/dsh-session')

let seq = 0
const ev = (type, data, extra = {}) => ({ type, seq: ++seq, time: '2026-12-01T00:00:00.000Z', data, ...extra })

{
  // Dangling call: assistant requested, tool/call logged, no tool/result.
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('assistant/message', { turn: 1, step: 1, message: {
      id: 'm1', role: 'assistant',
      content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{}' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    } }, { surfaceOp: 'append' }),
    ev('tool/call', { turn: 1, step: 1, callId: 'call_1', name: 'read' }),
  ]
  const closers = session.interruptedTurnClosers(events)
  const resultEvents = closers.filter(c => c.type === 'tool/result')
  check('interrupted closers synthesize a tool/result', resultEvents.length === 1)
  const synthetic = resultEvents[0]?.data
  check('synthetic result targets the dangling call',
    synthetic?.message?.toolCallId === 'call_1' && synthetic?.message?.source?.callId === 'call_1')
  check('synthetic result is an error with TOOL_OUTCOME_UNKNOWN',
    synthetic?.message?.isError === true && synthetic?.error?.code === 'TOOL_OUTCOME_UNKNOWN')
  check('synthetic wording tells the model the outcome is unknown',
    typeof synthetic?.message?.content?.[0]?.text === 'string'
      && synthetic.message.content[0].text.includes('outcome is unknown'))
  check('closers close the open step and turn',
    closers.some(c => c.type === 'step/end') && closers.some(c => c.type === 'turn/end'
      && c.data.reason?.kind === 'interrupted'))

  // Balanced log: no closers.
  const balanced = [
    ...events,
    ev('tool/result', { turn: 1, step: 1, message: {
      id: 'r1', role: 'tool', toolCallId: 'call_1', isError: false,
      source: { kind: 'tool', callId: 'call_1' },
      content: [{ type: 'text', text: 'ok' }],
    }, surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  check('balanced log produces no closers', session.interruptedTurnClosers(balanced).length === 0)

  // Not-started call with the fork cause: use ToolCallRecovery directly
  // (openTurnClosers is not re-exported from the package root).
  const forkRecovery = new session.ToolCallRecovery({ kind: 'forked' })
  const notStarted = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('assistant/message', { turn: 1, step: 1, message: {
      id: 'm2', role: 'assistant',
      content: [{ type: 'tool-call', id: 'call_2', name: 'bash', arguments: '{}' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    } }, { surfaceOp: 'append' }),
  ]
  for (const event of notStarted) forkRecovery.observe(event)
  const nsResults = forkRecovery.results()
  const nsResult = nsResults.find(c => c.type === 'tool/result')?.data
  check('not-started call gets TOOL_NOT_STARTED with fork wording',
    nsResult?.error?.code === 'TOOL_NOT_STARTED'
      && typeof nsResult?.message?.content?.[0]?.text === 'string'
      && nsResult.message.content[0].text.includes('inherited by this branch'))
}
