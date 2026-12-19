// P2-A card-answer replay: pure helper checks, integration C12-C20,
// v1.3.0 fuzzy option-label mapping (C22-C23).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section, stubCtx, MiniPipeline, agent, makeTools, PromiseWithResolvers } from './harness.mjs'
// ---------------------------------------------------------------------------
// Tier A additions — P2-A pure helpers
// ---------------------------------------------------------------------------

section('Tier A: P2-A helpers (cardIntentText, textSimilarity, optionLabelsOf, parseAnsweredCard)')

check('cardIntentText sorts questions by id',
  guard.cardIntentText({ questions: [
    { id: 'b', header: 'HB', question: 'qb', options: [{ label: 'yb' }] },
    { id: 'a', header: 'HA', question: 'qa', options: [{ label: 'xa' }] },
  ] }).startsWith('HA|qa|xa'))

check('textSimilarity normalizes case and collapses whitespace',
  guard.textSimilarity('你好世界  Hello', '你好世界 hello') === 1)

check('textSimilarity unrelated CJK texts ≈ 0',
  guard.textSimilarity('这条线是不是正常的', '关闭服务器电源') < 0.15)

check('optionLabelsOf extracts labels and skips empties',
  JSON.stringify(guard.optionLabelsOf({ questions: [
    { options: [{ label: '甲' }, { label: '' }, { description: 'no label' }] },
    { options: [{ label: '乙' }] },
  ] })) === JSON.stringify(['甲', '乙']))

check('parseAnsweredCard reads canonical value first',
  (() => {
    const parsed = guard.parseAnsweredCard({ value: { answers: [{ id: 'q', selected: ['甲'] }] } })
    return parsed !== undefined && JSON.stringify(parsed.labels) === JSON.stringify(['甲'])
      && parsed.value.answers[0].selected[0] === '甲'
  })())

check('parseAnsweredCard falls back to rendered content JSON',
  (() => {
    const parsed = guard.parseAnsweredCard({ content: [
      { type: 'text', text: 'not json' },
      { type: 'text', text: JSON.stringify({ answers: [{ id: 'q', selected: ['乙', '丙'] }] }) },
    ] })
    return parsed !== undefined && JSON.stringify(parsed.labels) === JSON.stringify(['乙', '丙'])
  })())

check('parseAnsweredCard undefined when nothing parses',
  guard.parseAnsweredCard({ content: [{ type: 'text', text: 'nope' }] }) === undefined
    && guard.parseAnsweredCard({}) === undefined)

// ---------------------------------------------------------------------------
// Tier C additions — P2-A integration on the mini-pipeline
// ---------------------------------------------------------------------------

/** A realistic two-question card shaped like the 2026-12-01 incident cards. */
function incidentCard(variant) {
  const direction = {
    id: 'direction',
    header: variant.directionHeader,
    question: variant.directionQuestion,
    multiSelect: false,
    options: [
      { label: '两线并行（推荐）', description: variant.descA },
      { label: '直接开 84 组闭环', description: variant.descB },
      { label: '先扫阈值再开 84 组', description: variant.descC },
    ],
  }
  const tier = {
    id: 'test_tier',
    header: '测试档',
    question: variant.tierQuestion,
    multiSelect: false,
    options: [
      { label: 'minimal（推荐）', description: '按约定检查项判定。' },
      { label: 'full', description: '每节点全量回归。' },
    ],
  }
  return { questions: [direction, tier] }
}

const CARD_V1 = incidentCard({
  directionHeader: '本轮主线',
  directionQuestion: '「继续回归」这一轮先跑哪条线？回归线只剩阈值敏感性扫描这个尾巴，而 84 组闭环是文档写明的下一站。',
  descA: '阈值敏感性扫描与 84 组数据探测互不依赖、同时开工。',
  descB: '按 PLAN_84 五步直接开工。',
  descC: '9 组参数 × 20 case 纯数值跑批。',
  tierQuestion: '本项目测试档用哪档？',
})

const CARD_V2 = incidentCard({
  directionHeader: '本轮方向',
  directionQuestion: '「继续回归」本轮先跑哪条线？回归线已验收但剩阈值敏感性扫描尾巴；84 组闭环是文档写明的下一站，数据探测与阈值扫描互不依赖。',
  descA: '互不依赖、同时开工，总耗时最短。',
  descB: '门控参数沿用 a14 单例调参值。',
  descC: '回归线彻底关账后新课题开工。',
  tierQuestion: '本项目的测试档用哪档？影响每个节点收口时的验收强度。',
})

const PLAN_CARD_A = { questions: [
  { id: 'plan', header: '方案确认', question: '以上 7 节点拆活方案是否照此落图？', options: [
    { label: '确认，落图并起跑（推荐）', description: '落图并起跑。' },
    { label: '要调整', description: '回复里说明。' },
  ] },
  { id: 'cycle', header: '归线', question: '归线方式：开两条线还是一条线管全部？', options: [
    { label: '两条线（推荐）', description: '分线互不拖。' },
    { label: '单线管全图', description: '少一个管理面。' },
  ] },
] }

/** Blocking-ask tools + body-run counter wired through the mini-pipeline. */
function makeBlockingAsk(pipeRef, holdRef) {
  return {
    name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() {
      pipeRef.bodyRuns += 1
      return holdRef.promise
    },
  }
}

/** Drain pending microtasks + one macrotask turn so a held body is observably pending. */
function drainPending() {
  return new Promise(resolve => setImmediate(() => setImmediate(resolve)))
}

const REPLAY_TIMEOUT = Symbol('card-replay-timeout')

/**
 * Await a replay run, failing fast with a sentinel if it does not settle
 * promptly. The timeout is always cleared, so a replay success adds no wait
 * and cannot keep the process alive.
 */
async function settleWithin(promise, ms = 2000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise(resolve => {
        timer = setTimeout(() => resolve(REPLAY_TIMEOUT), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// C12 — P2-A: answered card + variant re-ask ⇒ answer replayed, body not re-run.
{
  section('C12: P2-A answered-replay of a variant re-ask (the incident loop)')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c12-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)

  const runA = pipe.run({ callId: 'q1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  check('first card is pending on the blocking body', state.bodyRuns === 1)
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  const resultA = await runA
  check('first card settles normally', resultA.isError === false
    && !JSON.stringify(resultA.content).includes('tool-ledger-guard'))

  const runB = pipe.run({ callId: 'q2', name: 'ask_user_question', arguments: CARD_V2, agent })
  const resultB = await settleWithin(runB)
  check('variant re-ask resolves without re-prompting the user', resultB !== REPLAY_TIMEOUT)
  check('variant re-ask does NOT execute the body', state.bodyRuns === 1)
  check('replayed answer is the user\'s original choice',
    resultB !== REPLAY_TIMEOUT && resultB.isError === false
      && JSON.stringify(resultB.value).includes('两线并行（推荐）'))
  check('answered-replay banner leads the result',
    resultB !== REPLAY_TIMEOUT && resultB.content[0]?.type === 'text'
      && resultB.content[0].text.startsWith('[tool-ledger-guard] answered-replay: NOT re-asked.'))
  check('banner names first_answered_at and original_call_id',
    resultB !== REPLAY_TIMEOUT && resultB.content[0].text.includes('first_answered_at:')
      && resultB.content[0].text.includes('original_call_id: q1'))
  rmSync(tmp, { recursive: true, force: true })
  if (resultB === REPLAY_TIMEOUT) throw new Error('C12: variant re-ask did not settle within 2000ms')
}

// C13 — P2-A window expiry: an old answered card does not hijack a fresh ask.
{
  section('C13: P2-A window expiry returns the card to normal execution')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c13-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { cardAnswerWindowMs: 1200 })
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 'r1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  // Expire the answer window deterministically: the guard compares the
  // entry's settle time against Date.now(), so jump the test clock past the
  // configured 1200ms window instead of waiting on a real timer.
  const originalDateNow = Date.now
  // Swap in a FRESH blocking hold: after expiry the re-ask must execute the
  // body again and wait on the user like any new card.
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  let runB
  let settledB = false
  try {
    Date.now = () => originalDateNow() + 1300
    runB = pipe.run({ callId: 'r2', name: 'ask_user_question', arguments: CARD_V2, agent })
    runB.then(() => { settledB = true }, () => { settledB = true })
    await drainPending()
    check('expired answered card does not block the fresh ask', !settledB && state.bodyRuns === 2)
  } finally {
    Date.now = originalDateNow
  }
  holdB.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C14 — P2-A different intent: direction answered, plan card asks fresh.
{
  section('C14: P2-A does not replay across materially different questions')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c14-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 's1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 's2', name: 'ask_user_question', arguments: PLAN_CARD_A, agent })
  let settledB = false
  runB.then(() => { settledB = true }, () => { settledB = true })
  await drainPending()
  check('different-intent card executes fresh (blocks on the user)', !settledB && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'plan', selected: ['确认，落图并起跑（推荐）'] }, { id: 'cycle', selected: ['两条线（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C15 — P2-A safety gate: the chosen label must exist in the new card's options.
{
  section('C15: P2-A skips replay when the answered label is not among the new options')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c15-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 't1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  const cardChangedOptions = incidentCard({
    directionHeader: '本轮方向',
    directionQuestion: '「继续回归」本轮先跑哪条线？回归线已验收但剩阈值敏感性扫描尾巴；84 组闭环是文档写明的下一站。',
    descA: '互不依赖、同时开工。',
    descB: '门控参数沿用 a14 单例调参值。',
    descC: '回归线彻底关账后新课题开工。',
    tierQuestion: '本项目的测试档用哪档？',
  })
  cardChangedOptions.questions[0].options = [
    { label: '先扫阈值再开 84 组', description: '换一组选项。' },
    { label: '直接开 84 组闭环', description: '换一组选项。' },
  ]
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 't2', name: 'ask_user_question', arguments: cardChangedOptions, agent })
  let settledB = false
  runB.then(() => { settledB = true }, () => { settledB = true })
  await drainPending()
  check('chosen-label-absent card executes fresh (replay would be wrong)', !settledB && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'direction', selected: ['先扫阈值再开 84 组'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C16 — P2-A intervening dispatch: work between settle and re-ask ⇒ no replay.
{
  section('C16: P2-A intervening-activity gate (deliberate re-ask after work)')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c16-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 'u1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  // The model does real work in between (it SAW the answer)…
  await pipe.run({ callId: 'u2', name: 'bash', arguments: { command: 'echo working' }, agent })
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 'u3', name: 'ask_user_question', arguments: CARD_V2, agent })
  let settledB = false
  runB.then(() => { settledB = true }, () => { settledB = true })
  await drainPending()
  check('re-ask after intervening work executes fresh (deliberate, not a lost-answer loop)',
    !settledB && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C17 — P2-A annotate mode: the card issues, but the result carries the warning.
{
  section('C17: P2-A annotate mode stamps card-answer-near-duplicate')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c17-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { cardAnswerReplay: 'annotate' })
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 'v1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 'v2', name: 'ask_user_question', arguments: CARD_V2, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  check('annotate mode lets the variant card issue', state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  const resultB = await runB
  check('annotate mode stamps the near-duplicate warning',
    resultB.isError === false
      && resultB.content.some(block => block.type === 'text' && block.text.startsWith('[card-answer-near-duplicate]')))
  rmSync(tmp, { recursive: true, force: true })
}

// C18 — P2-A off mode: fully inert.
{
  section('C18: P2-A off mode is fully inert')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c18-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { cardAnswerReplay: 'off' })
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const runA = pipe.run({ callId: 'w1', name: 'ask_user_question', arguments: CARD_V1, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runA
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 'w2', name: 'ask_user_question', arguments: CARD_V2, agent })
  let settledB = false
  runB.then(() => { settledB = true }, () => { settledB = true })
  await drainPending()
  check('off mode re-prompts the user (old behavior)', !settledB && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
  await runB
  rmSync(tmp, { recursive: true, force: true })
}

// C19 — P2-A' stale-write hint: failed edit on a recently-written file gets
// the "your own earlier write changed this" annotation.
{
  section("C19: stale-write hint on failed edit of a recently-written file")
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c19-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  // An edit tool that fails the classic way (old_string not found).
  let editRuns = 0
  tools.set('edit', {
    name: 'edit',
    output: { render: (args) => [{ type: 'text', text: `edited ${args.file_path}` }] },
    async execute(args) {
      editRuns += 1
      throw new Error(`old_string was not found in ${args.file_path}`)
    },
  })
  const pipe = new MiniPipeline(ctx, tools)
  // The agent successfully WRITES the file (recorded in the ledger)…
  const w = await pipe.run({ callId: 'x1', name: 'write', arguments: { file_path: 'g.txt', content: 'v1\n' }, agent })
  check('write settles normally', w.isError === false)
  // …then edits against a STALE mental model — the edit fails.
  const e = await pipe.run({ callId: 'x2', name: 'edit', arguments: { file_path: 'g.txt', old_string: 'ghost text' }, agent })
  check('stale edit fails as expected', e.isError === true)
  check('failed edit carries the stale-write hint',
    e.content.some(block => block.type === 'text' && block.text.startsWith('[tool-ledger-guard] stale-write-suspected')))
  check('hint names the prior write call and reads back advice',
    e.content.some(block => block.type === 'text'
      && block.text.includes('prior_call_id: x1') && block.text.includes('read it back')))
  check('hint carries the CURRENT on-disk fingerprint',
    e.content.some(block => block.type === 'text' && block.text.includes('[fingerprint]')))
  // A failed edit on a file the agent NEVER wrote gets no hint.
  const e2 = await pipe.run({ callId: 'x3', name: 'edit', arguments: { file_path: 'never-written.txt', old_string: 'ghost' }, agent })
  check('failed edit on unwritten file has no stale-write hint',
    e2.isError === true && !JSON.stringify(e2.content).includes('stale-write-suspected'))
  rmSync(tmp, { recursive: true, force: true })
}

// C20 — P2-A' off mode: failed edits carry no hint.
{
  section("C20: stale-write hint off mode is inert")
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c20-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, { staleWriteHint: 'off' })
  const tools = makeTools(tmp)
  tools.set('edit', {
    name: 'edit',
    output: { render: (args) => [{ type: 'text', text: `edited ${args.file_path}` }] },
    async execute(args) { throw new Error(`old_string was not found in ${args.file_path}`) },
  })
  const pipe = new MiniPipeline(ctx, tools)
  await pipe.run({ callId: 'y1', name: 'write', arguments: { file_path: 'h.txt', content: 'v1\n' }, agent })
  const e = await pipe.run({ callId: 'y2', name: 'edit', arguments: { file_path: 'h.txt', old_string: 'ghost' }, agent })
  check('off mode: failed edit has no stale-write hint',
    e.isError === true && !JSON.stringify(e.content).includes('stale-write-suspected'))
  rmSync(tmp, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// P2-A v1.3.0 — fuzzy option-label mapping (the 12·1 night dual-card shape:
// the re-ask rewrote BOTH the question and every option label, so the v1.2.0
// exact-label gate was penetrated and the user answered twice). Rule shape:
// exact matches stay verbatim; anything else must be a UNIQUE clear best
// (runner-up behind LABEL_MAP_AMBIGUITY_MARGIN, at/above the floor); every
// chosen label must map or the card is NOT replayed; the replayed answer's
// selected labels are rewritten to the new card's real options.
// ---------------------------------------------------------------------------

section('Tier A: v1.3.0 fuzzy label mapping helpers (mapSelectedLabel, mapAnsweredCard)')

check('mapSelectedLabel uses an exact match verbatim without guessing',
  (() => {
    const mapped = guard.mapSelectedLabel('两条线（推荐）', ['两条线（推荐）', '单线管全图'])
    return mapped !== undefined && mapped.exact === true
      && mapped.label === '两条线（推荐）' && mapped.sim === 1
  })())

check('mapSelectedLabel maps a unique isolated best (the 12·1 night post pair)',
  (() => {
    const mapped = guard.mapSelectedLabel('先真实使用验证 v1.2.0（推荐）', [
      '先在真实会话冒烟验收（推荐）', '补变体子 agent 派发守卫', '补同目标变体写入注记', '追根病 P2-C（harness/网关层）',
    ])
    return mapped !== undefined && mapped.exact === false
      && mapped.label === '先在真实会话冒烟验收（推荐）'
      && mapped.sim >= guard.LABEL_MAP_AMBIGUITY_MARGIN && mapped.sim < 1
  })())

check('mapSelectedLabel refuses matches below the similarity floor',
  guard.mapSelectedLabel('两线并行（推荐）', ['先扫阈值再开 84 组', '直接开 84 组闭环']) === undefined)

check('mapSelectedLabel refuses ties (several options close in score, no unique winner)',
  guard.mapSelectedLabel('两条线', ['两条线并行推进', '两条线分开推进', '单线管全部']) === undefined)

check('mapSelectedLabel refuses empty pools, empty and non-string labels',
  guard.mapSelectedLabel('任意', []) === undefined
    && guard.mapSelectedLabel('', ['甲']) === undefined
    && guard.mapSelectedLabel(42, ['甲']) === undefined
    && guard.mapSelectedLabel('甲', 'not-an-array') === undefined)

check('mapAnsweredCard keeps verbatim labels unmapped-out (identity case records no mapping)',
  (() => {
    const card = { questions: [
      { id: 'q', header: 'H', question: '同一意图？', options: [{ label: '两条线并行（推荐）' }, { label: '单线' }] },
    ] }
    const answers = { answers: [{ id: 'q', selected: ['两条线并行（推荐）'] }] }
    const mapped = guard.mapAnsweredCard(card, answers, card)
    return mapped !== undefined && mapped.mapping.length === 0
      && mapped.value.answers[0].selected[0] === '两条线并行（推荐）'
  })())

check('mapAnsweredCard refuses a choice with no mappable option',
  (() => {
    const oldCard = { questions: [
      { id: 'q', header: 'H', question: '同一意图？', options: [{ label: '两线并行（推荐）' }] },
    ] }
    const newCard = { questions: [
      { id: 'q', header: 'H', question: '同一意图？', options: [{ label: '完全无关的一个选项' }] },
    ] }
    const answers = { answers: [{ id: 'q', selected: ['两线并行（推荐）'] }] }
    return guard.mapAnsweredCard(oldCard, answers, newCard) === undefined
  })())

check('mapAnsweredCard refuses mismatched question counts and unknown answer ids',
  (() => {
    const oneQ = { questions: [{ id: 'a', options: [{ label: '甲' }] }] }
    const twoQ = { questions: [{ id: 'a', options: [{ label: '甲' }] }, { id: 'b', options: [{ label: '乙' }] }] }
    return guard.mapAnsweredCard(oneQ, { answers: [{ id: 'a', selected: ['甲'] }] }, twoQ) === undefined
      && guard.mapAnsweredCard(twoQ, { answers: [{ id: 'zz', selected: ['甲'] }] }, twoQ) === undefined
  })())

// C22 — mapping ambiguity: gate ③ passes (intent 0.697) but the old choice
// sits equidistant between two rewritten labels (0.500/0.500 tie, no unique
// winner) ⇒ NO replay; the card issues fresh. A genuinely new question also
// still passes through.
{
  section('C22: ambiguous mapping does not replay; a true new question passes')
  const tmp = mkdtempSync(join(tmpdir(), 'tlg-c22-'))
  const ctx = stubCtx(tmp)
  guard.apply(ctx, {})
  const tools = makeTools(tmp)
  const state = { bodyRuns: 0 }
  const holdA = new PromiseWithResolvers()
  tools.set('ask_user_question', makeBlockingAsk(state, holdA))
  const pipe = new MiniPipeline(ctx, tools)
  const ambiguousOldCard = { questions: [{ id: 'loop_mode', header: '推进方式', multiSelect: false,
    question: '后续推进方式选哪种？当前两条候选线都在等待参数确认，差别只在管理粒度与节奏。',
    options: [{ label: '两条线', description: 'A/B 两线分开推进。' }, { label: '单线管全图', description: '一条线管全部。' }] }] }
  const ambiguousNewCard = { questions: [{ id: 'loop_mode', header: '推进方式', multiSelect: false,
    question: '后续推进方式选哪种？两条候选线都在等参数确认，差异只在管理粒度与推进节奏。',
    options: [{ label: '两条线并行推进', description: '两线分开互不拖。' }, { label: '两条线分开推进', description: '节奏由各线自定。' }] }] }
  // Precondition made explicit: intent gate ③ passes — the decisive gate is
  // the ambiguous label mapping, not a weak intent match.
  check('ambiguity fixture clears the intent gate (sim >= 0.35)',
    guard.textSimilarity(guard.cardIntentText(ambiguousOldCard), guard.cardIntentText(ambiguousNewCard)) >= 0.35)
  const runA = pipe.run({ callId: 'pa1', name: 'ask_user_question', arguments: ambiguousOldCard, agent })
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
  holdA.resolve({ answers: [{ id: 'loop_mode', selected: ['两条线'] }] })
  await runA
  const holdB = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdB.promise } })
  const runB = pipe.run({ callId: 'pa2', name: 'ask_user_question', arguments: ambiguousNewCard, agent })
  let settledB = false
  runB.then(() => { settledB = true }, () => { settledB = true })
  await drainPending()
  check('ambiguous mapping issues the card fresh (no replay, user decides)',
    !settledB && state.bodyRuns === 2)
  holdB.resolve({ answers: [{ id: 'loop_mode', selected: ['两条线并行推进'] }] })
  await runB
  const holdC = new PromiseWithResolvers()
  tools.set('ask_user_question', { name: 'ask_user_question',
    output: { render: (_args, value) => [{ type: 'text', text: `answer: ${JSON.stringify(value)}` }] },
    async execute() { state.bodyRuns += 1; return holdC.promise } })
  const freshCard = { questions: [{ id: 'brand_new', header: '新话题', multiSelect: false,
    question: '一个之前从未问过的新问题：是否把文档目录重建？',
    options: [{ label: '重建（推荐）' }, { label: '不重建' }] }] }
  const runC = pipe.run({ callId: 'pa3', name: 'ask_user_question', arguments: freshCard, agent })
  let settledC = false
  runC.then(() => { settledC = true }, () => { settledC = true })
  await drainPending()
  check('a genuinely new question still executes fresh', !settledC && state.bodyRuns === 3)
  holdC.resolve({ answers: [{ id: 'brand_new', selected: ['不重建'] }] })
  await runC
  rmSync(tmp, { recursive: true, force: true })
}

// C23 — cardLabelMapping 'off': an exact-label variant pair (labels identical,
// wording differs) still replays.
{
  section("C23: cardLabelMapping 'off' keeps exact-label replay")
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tlg-c23b-'))
    const ctx = stubCtx(tmp)
    guard.apply(ctx, { cardLabelMapping: 'off' })
    const tools = makeTools(tmp)
    const state = { bodyRuns: 0 }
    const holdA = new PromiseWithResolvers()
    tools.set('ask_user_question', makeBlockingAsk(state, holdA))
    const pipe = new MiniPipeline(ctx, tools)
    const runA = pipe.run({ callId: 'ob1', name: 'ask_user_question', arguments: CARD_V1, agent })
    await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
    holdA.resolve({ answers: [{ id: 'direction', selected: ['两线并行（推荐）'] }, { id: 'test_tier', selected: ['minimal（推荐）'] }] })
    await runA
    const runB = pipe.run({ callId: 'ob2', name: 'ask_user_question', arguments: CARD_V2, agent })
    const resultB = await settleWithin(runB)
    check("'off' still replays the exact-label variant (v1.2.0 replay intact)",
      resultB !== REPLAY_TIMEOUT && state.bodyRuns === 1
        && JSON.stringify(resultB.value).includes('两线并行（推荐）'))
    rmSync(tmp, { recursive: true, force: true })
    if (resultB === REPLAY_TIMEOUT) throw new Error("C23: variant re-ask did not settle within 2000ms")
  }
}
