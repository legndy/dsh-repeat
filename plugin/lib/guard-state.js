/** All per-process guard state, keyed by live Agent objects. */
export function createGuardState() {
  return {
    /** Agent -> { key, count, replayStreak } — reminder-style chain + replay-only streak. */
    chains: new WeakMap(),
    /** v2.1.13-B — Agent flag: full receipt header already delivered once this session. */
    receiptHeaderShown: new WeakSet(),
    /** Agent -> Map(signatureKey -> ledger entry). */
    ledgers: new WeakMap(),
    /** Agent -> pending card { tool, key, callId, atIso } while a card awaits the user. */
    pendingCards: new WeakMap(),
    /** Agent -> [{ at, norm, callId }] recent destructive dispatches. */
    destructive: new WeakMap(),
    /** ToolExecution objects whose outcome was served from the ledger. */
    replayed: new WeakSet(),
    /** Feature F — ToolExecution objects folded via the side-effect window. */
    sideEffectFolded: new WeakSet(),
    /** exec -> prior destructive dispatch, for the post-execute annotation stamp. */
    annotateDestructive: new WeakMap(),
    /** Global recent-activity ring for diagnostics (not model-facing). */
    activity: [],
    /** P2-A — dispatch outcomes served from an answered card's ledger entry. */
    answeredReplayed: new WeakSet(),
    /** P2-A — exec -> matched answered entry, for the post-execute stamp. */
    answerReplayInfo: new WeakMap(),
    /** P2-A — exec -> matched answered entry, annotate-mode post-execute stamp. */
    annotateAnswered: new WeakMap(),
    /** P2-A — Agent -> [order] fresh-dispatch sequence numbers (intervening gate). */
    dispatchTimes: new WeakMap(),
    /** P2-A — global monotonic event counter backing the sequence numbers. */
    order: 0,
    /**
     * Feature B — Agent -> ms timestamp of the latest user interjection seen
     * at pre-step. Window-path eligibility requires the cached settlement to
     * postdate it: a repeat after fresh user input is intent, not a lost loop
     * (same philosophy as the P1a chain reset).
     */
    interjections: new WeakMap(),
    /** Feature B annotate mode — exec -> prior settlement for the post-execute stamp. */
    annotateReadReplay: new WeakMap(),
    /**
     * Feature G component A — in-flight assistant-stream attempt records,
     * keyed `${attemptId}#${revision}`; finalized (and removed) on the end
     * frame, with the winner archived into lastAttemptByTurn.
     */
    streamAttempts: new Map(),
    /** Feature G — `${agentTag(agent)}|${turn}` -> latest finalized attempt record. */
    lastAttemptByTurn: new Map(),
    /** Feature G component B — Agent -> ms timestamp of the last steered nudge (rate limit). */
    declNudgeAt: new WeakMap(),
    /**
     * v2.1.0 create guard — exec -> { sim, settledAt, callId, text } for the
     * post-execute stamp, when a near-identical earlier creation was found at
     * dispatch time (annotate mode only).
     */
    annotateCreate: new WeakMap(),
    /**
     * v2.1.0 receipt visibility — true once the one-time "receipt check
     * unavailable" warning has been logged (operator side), so a persistently
     * broken seam surfaces once instead of staying silently dead (the
     * 2026-12-07 lesson: fail-soft ATE the evidence — zero receipts looked
     * exactly like zero gaps). Clean view: the warning never enters the
     * model context.
     */
    receiptSeamReported: false,
    /**
     * Clean view — Agent -> Set(`call:<id>` / `msg:<id>`) gap keys already
     * reported to the operator log, so a persistent gap warns once instead
     * of spamming every step. Bounded: cleared past 4096 keys.
     */
    gapLogged: new WeakMap(),
    /**
     * Clean view — Agent -> Map(gap key -> { steps, alerted, lastStep }):
     * consecutive observed final-request steps a gap stayed unrepaired; at
     * ESCALATION_AGING_LIMIT the silent-retry budget is reported as exhausted
     * (operator-side alert). Entries are cleared when the actual request
     * view carries the item again; retries inside one step count once.
     */
    gapAging: new WeakMap(),
    /**
     * v3.4.0 fallback continuation — the ONE bounded per-session state table:
     * sessionId -> { turn, step, injections, judgedSteps:Set } for the
     * session's CURRENT turn only. Map insertion order is the LRU touch
     * order (refreshed by touchFallbackSession on every update). Capacity is
     * MAX_FALLBACK_SESSIONS (lib/fallback-continue.js): eviction happens
     * only before a new registration, least-recently-touched first; a turn
     * boundary resets the shard in place. No TTL sweep, no timer, no
     * whole-table clear — and no reset ever touches another session's shard.
     */
    fallbackSessions: new Map(),
  }
}

/** Tools considered shell-executors for the destructive guard. */
export const SHELL_TOOLS = new Set(['bash', 'pwsh'])

export function matchAny(patterns, value) {
  return patterns.some(regexp => regexp.test(value))
}

export function modeAllowsReplay(mode, toolName, mutatingPatterns) {
  if (mode === 'off') return false
  if (mode === 'mutating') return matchAny(mutatingPatterns, toolName)
  return true
}
