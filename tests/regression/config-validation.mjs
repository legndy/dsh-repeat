// Tier D — fail-loud config validation (base + P2-A additions).
import { guard, check, section, stubCtx } from './harness.mjs'
// ---------------------------------------------------------------------------
// Tier D additions — P2-A fail-loud validation
// ---------------------------------------------------------------------------

check('cardAnswerReplay bogus throws', (() => {
  try { guard.apply(stubCtx(), { cardAnswerReplay: 'maybe' }); return false } catch { return true }
})())
check('cardAnswerSimilarity below 0.3 throws', (() => {
  try { guard.apply(stubCtx(), { cardAnswerSimilarity: 0.2 }); return false } catch { return true }
})())
check('cardAnswerWindowMs < 1000 throws', (() => {
  try { guard.apply(stubCtx(), { cardAnswerWindowMs: 500 }); return false } catch { return true }
})())
check('staleWriteHint bogus throws', (() => {
  try { guard.apply(stubCtx(), { staleWriteHint: 'deny' }); return false } catch { return true }
})())
check('staleWriteWindowMs < 1000 throws', (() => {
  try { guard.apply(stubCtx(), { staleWriteWindowMs: 500 }); return false } catch { return true }
})())
check('cardLabelMapping bogus throws', (() => {
  try { guard.apply(stubCtx(), { cardLabelMapping: 'exact' }); return false } catch { return true }
})())
check('cardLabelMapSimilarity below 0.05 throws', (() => {
  try { guard.apply(stubCtx(), { cardLabelMapSimilarity: 0.04 }); return false } catch { return true }
})())
check('cardLabelMapSimilarity above 1 throws', (() => {
  try { guard.apply(stubCtx(), { cardLabelMapSimilarity: 1.5 }); return false } catch { return true }
})())

// ---------------------------------------------------------------------------
// Tier D — fail-loud validation
// ---------------------------------------------------------------------------

section('Tier D: config validation fails loud')

check('replayAfter < 2 throws', (() => {
  try { guard.apply(stubCtx(), { replayAfter: 1 }); return false } catch { return true }
})())
check('replayMode bogus throws', (() => {
  try { guard.apply(stubCtx(), { replayMode: 'sometimes' }); return false } catch { return true }
})())
check('reanchorAfter < 3 throws', (() => {
  try { guard.apply(stubCtx(), { reanchorAfter: 2 }); return false } catch { return true }
})())
check('destructiveGuard bogus throws', (() => {
  try { guard.apply(stubCtx(), { destructiveGuard: 'maybe' }); return false } catch { return true }
})())

section('Tier D: v2.0.0 fail-loud validation')

check('readReplayMode bogus throws', (() => {
  try { guard.apply(stubCtx(), { readReplayMode: 'sometimes' }); return false } catch { return true }
})())
check('readReplayWindowMs < 1000 throws', (() => {
  try { guard.apply(stubCtx(), { readReplayWindowMs: 500 }); return false } catch { return true }
})())
check('readReplayTools non-array throws', (() => {
  try { guard.apply(stubCtx(), { readReplayTools: 'read' }); return false } catch { return true }
})())
check('receiptCheck bogus throws', (() => {
  try { guard.apply(stubCtx(), { receiptCheck: 'replay' }); return false } catch { return true }
})())
check('receiptWindowMs negative throws', (() => {
  try { guard.apply(stubCtx(), { receiptWindowMs: -1 }); return false } catch { return true }
})())
check('receiptMaxItems < 1 throws', (() => {
  try { guard.apply(stubCtx(), { receiptMaxItems: 0 }); return false } catch { return true }
})())
