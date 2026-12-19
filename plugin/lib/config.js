import z from '@deepseek-ai/schemastery'

/**
 * Plugin config. Every field has a safe default; the patch row may override.
 * The schema validates the row's config at activation.
 */
export const Config = z.object({
  /** Replay from the Nth consecutive same-signature call. Minimum 2. */
  replayAfter: z.number().default(2).volatile(),
  /** 'all' replays every tracked tool; 'mutating' only shell/fs mutators; 'off' records only. */
  replayMode: z.string().default('all').volatile(),
  /** Wildcard tool-name patterns eligible for replay tracking. */
  replayInclude: z.array(z.string()).default(['*']),
  /**
   * Tools excluded from replay. Polling/control tools MUST stay here:
   * repeating them is legitimate waiting, and a cached answer would freeze
   * the loop (wait_agent, job_output, ...). ask_user_question is excluded
   * per P3 semantics: only the PENDING window is deduplicated; a fresh ask
   * after the previous one was answered must genuinely re-ask.
   */
  replayExclude: z.array(z.string()).volatile().default([
    'wait_agent', 'job_output', 'job_list', 'job_kill',
    'terminal_read', 'terminal_send', 'terminal_signal',
    'user_terminal_read', 'ask_user_question',
    // v3.3.0 — the dedicated recovery tool: its repeat IS the protocol at
    // work; a cached answer must never stand in for the fixed result text.
    'turn_continue',
  ]),
  /** Wildcard tool-name patterns that get an on-disk fingerprint appended. */
  fingerprintTools: z.array(z.string()).default([
    'write', 'edit', 'str_replace_editor', 'apply_patch',
  ]),
  /** Argument names inspected (in order) to find a call's primary file target. */
  fingerprintTargetArgs: z.array(z.string()).default(['file_path', 'path']),
  /** Tools whose user-visible card must never be double-issued while pending. */
  cardTools: z.array(z.string()).default(['ask_user_question']),
  /** 'any' suppresses any new card while one is pending; 'same-signature' only identical ones. */
  cardPendingPolicy: z.string().default('any'),
  /**
   * Consecutive REPLAYS (not raw repeats) that trigger the re-anchor notice.
   * Raw repeat counting is deliberately NOT used: a model legitimately
   * re-reading a file that an external process keeps changing must not be
   * nagged. Minimum 3.
   */
  reanchorAfter: z.number().default(4),
  /** Maximum chars of canonical arguments echoed in notices. */
  argumentsPreviewChars: z.number().default(300),
  /**
   * Destructive near-duplicate guard mode:
   * 'annotate' (default) lets the call run but stamps a warning into the result;
   * 'deny' refuses a near-duplicate destructive command inside the window;
   * 'off' disables the guard.
   */
  destructiveGuard: z.string().default('annotate'),
  /** Regex-source strings classifying a shell command as destructive. */
  destructivePatterns: z.array(z.string()).default([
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
  ]),
  /** Dice-coefficient token-bigram similarity threshold for the guard. */
  destructiveSimilarity: z.number().default(0.82),
  /** Window (ms) in which a previous destructive command is considered recent. */
  destructiveWindowMs: z.number().default(300000),
  /** Per-agent ledger entries retained (LRU eviction beyond this). */
  ledgerSize: z.number().default(256),
  /**
   * P2-A — answered-card variant replay. When a card was ANSWERED and the
   * model re-issues a near-identical card (the lost-answer loop: the user's
   * answer never reached the model), 'replay' serves the user's actual answer
   * from the ledger without re-prompting; 'annotate' lets the card issue but
   * stamps a warning into its result; 'off' disables the guard entirely.
   */
  cardAnswerReplay: z.string().default('replay'),
  /** Window (ms) in which an answered card stays eligible for P2-A replay. */
  cardAnswerWindowMs: z.number().default(600000),
  /**
   * Dice-coefficient character-bigram similarity over normalized card intent
   * text. Calibrated on the 2026-12-01 live incident evidence: same-intent
   * variant pairs score 0.440–0.724, different-intent pairs 0.069–0.146
   * (evidence_fork/calibration_check.mjs). Minimum 0.3, maximum 1.
   */
  cardAnswerSimilarity: z.number().default(0.35),
  /**
   * P2-A (v1.3.0) — option-label mapping for the answered-replay gate. A
   * jitter re-ask can rewrite the option labels along with the question
   * (the 2026-12-01 night dual-card shape). 'fuzzy' (default) maps each
   * label the user actually chose onto the new card's options by
   * character-bigram similarity — exact matches are used verbatim, anything
   * else must be a UNIQUE clear best match (runner-up behind the ambiguity
   * margin, at or above cardLabelMapSimilarity) — and the replayed answer's
   * selected labels are rewritten to the new card's real options; a choice
   * that cannot be mapped (or is ambiguous) does NOT replay. 'off' restores
   * the v1.2.0 exact gate: every chosen label must exist verbatim among the
   * new options.
   */
  cardLabelMapping: z.string().default('fuzzy'),
  /**
   * Minimum character-bigram similarity for a fuzzy label mapping.
   * Calibrated on the 2026-12-01 night evidence: the correct isolated best
   * matches score 0.267 / 0.500 with every other option at exactly 0.000
   * (evidence_fork/evidence_cards_20261201_night.jsonl), so uniqueness does
   * the real work and this floor only rejects weak unique overlaps.
   * Minimum 0.05, maximum 1.
   */
  cardLabelMapSimilarity: z.number().default(0.2),
  /**
   * P2-A' — stale-write hint. A FAILED fingerprint-tool call (e.g. an edit
   * reporting old_string-not-found) on a file this agent recently WROTE is
   * the lost-write loop signature: the earlier write's result probably never
   * reached the model, so its mental model of the file is stale. The ledger
   * already holds that record — 'annotate' surfaces it on the error result;
   * 'off' disables the hint.
   */
  staleWriteHint: z.string().default('annotate'),
  /** Window (ms) in which a prior write counts for the stale-write hint. */
  staleWriteWindowMs: z.number().default(600000),
  /**
   * Feature B (v2.0.0) — read-class windowed replay total switch.
   * 'replay' (default) serves a cached outcome to a same-signature call on a
   * read-only tool within the window WITHOUT re-executing (chain continuity
   * NOT required — the A-B-A shape included); 'annotate' executes fresh but
   * stamps a read-repeat warning; 'off' disables the window path entirely
   * (consecutive-chain P1a semantics remain untouched by this switch).
   * v3.6.0 — settings-page switch (volatile): the seam reads it LIVE, so
   * off ⇔ replay/annotate flips apply to the next request without a remount.
   */
  readReplayMode: z.string().default('replay').volatile(),
  /**
   * Feature F (v2.2.0) — side-effect window fold. A same-signature call on a
   * side-effect tool (sideEffectTools + shell + fs mutators) whose FIRST
   * settlement is inside sideEffectFoldWindowMs AND after this agent's
   * latest user interjection folds to the first outcome without
   * re-execution — the amplifier-duplicate shape (one model intent, N
   * arrivals in one round) executes exactly once. 'fold' stamps a
   * model-visible "already ran" banner onto the first outcome; 'off'
   * records only. v3.6.0 — settings-page switch (volatile): the seam reads
   * it LIVE (and only for tools that pass the include/exclude filters), so
   * off ⇔ fold flips apply to the next request without a remount.
   */
  sideEffectPolicy: z.string().default('fold').volatile(),
  /**
   * Tool-name wildcards treated as side-effect tools beyond shell + fs
   * mutators: spawn/send/schedule/task-board mutations where one execution
   * per intent is the whole point of the fold.
   */
  sideEffectTools: z.array(z.string()).default([
    'subagent', 'subagent_fork', 'send_message',
    'schedule_create', 'schedule_edit',
    'team_task_create', 'team_task_update', 'team_task_delete',
  ]),
  /** Window (ms) in which a prior side-effect settlement stays fold-eligible. */
  sideEffectFoldWindowMs: z.number().default(600000),
  /**
   * Feature G (v2.2.1) — declaration stream observability (SEND-SIDE
   * 20261217). observe: component A — the agent/assistant-stream five-silence
   * classifier; per-attempt records append to
   * ~/.dsh/logs/tool-ledger-guard-stream.log (JSONL) and feed the lint.
   * v3.6.0 — NOT a settings form field (volatile projection revoked): it is
   * boot/patch-row configuration only; the page never showed it as a control.
   */
  observe: z.boolean().default(true),
  /**
   * Feature G (v2.2.1) — declaration-tail lint. true: component B checks the
   * closing turn for a declared action with zero tool calls (agent/
   * turn-stopping, serial) and component C injects the ONE persistent
   * pre-step discipline notice. false disables both.
   */
  declarationLint: z.boolean().default(true).volatile(),
  /** Gate for the lint's steered continuation reminder; detection stays observe-only when false. */
  autoNudge: z.boolean().default(true).volatile(),
  /**
   * v3.0.0 (PR#3 TURN_END) — forward turn-end declaration protocol.
   * 'off' keeps v2.3 behavior. 'shadow' (default) registers the <<<TURN_END>>>
   * protocol section, strips the marker from committed history via the
   * llm/stream waterfall, and RECORDS clean-stop compliance without steering
   * (the compliance-rate instrument). 'active' additionally steers a bounded
   * continuation request (v3MaxSteers per turn) when a turn stops with no
   * tool call and no marker. Env TLG_V3 overrides at boot; the declaration
   * lint's autoNudge is forced observe-only while v3 is non-off.
   * The marker stripper is installed in every mode (an untaught model's
   * residual marker must never surface in a reply), but 'off' also disables
   * the fallback continuation entirely (see fallbackContinue).
   */
  v3Mode: z.string().default('shadow').volatile(),
  /**
   * v3.5.0 — settings-page env facts (read-only diagnostics, never a user
   * control). true when TLG_V3 named a valid mode at boot: the TURN_END mode
   * is then decided by the environment for the whole process, and the page
   * says so instead of implying the form control is in charge. Maintained by
   * the bundle mount row's boot-time expressions (cordis.patch.yml), not by
   * hand.
   */
  envLockV3: z.boolean().default(false).volatile(),
  /**
   * v3.5.0 — settings-page env facts. The TLG_V3 VALUE when the environment
   * locked the mode at boot ('off' / 'shadow' / 'active'), '' when unset: it
   * lets the page derive dependency display (continue-flow availability,
   * autoNudge inertness) from the mode that actually runs instead of the
   * config-layer mirror. Maintained by the bundle mount row's boot-time
   * expressions (cordis.patch.yml), not by hand.
   */
  envV3Mode: z.string().default('').volatile(),
  /**
   * v3.5.0 — settings-page env facts. true when TLG_DISABLE=1 held at boot:
   * apply() installed nothing, so no form edit can change the effective
   * behavior until the variable is unset and DSH restarts. The page renders
   * one banner and disables every control while this stands.
   */
  envLockDisable: z.boolean().default(false).volatile(),
  /** v3.0.0 — steer bound per turn before the marker protocol stands down. */
  v3MaxSteers: z.number().default(3),
  /** Wildcard tool-name patterns eligible for the read-class window path. */
  readReplayTools: z.array(z.string()).default(['read', 'grep', 'glob']),
  /** Window (ms) counted from a read call's ORIGINAL settlement inside which the window path may replay it. */
  readReplayWindowMs: z.number().default(300000),
  /**
   * Feature A (v2.0.0) — universal settlement receipt.
   * 'annotate' (default) diffs the persisted session event stream against the
   * FINAL model-visible request (`llm/stream` options.messages, assembled
   * after pre-step; v3.6.1) and handles each settlement the model actually
   * misses entirely outside the model: gap logs, dedup and aging are
   * operator-side telemetry only. A gap ages per observed step (retries of
   * one step dedup to one step) and resets as soon as an actual request view
   * carries the item. No in-context repair exists (v3.2.0 P0 fix — the former
   * delta-channel replay landed tool-role content on disk as role-illegal
   * user messages; see lib/settlement.js). 'off' disables the check
   * entirely (no detection, no logging).
   */
  receiptCheck: z.string().default('annotate').volatile(),
  /** Lookback window (ms) for the receipt check; 0 covers the whole session (default). */
  receiptWindowMs: z.number().default(0),
  /** Maximum settled items named in ONE receipt message (context-bloat guard). */
  receiptMaxItems: z.number().default(8),
  /**
   * v2.1.2 — bound for card-answer bodies annexed into receipts (chars).
   * The v2.1.1 unbounded capture leaked ~9.7KB through the receipt channel
   * during the 13:31 wedge (WEDGE-CASE-20261207). 800 keeps a card answer
   * intact (a handful of labels + prose) while capping worst-case bloat:
   * 8 items × 800 ≈ 6.4KB ceiling per receipt.
   */
  receiptBodyChars: z.number().default(4096),
/**
* v2.1.5 — coveredByHotfix degradation (12-08 consumer review, 5/5 AGREE): when
* the dsh-pairing-hotfix placeholder covers lost tool results, such receipts
* collapse to a two-line preamble + one-line items (id + name + args + marker
* kept; counts dropped). User-message items are NEVER degraded — the hotfix
* has no placeholder shape for them.
*/
  /**
   * v2.1.6 — FALLBACK ONLY, for when field detection cannot resolve the lib.
   * On first receipt build the guard probes the actual dsh-llm-deepseek
   * bytes for the dsh-pairing-hotfix marker and caches the answer for the
   * session (12-08 review Finding 1: config-trust drift window after an npx
   * refresh repaints the lib). v2.1.5 degradation semantics unchanged:
   * covered tool-result items collapse to one line (answer/body/subHint
   * kept; counts dropped). User-message items are NEVER degraded — the
   * hotfix has no placeholder shape for them.
   */
  hotfixPresent: z.boolean().default(true),
  /**
   * v2.1.0 — stateful-creator near-duplicate guard (the G2/G3 lesson: a lost
   * step regenerates the same intent with NEW call ids and REWORDED payloads,
   * so call-id/payload-hash idempotency cannot catch it — the 2026-12-07
   * double create_goal and dual task-board wave). 'annotate' (default) lets
   * the call run but stamps a warning when a semantically similar creation by
   * the same agent settled recently; 'off' disables the guard. Never 'deny':
   * legitimate re-creation after an acknowledged failure must stay possible.
   */
  createGuard: z.string().default('annotate'),
  /** Tools the create guard watches (stateful creators only). */
  createGuardTools: z.array(z.string()).default([
    'create_goal', 'team_task_create', 'subagent', 'schedule_create', 'workflow',
  ]),
  /** Character-bigram similarity threshold for the create guard (same calibration as cardAnswerSimilarity). */
  createGuardSimilarity: z.number().default(0.35),
  /** Window (ms) in which a prior similar creation counts for the create guard. */
  createGuardWindowMs: z.number().default(600000),
  /**
   * v3.4.0 — incomplete-output fallback continuation (第三解, docs/
   * CLEAN-VIEW-WATCHDOG.md). true: a loop step that closes clearly incomplete
   * (no tool call and no turn-end marker; finish claiming calls with none
   * assembled; max-token truncation without tool-call deltas) gets ONE
   * synthesized `turn_continue` call appended to its output stream, DSH
   * executes it, and the fixed protocol result steers the next attempt.
   * Per-turn injection budget: fallbackMaxPerTurn; exhausted ⇒ the next
   * incomplete step ends the turn with a DSH-visible error.
   * v3.6.0 — BIDIRECTIONALLY hot (settings-page switch): the recovery tool's
   * registration follows the LIVE switch and TURN_END premises — switching
   * off removes the tool from the request declarations and stops recording
   * and injection on the next request; switching it (and the protocol) back
   * on re-registers the tool without a remount, even when the feature was
   * off at boot. No "registered but inert" middle state: off means no
   * declarations entry and no injected call. Env TLG_V3 / TLG_DISABLE stay
   * boot-level overrides. The feature also requires the TURN_END protocol
   * machinery (protocol section registered, marker stripper installed);
   * a broken premise degrades with one honest operator log line, never a
   * false "on". Per-session state lives in a bounded table (512 sessions,
   * LRU eviction; a new turn resets that session's budget immediately).
   */
  fallbackContinue: z.boolean().default(true).volatile(),
  /** v3.3.0 — fallback injections allowed per turn before the error terminal. */
  fallbackMaxPerTurn: z.number().default(3).volatile(),
})
