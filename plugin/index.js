/**
 * tool-ledger-guard — per-agent tool-call ledger with same-signature replay,
 * mutation fingerprints, user-card idempotency, answered-card variant replay,
 * destructive-command near-duplicate annotation, and an escalated re-anchor
 * notice.
 *
 * WHY THIS EXISTS (see dsh_repeat/PHENOMENON.md):
 * Upstream jitter can make a model re-issue a tool call whose result it never
 * saw ("executed but the model doesn't know"). The shipped repeat-tool-reminder
 * only warns at thresholds [3,5,8] and never replays. This plugin:
 *   P1a  replays the cached canonical outcome from the 2nd (configurable)
 *        CONSECUTIVE same-signature call without re-executing the tool body;
 *   P1b  appends an on-disk fingerprint (md5/bytes/lines) to mutating tool
 *        results so a lost result becomes detectable on the next read;
 *   P3   suppresses a second ask_user_question card while one is pending;
 *   P2-A replays an ANSWERED card's answer onto a near-identical re-ask
 *        (the "answered but the model never saw it" loop: the user re-fills
 *        the same card because the model regenerated it with variant wording;
 *        see dsh_repeat/PHENOMENON_2_ASK_ANSWER_LOST.md). Since v1.3.0 the
 *        answer's chosen labels are FUZZY-MAPPED onto a re-ask whose option
 *        labels were also reworded (both question and options rewritten —
 *        the 12·1 night dual-card shape), and the replayed selected labels
 *        are rewritten to the new card's real options;
 *   §6   annotates near-duplicate destructive shell commands (variant-replay
 *        guard, annotate-first; `deny` mode is opt-in);
 *   P0*  escalates to an explicit re-anchor notice when repeats continue even
 *        though results were replayed — the signature of results being lost
 *        between harness and model.
 *   v2.0.0 raises both guards from per-tool patches to mechanism level:
 *   A    clean-view settlement watchdog (docs/CLEAN-VIEW-WATCHDOG.md): at
 *        every final model request the plugin folds the persisted session event
 *        stream and diffs it against the actual outgoing messages array —
 *        `llm/stream`'s `options.messages`, the exact view handed to the
 *        adapter (pre-step only pins the session/agent/step context; the
 *        authoritative check runs when the loop has assembled the request).
 *        A settlement that really happened but is absent from that full view
 *        (a settled `tool/call` whose result is missing — card answers
 *        included, the mechanism knows no tool names — or a persisted user
 *        steer message) is handled entirely OUTSIDE the model: gaps are
 *        reported only to the operator log (once per gap, plus a
 *        persistent-gap alert after ESCALATION_AGING_LIMIT consecutive
 *        observed steps; a step whose request view shows the item resets it).
 *        The v3.2.0 P0 fix REMOVED the former silent-repair writer: it pushed
 *        tool-role messages into the pre-step delta, and the loop admits every
 *        delta message verbatim as a `user/message` session event, so each
 *        repair landed on disk as a role-illegal user message that breaks
 *        restart/resume/fork validation (lib/settlement.js header has the
 *        evidence trail). No receipt, missing-item list, resend coaching,
 *        retry count, repair content, or diagnostic narrative ever enters the
 *        model context; healthy rounds stay perfectly quiet.
 *   B    read-class windowed replay (读类窗口回放): same-signature calls on
 *        read-only tools (default read/grep/glob) replay the cached outcome
 *        within a window regardless of chain continuity (the A-B-A shape),
 *        bounded by hard red lines — the replayExclude list outranks
 *        everything, shell/fingerprint (mutating-class) tools never enter
 *        the window path, the freshness gate still releases externally
 *        changed targets, and a user interjection after the settlement makes
 *        a repeat intent instead of a lost loop.
 *   F    side-effect window fold (v2.2.0, 副作用轮窗折叠): a same-signature
 *        call on a side-effect tool (shell + fs mutators + spawn/send/
 *        schedule/task-board tools) whose FIRST settlement is inside the
 *        fold window AND after this agent's latest user interjection folds
 *        to the first outcome WITHOUT re-execution, even when the P1a chain
 *        was broken by interleaved calls — the amplifier-duplicate shape
 *        (one model intent, N arrivals in one round) now executes exactly
 *        once. 'fold' stamps a model-visible "already ran" banner; 'off'
 *        records only.
 *   G    declaration stream observability (v2.2.1, 宣告流观测):
 *        component A watches agent/assistant-stream and classifies every
 *        attempt per the SEND-SIDE-20261217 five-silence taxonomy (empty
 *        shell / stream cut / unclosed or orphan blocks / abandoned /
 *        healthy) into ~/.dsh/logs/tool-ledger-guard-stream.log (JSONL);
 *        component B lints the declaration-tail shape (declared action +
 *        zero tool calls — the #290/#295 shapes) at agent/turn-stopping and
 *        steers ONE rate-limited continuation reminder (the documented
 *        objection path — the machine re-reads its inbox and continues);
 *        component C injects ONE persistent pre-step discipline notice.
 * Pairing guarantees for dangling tool_use (crash/fork/step-failure) are
 * NATIVE to DSH via @deepseek-ai/dsh-session repair (ToolCallRecovery,
 * interruptedTurnClosers, buildForkSeed) — this plugin does not duplicate them.
 *
 * All integration goes through public waterfall seams (`tools/pre-execute`,
 * `tools/execute` around-dispatch, `tools/post-execute`, `tools/result`) and
 * `agent/pre-step` — exactly the seams used by the shipped
 * dsh-repeat-tool-reminder and dsh-tool-call-timeout-policy plugins. There is
 * NO patched harness source; the plugin survives DSH upgrades unchanged.
 *
 * Layout: index.js is the entry + assembly — the plugin identity, the
 * wire-recovery bridge, the replay banners, and apply(ctx) (every seam
 * registration) live here. The pure subsystems live in ./lib/* and are
 * re-exported below, so the public export surface and every importer path
 * stay unchanged: hotfix-probe (field detection), config (schema),
 * signature (call signature + fingerprints), card-similarity (intent and
 * label matching), settlement (fold / receipt / operator aging / annex /
 * wire recovery), guard-state (state factory + guard predicates),
 * turn-end (v3 TURN_END protocol), declaration-lint (Feature G stack).
 *
 * v3.5.0 adds the settings page: the operator-facing switches are volatile
 * Config fields (plugin/lib/client.js renders them, DSH's settings service
 * projects and persists them), and this file reads every one of them LIVE at
 * the seams — a saved switch applies to the next request/turn with no
 * restart. The boot snapshot stays the fail-loud validation floor.
 *
 * v3.6.0 makes the switches fully BIDIRECTIONAL: the same-signature family
 * on the page now covers the whole guard (chain replay, read-class window
 * replay, side-effect fold + the shared exclusion list, each mode hot), the
 * TURN_END protocol section carries dynamic text (off renders nothing, a
 * page flip teaches the marker from the next request), and the recovery
 * tool's registration follows the live v3Mode/fallbackContinue state —
 * switched off it leaves the request declarations entirely; switched back
 * on it re-registers without a remount. Env TLG_V3 / TLG_DISABLE remain
 * boot-level overrides.
 *
 * @module @local/tool-ledger-guard
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir as osHomedir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'

import {
  canonicalizeArguments,
  signatureKey,
  wildcardToRegExp,
  extractTargetPath,
  fingerprintFileSync,
  fingerprintLine,
} from './lib/signature.js'
import {
  commandSimilarity,
  normalizeCommand,
  cardIntentText,
  textSimilarity,
  createIntentText,
  optionLabelsOf,
  parseAnsweredCard,
  mapAnsweredCard,
} from './lib/card-similarity.js'
import {
  previewArguments,
  freshnessNote,
  ESCALATION_AGING_LIMIT,
  receiptTimeIso,
  publishSessionToRecoverySlot,
  lookupRecoveredResult,
  buildSettlementReceipt,
} from './lib/settlement.js'
import { createGuardState, SHELL_TOOLS, matchAny, modeAllowsReplay } from './lib/guard-state.js'
import { probeHotfixPresence, resolveHotfixPresent } from './lib/hotfix-probe.js'
import {
  V3_SECTION_NAME,
  V3_SECTION_ORDER,
  V3_SECTION_TEXT,
  wrapStreamForMarker,
  buildTurnEndNudgeMessage,
} from './lib/turn-end.js'
import {
  agentTag,
  isDeclarationNoticeMessage,
  buildDeclarationNoticeMessage,
  observeAssistantStreamFrame,
  lintDeclarationTail,
  lintDeclarationTailFromMessages,
} from './lib/declaration-lint.js'
import {
  RECOVERY_TOOL_NAME,
  buildRecoveryToolDefinition,
  recordLoopStep,
  wrapStreamForFallback,
} from './lib/fallback-continue.js'

export const name = 'tool-ledger-guard'

/** Cordis service dependencies. */
export const inject = ['tools']

// ---------------------------------------------------------------------------
// Plugin apply — the entire harness glue (five ctx.on registrations)
// ---------------------------------------------------------------------------

// v2.1.9 — wire-result recovery bridge: the dsh-llm-deepseek pairing hook
// calls this single slot on wire loss. Epoch increments per module load so
// a stale post-reload reference fails the epoch check instead of invoking
// a dead closure (anti-ABA). Pure passthrough: callers supply the session
// they already hold at the pairing-failure point; miss → placeholder path.
const __recoveryEpoch = ((globalThis.__dshWireResultRecovery?.epoch ?? 0) | 0) + 1
globalThis.__dshWireResultRecovery = {
  epoch: __recoveryEpoch,
  session: undefined,
  fn(callId) { return lookupRecoveredResult(this.session, callId) },
  lookup(session, callId) { return lookupRecoveredResult(session, callId) },
}

/** The replay banner prepended to a cached result's content. */
function replayBanner(entry, nowIso) {
  // v2.1.7 — slimmed from ~700ch: the guidance lines duplicated the receipt
  // header, and in a wedge the banner-stamped outcome becomes the receipt's
  // bodyPreview, where the old banner ate ~700 of ~730 chars (fixing-session
  // quantification; WEDGE-EVIDENCE-20261208). Identity fields stay (tests
  // assert the prefix and first_executed_at / original_call_id); freshness
  // note stays (C34 semantics); the '>> outcome:' terminal marker lets
  // stripReplayBanner recover the content part deterministically.
  return [
    '[tool-ledger-guard] replayed: NOT re-executed.',
    `first_executed_at: ${entry.firstAtIso} | original_call_id: ${entry.firstCallId} | replayed_at: ${nowIso}`,
    freshnessNote(entry),
    '>> outcome:',
  ].join(' ')
}

/**
 * The Feature F banner prepended to a folded side-effect duplicate's result:
 * the first outcome stands; the duplicate was NOT re-executed.
 */
function sideEffectFoldBanner(entry, nowIso) {
  return [
    '[tool-ledger-guard] side-effect fold: NOT re-executed — this exact action already ran in this round.',
    `first_executed_at: ${entry.firstAtIso} | original_call_id: ${entry.firstCallId} | folded_at: ${nowIso}`,
    'The outcome below is the FIRST execution\'s result and stands as the only effect.',
    'Do not re-issue this call; for a genuinely new action change the arguments materially or wait for fresh user input.',
    '>> outcome:',
  ].join(' ')
}

/**
 * The P2-A banner prepended to an answered card's replayed answer: the model
 * re-issued a near-identical card and is served the user's existing choice.
 */
function answeredReplayBanner(info, nowIso) {
  const at = info?.atIso ?? 'unknown'
  const originalCallId = info?.callId ?? 'unknown'
  const percent = typeof info?.sim === 'number' ? Math.round(info.sim * 100) : '?'
  const mapping = Array.isArray(info?.mapping) ? info.mapping : []
  const mappingParts = mapping.map(item =>
    `"${item.from}" → "${item.to}" (${typeof item.sim === 'number' ? Math.round(item.sim * 100) : '?'}%)`)
  const lines = [
    '[tool-ledger-guard] answered-replay: NOT re-asked.',
    `This same question was already answered by the user at ${at}`,
    `(original call ${originalCallId}, intent similarity ${percent}%);`,
    'the answer below is that user\'s actual choice, not a new answer.',
    'Do not re-issue this card — proceed with the answer.',
    'If you genuinely need a fresh decision, ask a materially different question.',
  ]
  if (mapping.length > 0) {
    lines.push(
      'The re-ask reworded the option labels; each chosen label below was mapped onto',
      'this card\'s options by text similarity, and the replayed answers carry the new',
      'card\'s real labels — same user decision, reworded options (verify before relying).')
  }
  lines.push(`first_answered_at: ${at} | original_call_id: ${originalCallId} | replayed_at: ${nowIso}`)
  lines.push(`label_mapping: ${mappingParts.length > 0 ? mappingParts.join(' ; ') : 'none — labels matched verbatim'}`)
  // v2.1.8 — terminal marker: lets stripReplayBanner deterministically cut
  // this banner out of flattened result bodies before they spend the
  // receipt's bodyPreview budget (same contract as the replayed: banner).
  lines.push('>> outcome:')
  return lines.join(' ')
}

const cardDenyReason = (tool, pending) => [
  `a ${tool} card is already awaiting the user's response`,
  `(issued ${pending.atIso}, call ${pending.callId}). Do not re-issue: duplicate cards`,
  'double-prompt the user. Wait for the pending card\'s result, or ask a materially',
  'different question if that is genuinely a new question.',
].join(' ')

/**
 * Install the guard. `config` arrives schemastery-validated (defaults applied)
 * per the loader contract; validation below still fails loud on bad rows.
 * @param ctx - plugin context; listeners are disposed with it.
 * @param config - validated {@link Config}.
 */
export function apply(ctx, config) {
  // v2.3 A/B kill-switch — TLG_DISABLE=1 makes apply() a no-op: no listeners,
  // no receipts, no nudges, no observe writes. Set the env var before DSH
  // starts to A/B the guard's effect on NOEMIT rate (#296 case file).
  if (process.env.TLG_DISABLE === '1') {
    console.warn('[tool-ledger-guard] TLG_DISABLE=1 — pass-through: guard not installed (A/B kill-switch)')
    return
  }
  const cfg = config ?? {}
  // v3.5.0 — settings-exposed switches are volatile Config fields: the
  // settings page writes them without a remount, the loader commits the new
  // values into the running references (loader/volatile-update), and the
  // seams below read them LIVE through the readers defined after `log`.
  // Boot still validates the snapshot fail-loud (unchanged contract); a
  // runtime value that arrives invalid keeps the last good one with an
  // operator warn instead of throwing mid-request.
  const replayAfter = Number(readLive(cfg.replayAfter, 2))
  const replayMode = String(readLive(cfg.replayMode, 'all'))
  const fingerprintTools = StringArray(cfg.fingerprintTools, ['write', 'edit', 'str_replace_editor', 'apply_patch'])
  const fingerprintTargetArgs = StringArray(cfg.fingerprintTargetArgs, ['file_path', 'path'])
  const cardTools = StringArray(cfg.cardTools, ['ask_user_question'])
  const cardPendingPolicy = String(cfg.cardPendingPolicy ?? 'any')
  const reanchorAfter = Number(cfg.reanchorAfter ?? 4)
  const argumentsPreviewChars = Number(cfg.argumentsPreviewChars ?? 300)
  const destructiveGuard = String(cfg.destructiveGuard ?? 'annotate')
  const destructivePatterns = PatternArray(cfg.destructivePatterns, [
    '\\brm\\s+(-[a-zA-Z]+\\s+)*-[a-zA-Z]*[rR]',
    '\\bmv\\s+[^|;&]*(/dev/|\\s/)\\s*$',
    '\\bgit\\s+push\\s+.*--force',
    '\\bgit\\s+reset\\s+--hard',
    '\\bdd\\s+if=',
    '\\bmkfs',
    '\\bchmod\\s+-R\\s+777\\s+/',
    '\\bshred\\s',
    '\\b(diskutil|format)\\s+',
    '\\bDROP\\s+(TABLE|DATABASE|SCHEMA)\\b',
    '\\bTRUNCATE\\s+TABLE\\b',
    '\\b(shutdown|reboot|halt|poweroff)\\b',
  ])
  const destructiveSimilarity = Number(cfg.destructiveSimilarity ?? 0.82)
  const destructiveWindowMs = Number(cfg.destructiveWindowMs ?? 300000)
  const ledgerSize = Number(cfg.ledgerSize ?? 256)
  const cardAnswerReplay = String(cfg.cardAnswerReplay ?? 'replay')
  const cardAnswerWindowMs = Number(cfg.cardAnswerWindowMs ?? 600000)
  const cardAnswerSimilarity = Number(cfg.cardAnswerSimilarity ?? 0.35)
  const cardLabelMapping = String(cfg.cardLabelMapping ?? 'fuzzy')
  const cardLabelMapSimilarity = Number(cfg.cardLabelMapSimilarity ?? 0.2)
  const staleWriteHint = String(cfg.staleWriteHint ?? 'annotate')
  const staleWriteWindowMs = Number(cfg.staleWriteWindowMs ?? 600000)
  // v3.6.0 — both read through readLive: they are volatile settings-page
  // fields now, and the boot snapshot must resolve the reference, not
  // stringify it (the fail-loud validation below still guards the value).
  const readReplayMode = String(readLive(cfg.readReplayMode, 'replay'))
  const sideEffectPolicy = String(readLive(cfg.sideEffectPolicy, 'fold'))
  const sideEffectTools = StringArray(cfg.sideEffectTools, ['subagent', 'subagent_fork', 'send_message', 'schedule_create', 'schedule_edit', 'team_task_create', 'team_task_update', 'team_task_delete'])
  const sideEffectFoldWindowMs = Number(cfg.sideEffectFoldWindowMs ?? 600000)
  const readReplayTools = StringArray(cfg.readReplayTools, ['read', 'grep', 'glob'])
  const readReplayWindowMs = Number(cfg.readReplayWindowMs ?? 300000)
  const receiptCheck = String(readLive(cfg.receiptCheck, 'annotate'))
  const receiptWindowMs = Number(cfg.receiptWindowMs ?? 0)
  const receiptMaxItems = Number(cfg.receiptMaxItems ?? 8)
  const receiptBodyChars = Number.isInteger(cfg.receiptBodyChars) ? cfg.receiptBodyChars : 4096
  // v2.1.6 — field detection first, config fallback (probeHotfixPresence is
  // session-cached; resolveHotfixPresent is the testable pure core).
  const hotfixPresent = resolveHotfixPresent(probeHotfixPresence(), cfg)
  const createGuard = String(cfg.createGuard ?? 'annotate')
  const createGuardTools = StringArray(cfg.createGuardTools, [
    'create_goal', 'team_task_create', 'subagent', 'schedule_create', 'workflow',
  ])
  const createGuardSimilarity = Number(cfg.createGuardSimilarity ?? 0.35)
  const createGuardWindowMs = Number(cfg.createGuardWindowMs ?? 600000)
  // Feature G (v2.2.1) — declaration stream observability switches (defaults on).
  const observeEnabled = readLive(cfg.observe, true) !== false
  const declarationLintEnabled = readLive(cfg.declarationLint, true) !== false
  const autoNudgeEnabled = readLive(cfg.autoNudge, true) !== false

  // v3.0.0 — env TLG_V3 wins over config; an invalid env value warns and
  // falls back (never crash DSH boot on an ops-typed env var). While v3 is
  // non-off the declaration lint is forced observe-only: one steer channel.
  const v3Env = String(process.env.TLG_V3 ?? '').trim().toLowerCase()
  const v3EnvLocked = ['off', 'shadow', 'active'].includes(v3Env)
  const v3Mode = v3EnvLocked
    ? v3Env
    : (['off', 'shadow', 'active'].includes(String(readLive(cfg.v3Mode, 'shadow'))) ? String(readLive(cfg.v3Mode, 'shadow')) : 'shadow')
  if (v3Env && !['off', 'shadow', 'active'].includes(v3Env)) {
    console.warn(`[tool-ledger-guard] TLG_V3="${v3Env}" invalid — falling back to v3Mode=${v3Mode} (valid: off|shadow|active)`)
  }
  const v3MaxSteers = Number.isInteger(cfg.v3MaxSteers) && cfg.v3MaxSteers >= 1 ? cfg.v3MaxSteers : 3
  const lintAutoNudge = v3Mode === 'off' ? autoNudgeEnabled : false

  // v3.3.0 — incomplete-output fallback continuation switches (default on).
  const fallbackContinue = readLive(cfg.fallbackContinue, true) !== false
  const fallbackMaxPerTurnRaw = readLive(cfg.fallbackMaxPerTurn, undefined)
  const fallbackMaxPerTurn = Number.isInteger(fallbackMaxPerTurnRaw) && fallbackMaxPerTurnRaw >= 1
    ? fallbackMaxPerTurnRaw
    : 3

  // Fail-loud validation (mirrors repeat-tool-reminder's contract).
  if (!Number.isInteger(replayAfter) || replayAfter < 2) {
    throw new Error(`tool-ledger-guard: invalid replayAfter ${replayAfter} — must be an integer >= 2`)
  }
  if (!['all', 'mutating', 'off'].includes(replayMode)) {
    throw new Error(`tool-ledger-guard: invalid replayMode "${replayMode}" — must be all | mutating | off`)
  }
  if (!['any', 'same-signature'].includes(cardPendingPolicy)) {
    throw new Error(`tool-ledger-guard: invalid cardPendingPolicy "${cardPendingPolicy}" — must be any | same-signature`)
  }
  if (!Number.isInteger(reanchorAfter) || reanchorAfter < 3) {
    throw new Error(`tool-ledger-guard: invalid reanchorAfter ${reanchorAfter} — must be an integer >= 3`)
  }
  if (!['off', 'annotate', 'deny'].includes(destructiveGuard)) {
    throw new Error(`tool-ledger-guard: invalid destructiveGuard "${destructiveGuard}" — must be off | annotate | deny`)
  }
  if (!Number.isFinite(destructiveSimilarity) || destructiveSimilarity < 0.5 || destructiveSimilarity > 1) {
    throw new Error(`tool-ledger-guard: invalid destructiveSimilarity ${destructiveSimilarity} — must be within 0.5..1`)
  }
  if (!Number.isInteger(argumentsPreviewChars) || argumentsPreviewChars < 1) {
    throw new Error(`tool-ledger-guard: invalid argumentsPreviewChars ${argumentsPreviewChars} — must be an integer >= 1`)
  }
  if (!Number.isInteger(ledgerSize) || ledgerSize < 1) {
    throw new Error(`tool-ledger-guard: invalid ledgerSize ${ledgerSize} — must be an integer >= 1`)
  }
  if (!['off', 'replay', 'annotate'].includes(cardAnswerReplay)) {
    throw new Error(`tool-ledger-guard: invalid cardAnswerReplay "${cardAnswerReplay}" — must be off | replay | annotate`)
  }
  if (!Number.isInteger(cardAnswerWindowMs) || cardAnswerWindowMs < 1000) {
    throw new Error(`tool-ledger-guard: invalid cardAnswerWindowMs ${cardAnswerWindowMs} — must be an integer >= 1000`)
  }
  if (!Number.isFinite(cardAnswerSimilarity) || cardAnswerSimilarity < 0.3 || cardAnswerSimilarity > 1) {
    throw new Error(`tool-ledger-guard: invalid cardAnswerSimilarity ${cardAnswerSimilarity} — must be within 0.3..1`)
  }
  if (!['off', 'fuzzy'].includes(cardLabelMapping)) {
    throw new Error(`tool-ledger-guard: invalid cardLabelMapping "${cardLabelMapping}" — must be off | fuzzy`)
  }
  if (!Number.isFinite(cardLabelMapSimilarity) || cardLabelMapSimilarity < 0.05 || cardLabelMapSimilarity > 1) {
    throw new Error(`tool-ledger-guard: invalid cardLabelMapSimilarity ${cardLabelMapSimilarity} — must be within 0.05..1`)
  }
  if (!['off', 'annotate'].includes(staleWriteHint)) {
    throw new Error(`tool-ledger-guard: invalid staleWriteHint "${staleWriteHint}" — must be off | annotate`)
  }
  if (!Number.isInteger(staleWriteWindowMs) || staleWriteWindowMs < 1000) {
    throw new Error(`tool-ledger-guard: invalid staleWriteWindowMs ${staleWriteWindowMs} — must be an integer >= 1000`)
  }
  if (!['off', 'annotate', 'replay'].includes(readReplayMode)) {
    throw new Error(`tool-ledger-guard: invalid readReplayMode "${readReplayMode}" — must be off | annotate | replay`)
  }
  if (!['off', 'fold'].includes(sideEffectPolicy)) {
    throw new Error(`tool-ledger-guard: invalid sideEffectPolicy "${sideEffectPolicy}" — must be off | fold`)
  }
  if (!Number.isInteger(sideEffectFoldWindowMs) || sideEffectFoldWindowMs <= 0) {
    throw new Error(`tool-ledger-guard: invalid sideEffectFoldWindowMs ${sideEffectFoldWindowMs} — must be a positive integer (ms)`)
  }
  if (!Number.isInteger(readReplayWindowMs) || readReplayWindowMs < 1000) {
    throw new Error(`tool-ledger-guard: invalid readReplayWindowMs ${readReplayWindowMs} — must be an integer >= 1000`)
  }
  if (!['off', 'annotate'].includes(receiptCheck)) {
    throw new Error(`tool-ledger-guard: invalid receiptCheck "${receiptCheck}" — must be off | annotate`)
  }
  if (!Number.isInteger(receiptWindowMs) || receiptWindowMs < 0) {
    throw new Error(`tool-ledger-guard: invalid receiptWindowMs ${receiptWindowMs} — must be an integer >= 0 (0 = whole session)`)
  }
  if (!Number.isInteger(receiptMaxItems) || receiptMaxItems < 1) {
    throw new Error(`tool-ledger-guard: invalid receiptMaxItems ${receiptMaxItems} — must be an integer >= 1`)
  }
  if (!['off', 'annotate'].includes(createGuard)) {
    throw new Error(`tool-ledger-guard: invalid createGuard "${createGuard}" — must be off | annotate`)
  }
  if (!Number.isFinite(createGuardSimilarity) || createGuardSimilarity < 0.1 || createGuardSimilarity > 1) {
    throw new Error(`tool-ledger-guard: invalid createGuardSimilarity ${createGuardSimilarity} — must be within 0.1..1`)
  }
  if (!Number.isInteger(createGuardWindowMs) || createGuardWindowMs < 1000) {
    throw new Error(`tool-ledger-guard: invalid createGuardWindowMs ${createGuardWindowMs} — must be an integer >= 1000`)
  }

  const replayIncludePatterns = WildcardArray(cfg.replayInclude, ['*'])
  const replayExcludePatterns = WildcardArray(readLive(cfg.replayExclude, undefined), [
    'wait_agent', 'job_output', 'job_list', 'job_kill',
    'terminal_read', 'terminal_send', 'terminal_signal',
    'user_terminal_read', 'ask_user_question',
    RECOVERY_TOOL_NAME, // v3.3.0: the recovery call's repeat is the protocol working, never a replay candidate
  ])
  const fingerprintPatterns = WildcardArray(fingerprintTools, null)
  const cardPatterns = WildcardArray(cardTools, null)
  const mutatingPatterns = WildcardArray(['bash', 'pwsh', ...fingerprintTools], null)
  const sideEffectPatterns = WildcardArray(['bash', 'pwsh', ...fingerprintTools, ...sideEffectTools], null)
  const readReplayPatterns = WildcardArray(readReplayTools, null)
  const createGuardPatterns = new Set(createGuardTools)

  const state = createGuardState()

  // Operator sink: the host's ctx.logger is the live channel when it exists,
  // but a host may register no exporter (headless) and drop every line — the
  // guard's own JSONL file under ~/.dsh/logs/ is the durable audit copy and
  // is ALWAYS written. The fallback continuation's inject/budget audit lines
  // are operator evidence and must survive logger-void hosts (v3.3.0).
  const guardLogPath = pathJoin(osHomedir(), '.dsh', 'logs', 'tool-ledger-guard.log')
  const log = (level, message) => {
    const line = `[tool-ledger-guard] ${message}`
    try {
      ctx.logger?.[level]?.(line)
    } catch {
      /* the host channel must never break the guarded call */
    }
    try {
      mkdirSync(pathJoin(osHomedir(), '.dsh', 'logs'), { recursive: true })
      appendFileSync(guardLogPath, `${JSON.stringify({ ts: new Date().toISOString(), level, message: line })}\n`, { flag: 'a' })
    } catch {
      /* logging must never break the guarded call */
    }
  }

  if (fallbackMaxPerTurnRaw !== undefined
    && (!Number.isInteger(fallbackMaxPerTurnRaw) || fallbackMaxPerTurnRaw < 1)) {
    log('warn', `fallbackMaxPerTurn "${fallbackMaxPerTurnRaw}" invalid — falling back to ${fallbackMaxPerTurn} (must be an integer >= 1)`)
  }

  // -- Live switch readers (v3.5.0 settings hot update) ---------------------
  // Every settings-exposed switch reads through these at USE time, so a saved
  // form edit applies to the next request/turn with no restart. The boot
  // snapshot above stays the last-known-good floor: a value that arrives
  // invalid at runtime keeps the floor and logs one operator warn per change.
  const isVolatileRef = (value) => value !== null && typeof value === 'object' && typeof value.get === 'function'
  const enumReader = (ref, floor, valid, label) => {
    let good = floor
    let warned
    return () => {
      const raw = isVolatileRef(ref) ? ref.get() : ref
      if (typeof raw === 'string' && valid.includes(raw)) {
        good = raw
        warned = undefined
        return raw
      }
      if (raw === undefined || raw === null) return good
      if (warned !== String(raw)) {
        warned = String(raw)
        log('warn', `${label} "${String(raw)}" invalid — keeping ${good} (valid: ${valid.join('|')})`)
      }
      return good
    }
  }
  const boolReader = (ref, floor) => () => {
    const raw = isVolatileRef(ref) ? ref.get() : ref
    return raw === undefined || raw === null ? floor : raw !== false
  }
  const intReader = (ref, floor, min, label) => {
    let warned
    return () => {
      const raw = isVolatileRef(ref) ? ref.get() : ref
      if (Number.isInteger(raw) && raw >= min) {
        warned = undefined
        return raw
      }
      if (raw === undefined || raw === null) return floor
      if (warned !== String(raw)) {
        warned = String(raw)
        log('warn', `${label} "${String(raw)}" invalid — keeping ${floor} (must be an integer >= ${min})`)
      }
      return floor
    }
  }
  const liveReplayMode = enumReader(cfg.replayMode, replayMode, ['all', 'mutating', 'off'], 'replayMode')
  const liveReceiptCheck = enumReader(cfg.receiptCheck, receiptCheck, ['off', 'annotate'], 'receiptCheck')
  const liveV3Mode = v3EnvLocked
    ? () => v3Env
    : enumReader(cfg.v3Mode, v3Mode, ['off', 'shadow', 'active'], 'v3Mode')
  const liveObserve = boolReader(cfg.observe, observeEnabled)
  const liveDeclarationLint = boolReader(cfg.declarationLint, declarationLintEnabled)
  const liveAutoNudge = boolReader(cfg.autoNudge, autoNudgeEnabled)
  const liveLintAutoNudge = () => (liveV3Mode() === 'off' ? liveAutoNudge() : false)
  const liveFallbackContinue = boolReader(cfg.fallbackContinue, fallbackContinue)
  const liveFallbackMaxPerTurn = intReader(cfg.fallbackMaxPerTurn, fallbackMaxPerTurn, 1, 'fallbackMaxPerTurn')
  const liveReplayAfter = intReader(cfg.replayAfter, replayAfter, 2, 'replayAfter')
  // v3.6.0 — the whole same-signature family reads live: the read-class
  // window mode and the side-effect fold mode join replayMode/replayAfter/
  // replayExclude as settings-page switches (volatile), each honored on the
  // next request without a remount.
  const liveReadReplayMode = enumReader(cfg.readReplayMode, readReplayMode, ['off', 'annotate', 'replay'], 'readReplayMode')
  const liveSideEffectPolicy = enumReader(cfg.sideEffectPolicy, sideEffectPolicy, ['off', 'fold'], 'sideEffectPolicy')
  // The recovery tool's runtime premises: boot registration decides whether
  // the machinery exists at all; these gates decide whether it engages NOW
  // (TURN_END off and/or the switch off ⇒ no recording, no injection).
  const liveFallbackEngaged = () => fallbackEnabled && liveV3Mode() !== 'off' && liveFallbackContinue()
  // replayExclude hot recompile: a plain string array re-compiles once per
  // distinct value; anything else keeps the boot compile.
  let excludeCompiled = replayExcludePatterns
  let excludeCacheKey = JSON.stringify(readLive(cfg.replayExclude, undefined) ?? null)
  const liveReplayExcludePatterns = () => {
    const raw = isVolatileRef(cfg.replayExclude) ? cfg.replayExclude.get() : cfg.replayExclude
    if (Array.isArray(raw) && raw.every(item => typeof item === 'string')) {
      const key = JSON.stringify(raw)
      if (key !== excludeCacheKey) {
        excludeCacheKey = key
        excludeCompiled = raw.map(wildcardToRegExp)
      }
    }
    return excludeCompiled
  }
  // Operator evidence for settings-driven hot updates (one line per commit).
  // v3.6.0 — a commit that touches v3Mode / fallbackContinue also re-runs the
  // fallback continuation's dynamic assembly (seam 9): the recovery tool's
  // registration follows the live switch state, so a settings edit moves the
  // tool in/out of the request declarations without a remount.
  ctx.on('loader/volatile-update', (paths) => {
    log('info', `volatile config updated: ${Array.isArray(paths) ? paths.map(path => path.join('.')).join(', ') : String(paths)}`)
    const names = Array.isArray(paths)
      ? paths.map(path => Array.isArray(path) ? path[path.length - 1] : String(path))
      : [String(paths)]
    if (names.includes('v3Mode') || names.includes('fallbackContinue')) {
      ensureFallbackAssembly('volatile-update')
    }
  })

  // v3.4.0 — the recovery tool's registration lives below the TURN_END
  // protocol premises (seam 8/9): the fallback continuation is an extension
  // of that protocol, so ANY unmet premise (mode off / section registration
  // failed / stripper or wrapper install failed / switch off) must leave NO
  // recovery tool registered and NO injection — no half-open state that
  // could judge a healthy, protocol-less stop as incomplete.
  // v3.6.0 — the registration is DYNAMIC: `fallbackEnabled` flips both ways
  // at runtime (ensureFallbackAssembly at boot and on every volatile update
  // touching v3Mode / fallbackContinue) and gates the pre-step recording and
  // the llm/stream wrapper, so the model-visible declaration surface always
  // matches the live switch state.
  let fallbackEnabled = false
  // v3.6.1 — last register/dispose failure. Kept so the boot summary can name
  // the real cause (never an empty reason list) and a retry can self-heal
  // without waiting for another settings change. One warn per distinct
  // failure; a successful alignment clears it.
  let fallbackAssemblyError = null
  let fallbackAssemblyFailureLogged = null
  let fallbackRetryScheduled = false

  // v3.4.0 — the recovery tool is hard-excluded from tracking IN ADDITION to
  // the seam-level isolation below: no include/exclude list can ever put it
  // into a replay path.
  // v3.5.0 — the exclusion list reads live (settings-page edits apply to the
  // next call without a remount); the include patterns stay boot-fixed.
  const tracked = (toolName) =>
    toolName !== RECOVERY_TOOL_NAME
    && matchAny(replayIncludePatterns, toolName) && !matchAny(liveReplayExcludePatterns(), toolName)
  const isCardTool = (toolName) => matchAny(cardPatterns, toolName)
  const isFingerprintTool = (toolName) => matchAny(fingerprintPatterns, toolName)
  const isDestructiveText = (norm) => destructivePatterns.some(regexp => regexp.test(norm))

  function ledgerFor(agent) {
    let map = state.ledgers.get(agent)
    if (map === undefined) {
      map = new Map()
      state.ledgers.set(agent, map)
    }
    return map
  }

  /**
   * Resolve a call's file target the way the file tools will see it:
   * absolute paths pass through; relative paths resolve against the agent's
   * session working directory (WorkingDirectoryService.get), falling back to
   * process.cwd(). Undefined when the service lookup fails — fingerprinting
   * degrades instead of throwing.
   */
  function resolveTargetPath(exec) {
    const raw = extractTargetPath(exec.arguments, fingerprintTargetArgs)
    if (raw === undefined) return undefined
    if (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) return raw
    try {
      const agent = exec.agent
      const dir = ctx.workingDirectory !== undefined && agent?.session !== undefined
        ? ctx.workingDirectory.get(agent.session)
        : process.cwd()
      return pathJoin(dir.replace(/[\\/]+$/, ''), raw)
    } catch {
      return undefined
    }
  }

  /** Record one fresh outcome in the agent's ledger (LRU-bounded). */
  function recordOutcome(exec, key, finalResult, nowIso) {
    const map = ledgerFor(exec.agent)
    const targetPath = resolveTargetPath(exec)
    const entry = {
      key,
      tool: exec.name,
      firstCallId: exec.callId,
      firstAtIso: nowIso,
      lastAtIso: nowIso,
      execCount: 1,
      targetPath,
      fingerprint: targetPath === undefined ? undefined : fingerprintFileSync(targetPath),
      isError: finalResult.isError === true,
      value: finalResult.isError ? undefined : finalResult.value,
      content: finalResult.isError ? finalResult.content : undefined,
      error: finalResult.isError
        ? (finalResult.error ?? { message: 'blocked by policy' })
        : undefined,
      meta: finalResult.meta,
    }
    if (isCardTool(exec.name)) {
      state.order += 1
      entry.settleOrder = state.order
    }
    map.delete(key) // refresh LRU recency
    map.set(key, entry)
    while (map.size > ledgerSize) map.delete(map.keys().next().value)
    return entry
  }

  function noteActivity(record) {
    state.activity.push({ at: new Date().toISOString(), ...record })
    if (state.activity.length > 512) state.activity.splice(0, state.activity.length - 512)
  }

  /**
   * P2-A — find an already-ANSWERED card entry matching this re-ask's intent.
   * Every gate must hold: settled successfully, inside the answer window, NO
   * fresh dispatch between the settle and this re-ask (the lost-answer loop
   * signature — a model that did work in between SAW its answer, so a
   * same-intent re-ask is deliberate), intent similarity >= threshold, and
   * every label the user actually chose must land on the new card's options
   * (v1.3.0: verbatim, or — under 'fuzzy' — mapped onto a unique clear best
   * match, with the replayed selected labels rewritten to the new card's
   * real options; unmappable or ambiguous choices never replay).
   */
  function findAnsweredMatch(exec) {
    const map = ledgerFor(exec.agent)
    const now = Date.now()
    const newText = cardIntentText(exec.arguments)
    if (newText.length === 0) return undefined
    const newLabels = optionLabelsOf(exec.arguments)
    if (newLabels.length === 0) return undefined
    const dispatches = state.dispatchTimes.get(exec.agent) ?? []
    let best
    for (const entry of map.values()) {
      if (!isCardTool(entry.tool) || entry.isError) continue
      const settledAt = Date.parse(entry.firstAtIso)
      if (!Number.isFinite(settledAt) || now - settledAt > cardAnswerWindowMs) continue
      // Intervening gate via the monotonic order counter: any dispatch whose
      // sequence number postdates this card's settle means the model did work
      // in between (it saw the answer) — a same-intent re-ask is deliberate.
      // Clock-free: same-millisecond collisions cannot flip the verdict.
      const settledOrder = entry.settleOrder
      if (settledOrder !== undefined && dispatches.some(order => order > settledOrder)) continue
      // The ledger key carries the canonical arguments as a JSON STRING
      // (signatureKey = JSON.stringify([tool, canonicalizeArguments(args)])),
      // so recovering the arguments needs a second parse.
      let oldArguments
      try {
        const parsedKey = JSON.parse(entry.key)
        oldArguments = Array.isArray(parsedKey) ? parsedKey[1] : undefined
        if (typeof oldArguments === 'string') oldArguments = JSON.parse(oldArguments)
      } catch {
        oldArguments = undefined
      }
      if (oldArguments === undefined || oldArguments === null || typeof oldArguments !== 'object') continue
      const sim = textSimilarity(cardIntentText(oldArguments), newText)
      if (sim < cardAnswerSimilarity) continue
      const answered = parseAnsweredCard(entry)
      if (answered === undefined || answered.labels.length === 0) continue
      // Gate ④ — every chosen label must land on the new card's options.
      // v1.3.0 'fuzzy' (default): map each chosen label onto the re-ask's
      // rewritten options (unique clear best only) and replay the REWRITTEN
      // answer, so a double-variant re-ask (question + labels) cannot force a
      // second answer out of the user. 'off': v1.2.0 exact membership gate.
      let replayValue = answered.value
      let labelMapping = []
      if (cardLabelMapping === 'fuzzy') {
        const mapped = mapAnsweredCard(oldArguments, answered.value, exec.arguments,
          { minSimilarity: cardLabelMapSimilarity })
        if (mapped === undefined) continue
        replayValue = mapped.value
        labelMapping = mapped.mapping
      } else if (!answered.labels.every(label => newLabels.includes(label))) {
        continue
      }
      if (best === undefined || sim > best.sim) {
        best = {
          entry,
          sim,
          settledAt,
          atIso: new Date(settledAt).toISOString(),
          callId: entry.firstCallId,
          value: replayValue,
          mapping: labelMapping,
        }
      }
    }
    return best
  }

  // -- Seam 1 of 5: tools/pre-execute --------------------------------------
  // Delegate first (permission/ask/guard semantics of other listeners are
  // preserved), then deny on top of a downstream allow — the same
  // observe-and-enrich pattern repeat-tool-reminder uses on post-execute.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const downstream = await next()
    // v3.4.0 — the recovery tool is the plugin's OWN protocol channel: it
    // never enters any tool-name-filtered guard below (pending-card,
    // destructive, create), whatever the user's include/exclude lists say.
    if (downstream.kind !== 'allow' || exec.name === RECOVERY_TOOL_NAME) return downstream
    if (exec.agent === undefined) return downstream
    const nowIso = new Date().toISOString()

    // P3: a pending user-facing card must not be double-issued.
    if (isCardTool(exec.name)) {
      const pending = state.pendingCards.get(exec.agent)
      if (pending !== undefined
        && (cardPendingPolicy === 'any' || pending.key === signatureKey(exec.name, exec.arguments))) {
        log('info', `card suppressed for ${exec.name} (${exec.callId}): pending ${pending.callId}`)
        return {
          kind: 'deny',
          reason: cardDenyReason(pending.tool, pending),
          info: { name: 'ToolLedgerGuardError', code: 'CARD_ALREADY_PENDING' },
        }
      }
    }

    // Destructive near-duplicate guard (shell tools only).
    if (destructiveGuard !== 'off' && SHELL_TOOLS.has(exec.name)) {
      const command = exec.arguments !== null && typeof exec.arguments === 'object'
        ? exec.arguments.command
        : undefined
      if (typeof command === 'string' && command.length > 0) {
        const norm = normalizeCommand(command)
        if (isDestructiveText(norm)) {
          const recent = state.destructive.get(exec.agent) ?? []
          const now = Date.now()
          const hit = recent.find(prior => now - prior.at <= destructiveWindowMs
            && commandSimilarity(prior.norm, norm) >= destructiveSimilarity)
          if (hit !== undefined && destructiveGuard === 'deny') {
            log('warn', `destructive near-duplicate DENIED (${exec.callId}) vs ${hit.callId}`)
            return {
              kind: 'deny',
              reason: [
                `near-duplicate destructive command was executed ${Math.round((now - hit.at) / 1000)}s ago`,
                `(call ${hit.callId}): "${previewArguments(hit.norm, argumentsPreviewChars)}".`,
                'Variant replay of a destructive operation is suspected. If this repetition is',
                'intentional, restate the command with an explicit difference (distinct target path,',
                'or a preceding verification such as ls/stat of the target).',
              ].join(' '),
              info: { name: 'ToolLedgerGuardError', code: 'DESTRUCTIVE_NEAR_DUPLICATE' },
            }
          }
          if (hit !== undefined) {
            // annotate mode: stamp the warning onto the result post-execute.
            state.annotateDestructive.set(exec, hit)
          }
        }
      }
    }

    // v2.1.0 create guard (annotate only): a stateful creation whose intent
    // text is near-identical to a recent settlement by this agent is the
    // lost-step-regeneration signature (same intent, NEW call id, reworded
    // arguments — G2/G3 in GATEWAY-REPRO.md). Never denied: the earlier call
    // may legitimately have failed, and creation is not destructive. The
    // stamp post-execute names the earlier settlement so the model can
    // verify-first (team_task_list / get_goal) instead of blind-duplicating.
    if (createGuard !== 'off' && createGuardPatterns.has(exec.name)
      && !SHELL_TOOLS.has(exec.name) && !isFingerprintTool(exec.name)
      && !isCardTool(exec.name) && !matchAny(readReplayPatterns, exec.name)) {
      const intent = createIntentText(exec.name, exec.arguments)
      if (intent.length > 0) {
        const map = ledgerFor(exec.agent)
        const now = Date.now()
        let prior
        for (const entry of map.values()) {
          if (entry.tool !== exec.name || entry.isError) continue
          if (entry.firstCallId === exec.callId) continue
          const at = Date.parse(entry.firstAtIso)
          if (!Number.isFinite(at) || now - at > createGuardWindowMs) continue
          // The ledger key carries the canonical arguments as a JSON STRING;
          // recover the parsed arguments the same way findAnsweredMatch does.
          let oldArguments
          try {
            const parsedKey = JSON.parse(entry.key)
            oldArguments = Array.isArray(parsedKey) ? parsedKey[1] : undefined
            if (typeof oldArguments === 'string') oldArguments = JSON.parse(oldArguments)
          } catch {
            oldArguments = undefined
          }
          const priorIntent = oldArguments === undefined || oldArguments === null || typeof oldArguments !== 'object'
            ? ''
            : createIntentText(entry.tool, oldArguments)
          if (priorIntent.length === 0) continue
          const sim = textSimilarity(priorIntent, intent)
          if (sim < createGuardSimilarity) continue
          if (prior === undefined || sim > prior.sim) {
            prior = { sim, at, callId: entry.firstCallId }
          }
        }
        if (prior !== undefined) {
          state.annotateCreate.set(exec, prior)
          log('info', `create near-duplicate annotated (${exec.callId}) vs ${prior.callId} sim=${Math.round(prior.sim * 100)}%`)
        }
      }
    }
    return downstream
  })

  // -- Seam 2 of 5: tools/execute (around dispatch) ------------------------
  // The replay path: return WITHOUT calling next() so the tool body never
  // runs; the pipeline re-renders the cached canonical value via the tool's
  // own output.render (normalizeDispatchResult), so content stays faithful.
  ctx.on('tools/execute', async (exec, next) => {
    // v3.4.0 — recovery calls bypass the whole replay/fold machinery: the
    // body runs on EVERY recovery call (a second one in the same turn too)
    // and the fixed protocol text renders untouched — no cached value, no
    // banner, no chain/ledger/card bookkeeping.
    if (exec.agent === undefined || exec.name === RECOVERY_TOOL_NAME) return next()
    const nowIso = new Date().toISOString()
    const key = signatureKey(exec.name, exec.arguments)

    // Chain accounting (reminder semantics): consecutive same-signature calls.
    const chain = state.chains.get(exec.agent)
    const count = chain !== undefined && chain.key === key ? chain.count + 1 : 1
    const replayStreak = chain !== undefined && chain.key === key ? chain.replayStreak : 0

    // P2-A: a variant re-ask of an already-ANSWERED card is the lost-answer
    // loop signature (settle → straight re-ask, no work in between). Serve the
    // user's actual answer from the ledger without re-prompting the user.
    // 'annotate' falls through to the normal dispatch and only warns.
    if (isCardTool(exec.name) && cardAnswerReplay !== 'off') {
      const match = findAnsweredMatch(exec)
      if (match !== undefined) {
        if (cardAnswerReplay === 'annotate') {
          state.annotateAnswered.set(exec, match)
          log('info', `card near-duplicate annotated for ${exec.name} (${exec.callId}) vs ${match.callId} sim=${Math.round(match.sim * 100)}%`)
        } else {
          state.chains.set(exec.agent, { key, count: 1, replayStreak: 0 })
          state.answeredReplayed.add(exec)
          state.answerReplayInfo.set(exec, match)
          noteActivity({
            agent: agentTag(exec.agent), tool: exec.name, callId: exec.callId,
            answeredReplay: true, original: match.callId, similarity: Math.round(match.sim * 100),
          })
          log('info', `answered-replay ${exec.name} (${exec.callId}) original=${match.callId} sim=${Math.round(match.sim * 100)}%`)
          return { isError: false, value: match.value }
        }
      }
    }

    // Pending-card and destructive bookkeeping apply to REAL dispatches only,
    // so decide replay eligibility first.
    const map = ledgerFor(exec.agent)
    const entry = map.get(key)

    // Feature B (v2.0.0) — read-class WINDOW path: a same-signature call on a
    // read-only tool whose ORIGINAL settlement is inside the window replays
    // regardless of chain continuity (the A-B-A shape). Hard red lines, in
    // order: the replayExclude list outranks EVERYTHING (tracked() carries
    // include+exclude); shell and fingerprint (mutating-class) tools never
    // enter the window path even when listed; only successful settlements
    // replay; the freshness gate still releases externally changed targets;
    // and a settlement older than this agent's latest user interjection is
    // ineligible — a repeat after fresh user input is intent, not a lost loop.
    // v2.1.0: a settlement whose target path was never resolved carries NO
    // freshness anchor (freshnessOk is vacuously true) — serving its cached
    // content risks a silently stale read (the GATEWAY-REPRO.md §4 shape:
    // the file was rewritten minutes after the cached read). The window path
    // therefore downgrades such entries to annotate; the chain path (P1a,
    // same-completion re-delivery) is UNAFFECTED — no time-point risk there.
    const settledAtMs = entry !== undefined ? Date.parse(entry.firstAtIso) : Number.NaN
    const interjectedAtMs = state.interjections.get(exec.agent)
    // v3.6.0 — the window mode reads live (settings-page switch).
    const readWindowEligible = liveReadReplayMode() !== 'off'
      && matchAny(readReplayPatterns, exec.name)
      && !SHELL_TOOLS.has(exec.name)
      && !isFingerprintTool(exec.name)
      && tracked(exec.name)
      && entry !== undefined
      && !entry.isError
      && Number.isFinite(settledAtMs)
      && Date.now() - settledAtMs <= readReplayWindowMs
      && (interjectedAtMs === undefined || settledAtMs > interjectedAtMs)
      && entry.targetPath !== undefined
      && freshnessOk(entry)

    // P1a consecutive-chain path — semantics unchanged since v1.0.0.
    // v3.5.0 — replayAfter / replayMode read live (settings hot update).
    const chainReplay = tracked(exec.name)
      && count >= liveReplayAfter()
      && modeAllowsReplay(liveReplayMode(), exec.name, mutatingPatterns)
      && entry !== undefined
      && freshnessOk(entry)
    // Feature F (v2.2.0) — side-effect window fold: a same-signature call on
    // a side-effect tool whose FIRST settlement is inside the fold window AND
    // after this agent's latest user interjection folds to the first outcome
    // even when the P1a chain was broken by interleaved calls (the
    // amplifier-duplicate shape). Error settlements never fold; the
    // interjection gate keeps a repeat after fresh user input as intent.
    // v3.6.0 — the fold mode reads live (settings-page switch), and the fold
    // path honors the include/exclude filters like the chain and window
    // paths: an excluded tool is never intercepted by ANY same-signature
    // path (the settings page's 排除名单 controls the whole family).
    const sideEffectFold = liveSideEffectPolicy() === 'fold'
      && tracked(exec.name)
      && matchAny(sideEffectPatterns, exec.name)
      && entry !== undefined
      && !entry.isError
      && Number.isFinite(settledAtMs)
      && Date.now() - settledAtMs <= sideEffectFoldWindowMs
      && (interjectedAtMs === undefined || settledAtMs > interjectedAtMs)
    const canReplay = chainReplay
      || (readWindowEligible && liveReadReplayMode() === 'replay')
      || sideEffectFold
    if (sideEffectFold && !chainReplay) state.sideEffectFolded.add(exec)

    if (readWindowEligible && !canReplay) {
      // annotate mode: run fresh, stamp the read-repeat warning post-execute.
      state.annotateReadReplay.set(exec, { settledAtMs, callId: entry.firstCallId })
    }
    if (liveReadReplayMode() === 'replay' && !chainReplay && !canReplay
      && entry !== undefined && !entry.isError
      && matchAny(readReplayPatterns, exec.name)
      && !SHELL_TOOLS.has(exec.name) && !isFingerprintTool(exec.name)
      && tracked(exec.name) && Number.isFinite(settledAtMs)
      && Date.now() - settledAtMs <= readReplayWindowMs
      && (interjectedAtMs === undefined || settledAtMs > interjectedAtMs)
      && entry.targetPath === undefined) {
      // v2.1.0 downgrade branch: the window would have replayed, but there is
      // no freshness anchor to prove the cached content is still current.
      // Run fresh (never serve unverifiable cache) and stamp why.
      state.annotateReadReplay.set(exec, { settledAtMs, callId: entry.firstCallId, noAnchor: true })
    }

    if (canReplay) {
      entry.execCount += 1
      entry.lastAtIso = nowIso
      state.replayed.add(exec)
      state.chains.set(exec.agent, { key, count, replayStreak: replayStreak + 1 })
      const via = chainReplay ? 'chain' : (sideEffectFold ? 'side-effect-window' : 'read-window')
      noteActivity({
        agent: agentTag(exec.agent), tool: exec.name, callId: exec.callId,
        replayed: true, count, via,
      })
      log('info', `replay ${exec.name} (${exec.callId}) count=${count} original=${entry.firstCallId} via=${via}`)
      if (entry.isError) {
        return {
          isError: true,
          error: entry.error,
          content: entry.content,
          ...(entry.meta !== undefined ? { meta: entry.meta } : {}),
        }
      }
      // Success replay: hand back only the canonical value; the pipeline
      // re-validates and re-renders it through the tool's own output contract.
      return { isError: false, value: entry.value }
    }

    // Fresh dispatch path.
    state.chains.set(exec.agent, { key, count, replayStreak: 0 })

    // A user-facing card is issued exactly when the tool body is about to run.
    if (isCardTool(exec.name)) {
      state.pendingCards.set(exec.agent, { tool: exec.name, key, callId: exec.callId, atIso: nowIso })
    }

    // Destructive dispatch bookkeeping for the near-duplicate window.
    if (destructiveGuard !== 'off' && SHELL_TOOLS.has(exec.name)
      && exec.arguments !== null && typeof exec.arguments === 'object'
      && typeof exec.arguments.command === 'string') {
      const norm = normalizeCommand(exec.arguments.command)
      if (isDestructiveText(norm)) {
        const recent = state.destructive.get(exec.agent) ?? []
        recent.push({ at: Date.now(), norm, callId: exec.callId })
        while (recent.length > 16) recent.shift()
        state.destructive.set(exec.agent, recent)
      }
    }

    // P2-A intervening-activity ring: any fresh dispatch after a card settle
    // means the model did work in between — it likely SAW its answer, and a
    // later same-intent re-ask is deliberate rather than a lost-answer loop.
    // Sequence numbers (not wall clock) make the ordering collision-proof.
    {
      state.order += 1
      const times = state.dispatchTimes.get(exec.agent) ?? []
      times.push(state.order)
      while (times.length > 64) times.shift()
      state.dispatchTimes.set(exec.agent, times)
    }

    const result = await next()
    noteActivity({
      agent: agentTag(exec.agent), tool: exec.name, callId: exec.callId,
      replayed: false, count,
      targetPath: extractTargetPath(exec.arguments, fingerprintTargetArgs),
    })
    return result
  })

  /** Freshness escape: a changed target file invalidates the cached outcome. */
  function freshnessOk(entry) {
    if (entry.targetPath === undefined) return true
    return fingerprintFileSync(entry.targetPath) === entry.fingerprint
  }

  // -- Seam 3 of 5: tools/post-execute -------------------------------------
  // Records fresh outcomes, stamps replay banners + fingerprints, and raises
  // the re-anchor notice. Delegates first; folds onto the downstream decision.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    // v3.4.0 — recovery results are recorded nowhere and stamped with
    // nothing (no fingerprint suffix, no replay/fold banners): the
    // model-visible text stays exactly the tool's own fixed protocol render.
    if (exec.agent === undefined || exec.name === RECOVERY_TOOL_NAME) return decision
    const nowIso = new Date().toISOString()
    const key = signatureKey(exec.name, exec.arguments)

    if (state.answeredReplayed.has(exec)) {
      // P2-A: the answer was served from an answered card's ledger entry.
      // Stamp the answered-replay banner; record nothing (the original entry
      // already holds the user's answer).
      const info = state.answerReplayInfo.get(exec)
      state.answeredReplayed.delete(exec)
      state.answerReplayInfo.delete(exec)
      const banner = answeredReplayBanner(info, nowIso)
      log('info', `answered-replay result stamped (${exec.callId})`)
      return stampDecision(decision, result, { prefix: [{ type: 'text', text: banner }] })
    }

    if (state.sideEffectFolded.has(exec)) {
      // Feature F (v2.2.0): the duplicate side-effect call was folded to the
      // first outcome. Stamp the fold banner; the P1b fingerprint suffix of
      // the replay branch needs no re-check (entry.value already carries it).
      state.sideEffectFolded.delete(exec)
      const foldEntry = ledgerFor(exec.agent).get(key)
      const banner = sideEffectFoldBanner(foldEntry ?? { firstAtIso: 'unknown', firstCallId: 'unknown' }, nowIso)
      log('info', `side-effect fold result stamped (${exec.callId})`)
      return stampDecision(decision, result, { prefix: [{ type: 'text', text: banner }] })
    }

    if (state.replayed.has(exec)) {
      // Replay: refresh nothing; stamp the banner in front of the outcome.
      // P1b invariant holds on replays too: a mutating tool's result always
      // ends with a CURRENT fingerprint (freshness just passed, so it equals
      // the original one — but the model must never take that on faith).
      const entry = ledgerFor(exec.agent).get(key)
      const banner = replayBanner(entry ?? { firstAtIso: 'unknown', firstCallId: 'unknown' }, nowIso)
      const suffix = []
      if (entry !== undefined && !entry.isError && entry.targetPath !== undefined
        && isFingerprintTool(exec.name)) {
        const line = fingerprintLine(entry.targetPath)
        if (line !== undefined) suffix.push({ type: 'text', text: line })
      }
      // P0* (clean view): the re-anchor signal is operator-side only. A
      // replay streak past reanchorAfter means repeats persisted even though
      // every outcome was re-delivered — infrastructure detection, logged for
      // the operator, never folded into the model context (the model keeps
      // receiving the real outcome through the replay banner alone).
      const chain = state.chains.get(exec.agent)
      if (chain !== undefined && chain.key === key && chain.replayStreak >= reanchorAfter) {
        log('warn', `re-anchor signal for ${exec.name} ×${chain.count} streak=${chain.replayStreak} (${exec.callId}) — repeats persisted past re-delivery; operator attention (model context untouched)`)
      }
      log('info', `replay result stamped (${exec.callId})`)
      return stampDecision(decision, result, { prefix: [{ type: 'text', text: banner }], suffix })
    }

    // Fresh dispatch: the FINAL outcome after downstream policy folded is what
    // the model actually receives — record exactly that.
    const finalIsError = decision.kind === 'block' ? true : result.isError === true
    const finalResult = decision.kind === 'block'
      ? {
        isError: true,
        error: { message: 'blocked by post-execute policy', ...(decision.info === undefined ? {} : { info: decision.info }) },
        content: decision.feedback,
      }
      : result
    const entry = recordOutcome(exec, key, finalResult, nowIso)

    const suffix = []
    const extraContexts = []

    // P1b: mutation fingerprint on success of a fingerprint-tracked tool.
    if (!finalIsError && isFingerprintTool(exec.name) && entry.targetPath !== undefined) {
      const line = fingerprintLine(entry.targetPath)
      if (line !== undefined) suffix.push({ type: 'text', text: line })
    }

    // §6 annotate mode: warn on a near-duplicate destructive command.
    const destructivePrior = state.annotateDestructive.get(exec)
    state.annotateDestructive.delete(exec)
    if (!finalIsError && destructivePrior !== undefined) {
      const current = normalizeCommand(String(exec.arguments?.command ?? ''))
      const percent = Math.round(commandSimilarity(destructivePrior.norm, current) * 100)
      const seconds = Math.max(1, Math.round((Date.now() - destructivePrior.at) / 1000))
      suffix.push({ type: 'text', text: [
        `[destructive-near-duplicate] a ${percent}%-similar destructive command ran ${seconds}s ago`,
        `(call ${destructivePrior.callId}). If this was a replay you did not intend,`,
        'verify the target before continuing.',
      ].join(' ') })
    }

    // P2-A annotate mode: warn that a same-intent card was already answered.
    const answeredPrior = state.annotateAnswered.get(exec)
    state.annotateAnswered.delete(exec)
    if (answeredPrior !== undefined) {
      const percent = Math.round(answeredPrior.sim * 100)
      const seconds = Math.max(1, Math.round((Date.now() - answeredPrior.settledAt) / 1000))
      suffix.push({ type: 'text', text: [
        `[card-answer-near-duplicate] an intent-${percent}%-similar card was already answered`,
        `${seconds}s ago (call ${answeredPrior.callId}); the user already chose`,
        `${previewArguments(canonicalizeArguments(answeredPrior.value), argumentsPreviewChars)}.`,
        'If this card re-issues because the earlier answer never reached you,',
        'do not wait for a second answer — proceed from the earlier one.',
      ].join(' ') })
    }

    // Feature B annotate mode: this exact same-signature read already settled
    // inside the window — the fresh result above is almost certainly identical
    // to the earlier one. The call ran (annotate never replays), but the model
    // should stop repeating identical reads and use what it already has.
    const readRepeatPrior = state.annotateReadReplay.get(exec)
    state.annotateReadReplay.delete(exec)
    if (readRepeatPrior !== undefined) {
      const seconds = Math.max(1, Math.round((Date.now() - readRepeatPrior.settledAtMs) / 1000))
      suffix.push({ type: 'text', text: readRepeatPrior.noAnchor === true
        ? [
          `[tool-ledger-guard] read-repeat (freshness unanchored): this exact call already ran`,
          `${seconds}s ago (call ${readRepeatPrior.callId}), but that cached outcome carries no file`,
          'anchor, so its freshness could not be verified — the result above is a FRESH read',
          'instead of the cache. If the earlier run returned different data, trust THIS result:',
          'it reflects the file as of now.',
        ].join(' ')
        : [
          `[tool-ledger-guard] read-repeat: this exact call already ran ${seconds}s ago`,
          `(call ${readRepeatPrior.callId}) and its outcome is in the ledger.`,
          'The result above is very likely identical — repeated identical reads only',
          'burn context; proceed with what you already have, or change the call',
          'materially if you genuinely need different data.',
        ].join(' ') })
    }

    // v2.1.0 create guard annotate mode: the create that just ran is
    // near-identical in intent to one that settled moments ago. The model
    // could not see that earlier settlement (the lost-step loop), so this
    // stamp reconciles instead of accusing: verify the earlier result first.
    const createPrior = state.annotateCreate.get(exec)
    state.annotateCreate.delete(exec)
    if (createPrior !== undefined) {
      const percent = Math.round(createPrior.sim * 100)
      const seconds = Math.max(1, Math.round((Date.now() - createPrior.at) / 1000))
      suffix.push({ type: 'text', text: [
        `[tool-ledger-guard] create-near-duplicate: an intent-${percent}%-similar ${exec.name}`,
        `settled ${seconds}s ago (call ${createPrior.callId}). If that result never reached your`,
        'context, this call is likely its duplicate — verify before continuing',
        '(get_goal / team_task_list / session state) and reconcile with the earlier',
        'outcome; do not keep re-creating the same thing against memory.',
      ].join(' ') })
    }

    // P2-A' stale-write hint: a FAILED fingerprint-tool call (edit reporting
    // old_string-not-found is the classic shape) on a file this agent recently
    // WROTE is the lost-write loop signature — the earlier write executed, its
    // result never reached the model, and the model is now editing against a
    // stale mental model. The ledger already holds that record; surface it so
    // the failure becomes self-explanatory instead of a fight with memory.
    if (staleWriteHint !== 'off' && finalIsError && isFingerprintTool(exec.name)) {
      const failedTarget = resolveTargetPath(exec)
      if (failedTarget !== undefined) {
        const map = ledgerFor(exec.agent)
        const now = Date.now()
        let prior
        for (const entry of map.values()) {
          if (!isFingerprintTool(entry.tool) || entry.isError) continue
          if (entry.targetPath !== failedTarget) continue
          if (entry.firstCallId === exec.callId) continue
          const at = Date.parse(entry.firstAtIso)
          if (!Number.isFinite(at) || now - at > staleWriteWindowMs) continue
          if (prior === undefined || at > Date.parse(prior.firstAtIso)) prior = entry
        }
        if (prior !== undefined) {
          const currentLine = fingerprintLine(failedTarget) ?? 'unknown'
          suffix.push({ type: 'text', text: [
            `[tool-ledger-guard] stale-write-suspected: this file was modified by your own`,
            `earlier ${prior.tool} at ${prior.firstAtIso} (call ${prior.firstCallId});`,
            'if that result never reached your context, your mental model of this file is',
            'stale — read it back (read) before retrying the edit; do not keep editing',
            'against memory.',
            `prior_write_at: ${prior.firstAtIso} | prior_call_id: ${prior.firstCallId} | ${currentLine}`,
          ].join(' ') })
          log('info', `stale-write hint stamped (${exec.callId}) prior=${prior.firstCallId}`)
        }
      }
    }

    return stampDecision(decision, result, { suffix, contexts: extraContexts })
  })

  /** Fold content prefix/suffix and additional contexts onto a post-execute decision. */
  function stampDecision(decision, result, { prefix = [], suffix = [], contexts = [] } = {}) {
    if (decision.kind === 'block') {
      const all = [...contexts, ...decision.additionalContexts ?? []]
      return all.length > 0 ? { ...decision, additionalContexts: all } : decision
    }
    if (Object.hasOwn(decision, 'value')) {
      // A value-replacing decision cannot also carry content; ride contexts only.
      const all = [...contexts, ...decision.additionalContexts ?? []]
      return all.length > 0 ? { ...decision, additionalContexts: all } : decision
    }
    const base = decision.content !== undefined ? decision.content : result.content
    const content = prefix.length + suffix.length > 0 ? [...prefix, ...base, ...suffix] : base
    const all = [...contexts, ...decision.additionalContexts ?? []]
    return {
      kind: 'accept',
      content,
      ...(all.length > 0 ? { additionalContexts: all } : {}),
    }
  }

  // -- Seam 4 of 5: tools/result -------------------------------------------
  // Clear the pending card when the card call settles (answered/cancelled/timeout).
  ctx.on('tools/result', (exec) => {
    if (exec.agent === undefined || !isCardTool(exec.name)) return
    const pending = state.pendingCards.get(exec.agent)
    if (pending !== undefined && pending.callId === exec.callId) {
      state.pendingCards.delete(exec.agent)
    }
  })

  // -- Seam 5 of 5: agent/pre-step -----------------------------------------
  // Two jobs on the same seam:
  // (1) A user interjection breaks the repetition chain (reminder semantics)
  //     AND pins the interjection clock for Feature B's window path: a
  //     same-signature read whose settlement predates fresh user input is
  //     intent, not a lost loop, and must execute fresh.
  // (2) Feature A — the clean-view settlement watchdog. The default decision
  //     is awaited first; this seam only pins the session/agent/step context.
  //     The committed event stream is diffed against the FINAL request in the
  //     `llm/stream` listener, where the loop has assembled the exact
  //     messages array the adapter receives (v3.6.1 — no pre-step prediction
  //     can hide a last-mile rewrite). Gap handling never touches the model:
  //     every gap goes to the operator log only — once per gap, plus an
  //     operator alert after ESCALATION_AGING_LIMIT consecutive observed
  //     steps (reset as soon as the actual request view carries the item).
  //     (v3.2.0 P0 fix: the former silent-repair replay into the outgoing
  //     delta is REMOVED — the loop admits delta messages verbatim as
  //     `user/message` events, so tool-role repairs landed on disk as
  //     role-illegal user messages that fail restart/resume/fork validation.
  //     lib/settlement.js's header holds the evidence trail.)
  //     Fail-soft with an operator-visible scar: a
  //     persistently broken seam (missing snapshotEvents, snapshot failure)
  //     logs ONE warning so silent blindness can never again masquerade as
  //     zero gaps (the 2026-12-07 lesson — the porting session saw zero
  //     receipts and nobody could tell "all quiet" from "the checker is
  //     dead"); the model context stays untouched in every case.
  // v3.6.1 — the watchdog now judges the FINAL request. Pre-step only records
  // the session/agent/position; the outer llm/stream listener (the always-
  // mounted marker stripper) runs the diff against options.messages, the
  // exact message array handed to the adapter. The final request is
  // authoritative: a result it carries is not a gap even if the pre-step
  // delta omitted it, and a settled result it lacks is a gap even if a
  // pre-step prediction would have carried it. The pending slot is bounded
  // (512 sessions, LRU-free overwrite per session; map insertion order is
  // refreshed on each pre-step) and holds no content beyond references to
  // the live session/agent plus the position.
  const watchPending = new Map()
  const WATCH_PENDING_LIMIT = 512
  let watchStepSeq = 0

  function rememberWatchStep(agent, session, turn, step) {
    const sid = String(session.id)
    if (!watchPending.has(sid) && watchPending.size >= WATCH_PENDING_LIMIT) {
      watchPending.delete(watchPending.keys().next().value)
    }
    watchPending.delete(sid)
    watchPending.set(sid, { agent, session, turn, step, seq: ++watchStepSeq })
  }

  function clearGapAging(agent) {
    const aging = state.gapAging.get(agent)
    if (aging !== undefined) aging.clear()
  }

  // Operator-side gap report (clean view §2): the receipt data structure
  // survives only as a log/monitor record — never as a model-visible message.
  // A gap ages per observed step, not per request attempt (retries of one
  // step share the pending record's seq); the count resets as soon as the
  // actual request view no longer lacks the item. `items` is the COMPLETE
  // gap list, not the text-truncated receipt slice, so an item beyond
  // maxItems still ages and is logged correctly.
  function recordObservedGaps(agent, items, stepSeq) {
    if (items.length === 0) {
      clearGapAging(agent)
      return
    }
    let logged = state.gapLogged.get(agent)
    if (logged === undefined) {
      logged = new Set()
      state.gapLogged.set(agent, logged)
    }
    if (logged.size > 4096) logged.clear()
    let aging = state.gapAging.get(agent)
    if (aging === undefined) {
      aging = new Map()
      state.gapAging.set(agent, aging)
    }
    if (aging.size > 512) aging.clear()
    const currentKeys = new Set()
    for (const item of items) {
      const key = item.kind === 'call' ? `call:${item.callId}` : `msg:${item.id}`
      currentKeys.add(key)
      if (!logged.has(key)) {
        logged.add(key)
        log('warn', `settlement gap detected (operator-only; model context kept clean): ${
          item.kind === 'call'
            ? `call ${item.callId} (${item.name}) settled ${receiptTimeIso(item.time)} is absent from the full model-visible view`
            : `user message ${item.id} delivered ${receiptTimeIso(item.time)} is absent from the full model-visible view`
        }`)
      }
      const record = aging.get(key) ?? { steps: 0, alerted: false, lastStep: 0 }
      if (record.lastStep !== stepSeq) {
        record.steps += 1
        record.lastStep = stepSeq
      }
      if (record.steps >= ESCALATION_AGING_LIMIT && !record.alerted) {
        record.alerted = true
        log('warn', `operator alert: ${key} still absent from the model view after ${record.steps} consecutive step(s); escalate to the operator — no in-context repair is performed (the delta channel cannot carry tool-role content; it would be persisted as a role-illegal user message), no model-side recovery protocol exists`)
      }
      aging.set(key, record)
    }
    for (const key of [...aging.keys()]) {
      if (!currentKeys.has(key)) aging.delete(key)
    }
    while (aging.size > 512) aging.delete(aging.keys().next().value)
  }

  function watchFinalRequest(options) {
    try {
      if (liveReceiptCheck() === 'off' || options?.signal?.aborted === true) return
      if (!isAgentLoopRequest(options)) return
      const sessionId = options?.sessionId === undefined || options?.sessionId === null
        ? ''
        : String(options.sessionId)
      if (sessionId === '') return
      const pending = watchPending.get(sessionId)
      if (pending === undefined || !Array.isArray(options.messages)) return
      const events = pending.session.snapshotEvents()
      const receipt = buildSettlementReceipt(options.messages, events, {
        windowMs: receiptWindowMs,
        maxItems: receiptMaxItems,
        argsPreviewChars: argumentsPreviewChars,
        receiptBodyChars,
        hotfixPresent,
      })
      recordObservedGaps(pending.agent, receipt?.allItems ?? receipt?.items ?? [], pending.seq)
    } catch (error) {
      log('warn', `settlement watch skipped (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  ctx.on('agent/pre-step', async ({ agent, messages, signal, turn, step }, next) => {
    // v3.6.1 — retry any failed recovery-tool register/dispose. The loop
    // captures this step's tool declarations BEFORE this event, so a success
    // here lands on the following step's request; the boot/volatile-update
    // microtask retry above is what can still catch the next capture.
    ensureFallbackAssembly('pre-step')
    // v3.4.0 fallback continuation — pin the loop position of the step whose
    // request is about to stream, keyed like the llm/stream wrapper reads it
    // (String(session.id) === String(options.sessionId)). recordLoopStep
    // handles the turn-boundary reset (priority 1) and the capacity LRU
    // eviction (priority 2) inside the bounded shard table — no whole-table
    // clear, no timer. Recording is skipped entirely while the fallback is
    // disabled. Pure bookkeeping, never model-visible.
    if (fallbackEnabled && liveFallbackEngaged() && agent?.session?.id !== undefined) {
      recordLoopStep(state, String(agent.session.id), { turn, step })
    }
    if (messages !== undefined && agent !== undefined
      && messages.some(message => message?.source?.kind === 'user')) {
      state.chains.delete(agent)
      state.interjections.set(agent, Date.now())
    }
    let decision = await next()
    if (decision.kind !== 'enter') return decision
    const session = agent?.session
    // Feature G (v2.2.1) — Component C: ONE persistent declaration-discipline
    // notice via the official pre-step injection shape. Dedup scans the FULL
    // model-visible view (deriveMessages ∪ delta), not the delta alone: the
    // delta never contains items admitted at earlier steps, so a delta-only
    // check re-injected the notice on every step (healthy A/B 2026-12-18:
    // two notices in one two-step session). One notice per session view;
    // the [tlg-declaration-notice] marker keeps it restart-safe (re-injected
    // once if history management later removes it).
    if (liveDeclarationLint() && signal?.aborted !== true && Array.isArray(decision.messages)
      && !decision.messages.some(isDeclarationNoticeMessage)) {
      let noticeSeen = false
      if (session !== null && typeof session === 'object' && typeof session.deriveMessages === 'function') {
        try {
          const derivedForNotice = session.deriveMessages()
          noticeSeen = Array.isArray(derivedForNotice) && derivedForNotice.some(isDeclarationNoticeMessage)
        } catch { /* fail-soft: fall back to the delta-only check above */ }
      }
      if (!noticeSeen) {
        decision = { ...decision, messages: [...decision.messages, buildDeclarationNoticeMessage()] }
        log('info', 'declaration notice injected (persistent; marker [tlg-declaration-notice])')
      }
    }
    if (liveReceiptCheck() === 'off' || signal?.aborted === true) {
      if (session !== null && typeof session === 'object' && session.id !== undefined) {
        watchPending.delete(String(session.id))
      }
      return decision
    }
    if (session === null || typeof session !== 'object' || agent === undefined) return decision
    if (typeof session.snapshotEvents !== 'function') {
      if (!state.receiptSeamReported) {
        state.receiptSeamReported = true
        log('warn', 'receipt watch unavailable: session.snapshotEvents missing — gaps cannot be detected on this session (operator-only; model context untouched)')
      }
      return decision
    }
    publishSessionToRecoverySlot(session)
    if (session.id !== undefined) rememberWatchStep(agent, session, turn, step)
    return decision
  })

  // -- Seam 6: agent/assistant-stream (Feature G observe) ---------------------
  // @mode emit, synchronous. SEND-SIDE 3.1/3.2: the protocol already reports
  // how each interaction ended — finish chunk, end outcome, block closure.
  // Fail-soft with visible scars: an observer error is logged and suppressed,
  // never allowed to break the stream it watches.
  if (observeEnabled) {
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (!liveObserve()) return // v3.5.0: switched off from the settings page
      try {
        observeAssistantStreamFrame(agent, frame, state.streamAttempts, state.lastAttemptByTurn, log)
      } catch (error) {
        log('warn', `stream observer suppressed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  // -- Seam 7: agent/turn-stopping (Feature G declaration lint) ----------------
  // @mode serial, awaited before the boundary commits (dsh-agent-loop
  // dispatches when turnEnds && inbox.nextStep is empty). The documented
  // objection path is agent.steer(...) — the machine re-reads its inbox and
  // runs another step, so the reminder AUTO-CONTINUES the turn. Rate-limited
  // per agent; autoNudge=false keeps the lint observe-only; environments
  // without agent.steer degrade to log-only.
  // v3.6.0 — the lint seam is mounted ALWAYS and gates on the live switch
  // inside: a boot with declarationLint=false no longer means the seam is
  // missing when the settings page turns it on (bidirectional hot switches).
  {
    ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
      if (signal?.aborted === true) return
      if (!liveDeclarationLint()) return // v3.5.0: switched off from the settings page
      try {
        let verdict = lintDeclarationTail(agent, turn, state, { autoNudge: liveLintAutoNudge() }).verdict
        if (verdict === 'no-stream') {
          // Live finding 2026-12-18: assistant-stream frames may not reach
          // plugin listeners — the lint must NOT depend on the observer.
          // Fallback to the original #291 message-level design: read the
          // last assistant message straight from the session.
          const session = agent?.session
          const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : undefined
          const fallback = lintDeclarationTailFromMessages(agent, Array.isArray(messages) ? messages : undefined, state, { autoNudge: liveLintAutoNudge() })
          if (fallback.verdict !== 'no-stream' && fallback.verdict !== 'not-declaration' && fallback.verdict !== 'has-tool-calls') {
            log('info', `declaration lint: session fallback engaged (observer record missing, turn=${turn})`)
          }
          verdict = fallback.verdict
        }
        if (verdict === 'steered') log('info', `declaration lint: steered continuation reminder (turn=${turn})`)
        else if (verdict === 'would-nudge') log('info', `declaration lint: HIT, observe-only (autoNudge=off, turn=${turn})`)
        else if (verdict === 'rate-limited') log('info', `declaration lint: HIT but rate-limited (turn=${turn})`)
        else if (verdict === 'no-stream') log('info', `declaration lint: no stream attempt observed (turn=${turn}; silence family 2.1/2.5)`)
        else if (verdict === 'steer-unavailable') log('warn', `declaration lint: HIT but agent.steer unavailable (turn=${turn}; observe-only)`)
      } catch (error) {
        log('warn', `declaration lint suppressed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  // -- Seam 8 (v3.0.0, PR#3): TURN_END forward declaration protocol -----------
  // Positive stop declaration replaces the negative "no call = done" guess.
  // shadow: register the protocol section, strip markers from committed
  // history, and log clean-stop compliance (no steering — the instrument).
  // active: additionally steer a bounded continuation when a turn stops
  // without tool calls and without the marker. The declaration lint above is
  // observe-only while v3 is non-off (one steer channel per turn). The
  // TLG_DISABLE kill-switch above still wins over everything v3 does.
  //
  // v3.4.0 — this seam also owns the fallback continuation's premises: the
  // continuation is an extension of THIS protocol, so it runs only while the
  // mode is non-off, the section registered, and the marker stripper
  // installed (see seam 9). The stripper itself is v3-mode INDEPENDENT: with
  // the protocol off no model is taught the marker, but a residual marker
  // (a session that ran while the protocol was on) must still never surface
  // in a reply.
  let v3SectionReady = false
  let v3StripperReady = false
  const v3StreamRecords = new Map() // sessionId -> { hadMarker, hadToolCall, at }
  const v3SteerCounts = new Map() // "sessionId@turn" -> steers issued
  // v3.6.0 — the protocol section registers ONCE (whenever the service
  // exists, whatever the boot mode) with DYNAMIC text: DSH resolves
  // section text per assembly and drops empty sections from the rendered
  // prompt, so `off` renders nothing and a page flip to shadow/active
  // teaches the marker from the very next request — no remount, and `off`
  // leaves no residual agreement paragraph. The compliance seam below is
  // likewise mounted ALWAYS and gates on the live mode inside, so a boot
  // with v3Mode=off is not a permanently missing seam.
  try {
    // Optional access can be unreachable from a plugin fiber's scope; the
    // bundle patch declares inject:['systemPrompt'] so ctx.systemPrompt
    // resolves through the declared hard dependency.
    const sp = ctx.systemPrompt ?? ctx.get?.('systemPrompt')
    if (sp && typeof sp.section === 'function') {
      sp.section({
        name: V3_SECTION_NAME,
        order: V3_SECTION_ORDER,
        text: () => (liveV3Mode() === 'off' ? '' : V3_SECTION_TEXT),
        interpolate: false,
      })
      v3SectionReady = true
      log('info', `v3: TURN_END protocol section registered (order=${V3_SECTION_ORDER}, text reads the live mode; off renders nothing)`)
    } else {
      log('warn', 'v3: systemPrompt service unavailable — protocol section not registered')
    }
  } catch (error) {
    log('warn', `v3: section registration suppressed: ${error instanceof Error ? error.message : String(error)}`)
  }
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (signal?.aborted === true) return
    try {
      // v3.5.0 — the mode reads live: switching off from the settings page
      // stops compliance logging and steering on the next turn boundary.
      const mode = liveV3Mode()
      if (mode === 'off') return
      const sid = agent?.session?.id ? String(agent.session.id) : null
      const record = sid ? v3StreamRecords.get(sid) : undefined
      if (!record) return // no wrapped final stream observed; nothing to judge
      if (record.hadMarker) {
        log('info', `v3: marker-compliant stop (turn=${turn})`)
        return
      }
      if (record.hadToolCall) return // plans to continue; not a stop candidate
      const tag = agentTag(agent)
      if (mode === 'shadow') {
        log('info', `v3 shadow: clean stop WITHOUT marker (turn=${turn}; agent=${tag}) — compliance miss recorded`)
        return
      }
      const key = `${sid}@${turn}`
      const steered = v3SteerCounts.get(key) ?? 0
      if (steered >= v3MaxSteers) {
        log('warn', `v3: clean stop without marker, steer bound reached (${steered}/${v3MaxSteers}, turn=${turn}) — standing down`)
        return
      }
      if (typeof agent?.steer !== 'function') {
        log('warn', `v3: agent.steer unavailable (turn=${turn}) — observe-only`)
        return
      }
      if (v3SteerCounts.size > 512) v3SteerCounts.clear()
      v3SteerCounts.set(key, steered + 1)
      agent.steer(buildTurnEndNudgeMessage(steered + 1, v3MaxSteers))
      log('info', `v3: steered bounded continuation ${steered + 1}/${v3MaxSteers} (turn=${turn}; agent=${tag})`)
    } catch (error) {
      log('warn', `v3 marker steer suppressed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  try {
    // Waterfall around EVERY streaming model call (retry, replay, routing).
    // Loop-built requests arrive deep-frozen and read-only; we only wrap the
    // outgoing chunk iterator, so frozen options are never mutated.
    ctx.on('llm/stream', (options, next) => {
      // v3.6.1 — the clean-view watchdog's authoritative basis is the actual
      // final request assembled by the loop; run it here, where options.messages
      // is exactly what the adapter is about to receive. Reading only, no
      // request mutation; the final watcher never blocks the model call.
      watchFinalRequest(options)
      const sid = options?.sessionId ? String(options.sessionId) : null
      const record = { hadMarker: false, hadToolCall: false, at: Date.now() }
      if (sid) v3StreamRecords.set(sid, record)
      return wrapStreamForMarker(next(), record)
    })
    v3StripperReady = true
    log('info', `v3: llm/stream marker stripper installed (mode=${v3Mode})`)
  } catch (error) {
    log('warn', `v3: llm/stream install suppressed: ${error instanceof Error ? error.message : String(error)}`)
  }

  // -- Seam 9 (v3.3.0): incomplete-output fallback continuation --------------
  // 第三解 (docs/CLEAN-VIEW-WATCHDOG.md): a loop step DSH finally
  // hands over clearly incomplete gets ONE synthesized `turn_continue` call
  // appended to its model output stream — BEFORE the loop commits the
  // assistant message — so DSH executes it as a real model action and the
  // fixed protocol result reaches the model in the next request. The
  // original output is passed through untouched; the injection is appended
  // after it and stays identifiable (tool name, `tlg-continue-` call-id
  // prefix, `[tlg-continue-turn]` result marker, this operator log).
  //
  // This listener is registered LAST on `llm/stream` ON PURPOSE: cordis
  // waterfall order makes the first-registered listener the outermost
  // wrapper, so registering after the v3 marker stripper puts THIS wrapper
  // closest to the adapter — it must judge the RAW text (the marker is
  // still present here) and let its synthetic chunks flow outward through
  // the stripper into the loop's durable record.
  //
  // v3.4.0 — premise interlock: the recovery tool is registered ONLY while
  // every premise holds, and one operator log names the missing premises
  // when the switch is on but the protocol is not in force. No middle
  // state: off means no registered tool and no injected call, so a
  // protocol-less healthy stop is never judged; a second recovery call in
  // one turn executes the tool body again and returns the same fixed
  // protocol text (the guard isolation in seams 1-3 keeps every
  // tool-name-filtered guard away from it).
  // v3.6.0 — dynamic assembly: the recovery tool's registration follows the
  // LIVE switch state (fallbackContinue × live v3Mode × structural
  // premises). A boot with the feature or the protocol off no longer means
  // the tool can never appear: a settings flip re-runs
  // ensureFallbackAssembly (via the loader/volatile-update listener above)
  // and the tool joins/leaves the request declarations without a remount.
  // No half-open state either direction: off ⇒ no declarations entry, no
  // recording, no injection; on + premises ⇒ the tool is declared and the
  // injection channel is the wrapper below. The llm/stream wrapper mounts
  // ALWAYS (after the stripper, so it stays the innermost wrapper) and
  // gates on the live engagement — disengaged it is a byte-identical
  // passthrough.
  let fallbackToolDispose = undefined
  let fallbackWrapperReady = true
  /** Whether the injection machinery was installed at all (structural). */
  const fallbackStructuralOk = () => v3SectionReady && v3StripperReady && fallbackWrapperReady
  /**
   * Align the recovery tool's registration with the live switch state.
   * `trigger` names what moved ('boot' / 'volatile-update') for the
   * operator log. Registration failure degrades loudly and honestly: one
   * warn line, the tool stays absent, nothing pretends to run.
   */
  function ensureFallbackAssembly(trigger) {
    const desired = liveFallbackContinue() && liveV3Mode() !== 'off' && fallbackStructuralOk()
    if (desired === fallbackEnabled) {
      fallbackAssemblyError = null
      fallbackAssemblyFailureLogged = null
      return
    }
    if (desired) {
      try {
        if (typeof ctx.tools?.register !== 'function') throw new Error('ctx.tools.register unavailable')
        fallbackToolDispose = ctx.tools.register(buildRecoveryToolDefinition())
        fallbackEnabled = true
        fallbackAssemblyError = null
        fallbackAssemblyFailureLogged = null
        log('info', `fallback: recovery tool registered (${trigger}) — active for subsequent requests`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        fallbackAssemblyError = `registration failed: ${message}`
        if (fallbackAssemblyFailureLogged !== fallbackAssemblyError) {
          fallbackAssemblyFailureLogged = fallbackAssemblyError
          log('warn', `fallback: recovery tool registration failed (${message}) — tool stays absent; retrying on the next step`)
        }
        if (trigger !== 'retry' && trigger !== 'pre-step') scheduleFallbackAssemblyRetry()
      }
    } else {
      try {
        fallbackToolDispose?.()
      } catch (error) {
        // The dispose handle is the registry splice: a throw means the tool
        // may still sit in the registry. Keep the handle and `fallbackEnabled`
        // true so state matches the declaration surface, and retry on every
        // following pre-step/volatile-update — never wait for another manual
        // settings change. While stale, the live engagement gate below keeps
        // the wrapper inert (no recording, no injection).
        const message = error instanceof Error ? error.message : String(error)
        fallbackAssemblyError = `disposal failed: ${message}`
        if (fallbackAssemblyFailureLogged !== fallbackAssemblyError) {
          fallbackAssemblyFailureLogged = fallbackAssemblyError
          log('warn', `fallback: recovery tool disposal failed (${message}) — stale declaration may remain until a retry succeeds; engine inactive; retrying on the next step`)
        }
        if (trigger !== 'retry' && trigger !== 'pre-step') scheduleFallbackAssemblyRetry()
        return
      }
      fallbackToolDispose = undefined
      fallbackEnabled = false
      fallbackAssemblyError = null
      fallbackAssemblyFailureLogged = null
      log('info', `fallback: recovery tool unregistered (${trigger}) — absent from subsequent requests; no recording, no injection`)
    }
  }
  /**
   * v3.6.1 — transient register/dispose failures get one immediate retry on
   * the microtask queue. The loop captures tool declarations BEFORE
   * agent/pre-step, so this is the one retry that can still land before the
   * next request is assembled; the next pre-step retry (below) is the fallback
   * when this one fails too. A retry never re-enqueues itself, so a
   * permanently broken handle cannot spin the event loop.
   */
  function scheduleFallbackAssemblyRetry() {
    if (fallbackRetryScheduled) return
    fallbackRetryScheduled = true
    queueMicrotask(() => {
      fallbackRetryScheduled = false
      ensureFallbackAssembly('retry')
    })
  }
  try {
    ctx.on('llm/stream', (options, next) => {
      // v3.5.0 — the engagement gates read live: TURN_END switched off and/or
      // the switch switched off stops recording AND injecting from the next
      // stream on; the per-turn budget reads live too. v3.6.0 — turning the
      // switch ON again at runtime works as well: the tool re-registers via
      // the volatile-update listener and this wrapper re-engages live.
      if (!liveFallbackEngaged()) return next()
      return wrapStreamForFallback(next(), {
        state,
        log,
        isLoopRequest: isAgentLoopRequest(options),
        sessionId: options?.sessionId ? String(options.sessionId) : null,
        signal: options?.signal,
        declaredTools: Array.isArray(options?.tools) ? options.tools.map(tool => tool?.name) : [],
        maxPerTurn: liveFallbackMaxPerTurn(),
      })
    })
  } catch (error) {
    fallbackWrapperReady = false
    log('warn', `fallback: llm/stream wrapper install suppressed (${error instanceof Error ? error.message : String(error)}) — no injection channel`)
  }
  ensureFallbackAssembly('boot')
  if (!fallbackEnabled) {
    const reasons = [
      ...(liveFallbackContinue() ? [] : ['fallbackContinue=false']),
      ...(liveV3Mode() !== 'off' ? [] : ['v3Mode=off']),
      ...(v3SectionReady ? [] : ['section=unavailable']),
      ...(v3StripperReady ? [] : ['stripper=unavailable']),
      ...(fallbackWrapperReady ? [] : ['wrapper=unavailable']),
      ...(fallbackAssemblyError === null ? [] : [fallbackAssemblyError]),
    ]
    if (!fallbackStructuralOk()) {
      log('warn', `fallback continuation disabled: TURN_END protocol premises unmet (${reasons.join(', ')}) — recovery tool not registered, no synthetic injection (needs remount/restart)`)
    } else if (fallbackAssemblyError !== null) {
      log('warn', `fallback continuation inactive: recovery tool not registered (${reasons.join(', ')}) — recovery tool unavailable; retrying on the next step`)
    } else if (v3EnvLocked) {
      const hint = v3Env === 'off'
        ? (liveFallbackContinue()
          ? 'TLG_V3=off is a startup-level lock: settings-page mode edits do not apply; unset TLG_V3 and restart DSH to assemble'
          : 'TLG_V3=off is a startup-level lock and fallbackContinue is off: enable that switch, unset TLG_V3, and restart DSH to assemble')
        : `TLG_V3=${v3Env} is a startup-level lock: settings-page mode edits do not apply; switching the switch on re-registers it without a remount`
      log('info', `fallback continuation inactive: recovery tool not registered (${reasons.join(', ')}) — ${hint}`)
    } else {
      log('info', `fallback continuation inactive: recovery tool not registered (${reasons.join(', ')}) — switching the switch/mode on re-registers it without a remount`)
    }
  }

  log('info', `active: replayAfter=${replayAfter} mode=${replayMode} reanchorAfter=${reanchorAfter} destructiveGuard=${destructiveGuard} cardAnswerReplay=${cardAnswerReplay}@${cardAnswerSimilarity} labelMap=${cardLabelMapping}@${cardLabelMapSimilarity} staleWriteHint=${staleWriteHint} readReplay=${readReplayMode}@${readReplayWindowMs} receiptCheck=${receiptCheck}(basis=full-visible-view; operator-side watch; in-context repair removed — v3.2.0 P0) createGuard=${createGuard}@${createGuardSimilarity}@${createGuardWindowMs}ms sideEffect=${sideEffectPolicy}@${sideEffectFoldWindowMs}ms declarationLint=${declarationLintEnabled} autoNudge=${autoNudgeEnabled} observe=${observeEnabled} v3=${v3Mode}@${v3MaxSteers} lintNudge=${lintAutoNudge} fallback=${fallbackEnabled}@${fallbackMaxPerTurn}/turn(dynamic-assembly) settings=on(volatile; same-signature family hot) envV3=${v3EnvLocked ? v3Env : 'unset'} envDisable=${process.env.TLG_DISABLE === '1'}`)
}

/**
 * v3.5.0 — read one config field that may be a live volatile reference (a
 * settings-page edit commits into the running references without a remount).
 * A reference reads through `.get()`; a plain value (offline tests, ordinary
 * boot rows) passes through; `undefined` yields the fallback either way.
 */
function readLive(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    const current = value.get()
    return current === undefined ? fallback : current
  }
  return value === undefined ? fallback : value
}

function StringArray(value, fallback) {
  if (value === undefined) return fallback
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error('tool-ledger-guard: expected an array of strings')
  }
  return value
}

/** Compile wildcard tool-name patterns; null sources yield an empty list. */
function WildcardArray(value, fallback) {
  const sources = value === undefined ? fallback : value
  if (sources === undefined || sources === null) return []
  if (!Array.isArray(sources) || sources.some(item => typeof item !== 'string')) {
    throw new Error('tool-ledger-guard: expected an array of pattern strings')
  }
  return sources.map(wildcardToRegExp)
}

/** Compile regex-source strings; falls back to the defaults only when unset. */
function PatternArray(value, fallback) {
  const sources = value === undefined ? fallback : value
  if (!Array.isArray(sources) || sources.some(item => typeof item !== 'string')) {
    throw new Error('tool-ledger-guard: expected an array of regex-source strings')
  }
  return sources.map(source => new RegExp(source, 'i'))
}

// ---------------------------------------------------------------------------
// Public surface — re-exports of the extracted lib/ modules. Names and the
// entry path are unchanged; every importer (tests, bundle) keeps importing
// this module.
// ---------------------------------------------------------------------------

export { __setHotfixProbe, probeHotfixPresence, resolveHotfixPresent } from './lib/hotfix-probe.js'
export { Config } from './lib/config.js'
export {
  sortJsonValue, canonicalizeArguments, signatureKey, wildcardToRegExp,
  extractTargetPath, fingerprintFileSync, fingerprintLine,
} from './lib/signature.js'
export {
  commandSimilarity, normalizeCommand, cardIntentText, textSimilarity,
  createIntentText, optionLabelsOf, LABEL_MAP_AMBIGUITY_MARGIN,
  mapSelectedLabel, mapAnsweredCard, parseAnsweredCard,
} from './lib/card-similarity.js'
export {
  previewArguments, lookupRecoveredResult, foldSessionLedger,
  buildSettlementReceipt, tailPendingToolCallIds,
  annexReceiptToMessages,
} from './lib/settlement.js'
export { createGuardState } from './lib/guard-state.js'
export {
  DECLARATION_NOTICE_MARKER, DECLARATION_NOTICE_TEXT, DECLARATION_NUDGE_TEXT,
  DECLARATION_NUDGE_WINDOW_MS, extractMessageText, isDeclarationNoticeMessage,
  buildDeclarationNoticeMessage, buildDeclarationNudgeMessage,
  DECLARATION_COLON_TAIL_RE, DECLARATION_FORWARD_VERB_RE, isDeclarationTail,
  classifyStreamAttempt, defaultStreamLogPath, appendStreamLog,
  observeAssistantStreamFrame, lintDeclarationTail, countAssistantToolCalls,
  lastAssistantTail, lintDeclarationTailFromMessages,
} from './lib/declaration-lint.js'
export { V3_TURN_END_MARKER } from './lib/turn-end.js'
export {
  RECOVERY_TOOL_NAME, RECOVERY_CALL_ID_PREFIX, RECOVERY_RESULT_MARKER,
  RECOVERY_TOOL_DESCRIPTION, recoveryProtocolText, buildRecoveryToolDefinition,
  MAX_FALLBACK_SESSIONS, recordLoopStep, touchFallbackSession,
  judgeStepClosure, synthesizeRecoveryCall, wrapStreamForFallback,
} from './lib/fallback-continue.js'
