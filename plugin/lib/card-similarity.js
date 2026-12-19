/**
 * Dice coefficient over whitespace-token bigrams of normalized commands.
 * 1.0 = same token stream; low values = materially different commands.
 */
export function commandSimilarity(a, b) {
  const grams = (text) => {
    const tokens = text.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return []
    if (tokens.length === 1) return [tokens[0]]
    const out = []
    for (let i = 0; i < tokens.length - 1; i++) out.push(`${tokens[i]} ${tokens[i + 1]}`)
    return out
  }
  const ga = grams(a)
  const gb = grams(b)
  if (ga.length === 0 || gb.length === 0) return 0
  const counts = new Map()
  for (const g of ga) counts.set(g, (counts.get(g) ?? 0) + 1)
  let overlap = 0
  for (const g of gb) {
    const c = counts.get(g) ?? 0
    if (c > 0) {
      overlap++
      counts.set(g, c - 1)
    }
  }
  return (2 * overlap) / (ga.length + gb.length)
}

/** Normalize a shell command for comparison: lowercase, collapse space, strip quotes. */
export function normalizeCommand(command) {
  return String(command)
    .toLowerCase()
    .replace(/["'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * P2-A — stable semantic text of one card call: per question (sorted by id)
 * header + question text + sorted option labels. Variant regenerations of the
 * same intent differ in free wording (which lowers the score a little) while
 * headers and option labels carry the strongest intent signal.
 */
export function cardIntentText(argumentsValue) {
  const questions = argumentsValue !== null && typeof argumentsValue === 'object'
    && Array.isArray(argumentsValue.questions)
    ? [...argumentsValue.questions]
    : []
  questions.sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
  return questions.map(question => {
    const header = typeof question?.header === 'string' ? question.header : ''
    const text = typeof question?.question === 'string' ? question.question : ''
    const labels = Array.isArray(question?.options)
      ? question.options.map(option => (typeof option?.label === 'string' ? option.label : '')).filter(Boolean).sort().join(',')
      : ''
    return [header, text, labels].filter(part => part.length > 0).join('|')
  }).join('\n')
}

/**
 * Dice coefficient over character bigrams of normalized text. Chosen over
 * commandSimilarity's token bigrams because CJK card text has no whitespace
 * tokens (whole sentences would degenerate into single tokens). 1.0 = same
 * normalized text.
 */
export function textSimilarity(a, b) {
  const grams = (text) => {
    const t = String(text).toLowerCase().replace(/\s+/g, ' ').trim()
    if (t.length === 0) return []
    if (t.length === 1) return [t]
    const out = []
    for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2))
    return out
  }
  const ga = grams(a)
  const gb = grams(b)
  if (ga.length === 0 || gb.length === 0) return 0
  const counts = new Map()
  for (const g of ga) counts.set(g, (counts.get(g) ?? 0) + 1)
  let overlap = 0
  for (const g of gb) {
    const c = counts.get(g) ?? 0
    if (c > 0) {
      overlap++
      counts.set(g, c - 1)
    }
  }
  return (2 * overlap) / (ga.length + gb.length)
}

/**
 * v2.1.0 — semantic text of ONE call for the create guard. Half-mechanical by
 * design (the v2.0.0 lesson: patch layers, not tools): no per-tool field
 * switch. A call qualifies when its name carries creation semantics
 * (create/add/spawn/register/schedule/fork/attach) OR its arguments carry a
 * long free-text field — the shape of stateful creators. The intent text is
 * ALL string argument values joined (objective/subject/prompt alike need no
 * per-tool knowledge); idempotent classes (file writes, shell, reads) are
 * excluded by the caller — byte-level repeats of those are already held by
 * signature replay, fingerprints, and the chain path. Empty string = the call
 * does not qualify and the guard must skip it.
 */
export function createIntentText(toolName, argumentsValue) {
  if (argumentsValue === null || typeof argumentsValue !== 'object') return ''
  const nameQualifies = /create|add|spawn|register|schedule|fork|attach|agent/i.test(toolName)
  const strings = []
  const collect = (value) => {
    if (typeof value === 'string') {
      if (value.length > 0) strings.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item)
      return
    }
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) collect(item)
    }
  }
  collect(argumentsValue)
  if (!nameQualifies) {
    // Fallback: a ≥20-char free-text argument field is the shape of a
    // stateful creator (prompt/objective/description bodies).
    if (!strings.some(value => value.length >= 20)) return ''
  }
  return strings.join('|')
}

/** All option labels of one card call's arguments. */
export function optionLabelsOf(argumentsValue) {
  const out = []
  const questions = argumentsValue !== null && typeof argumentsValue === 'object'
    && Array.isArray(argumentsValue.questions)
    ? argumentsValue.questions
    : []
  for (const question of questions) {
    if (question === null || typeof question !== 'object' || !Array.isArray(question.options)) continue
    for (const option of question.options) {
      if (option !== null && typeof option === 'object'
        && typeof option.label === 'string' && option.label.length > 0) {
        out.push(option.label)
      }
    }
  }
  return out
}

/**
 * Ambiguity margin for fuzzy label mapping (v1.3.0): the best candidate must
 * beat the runner-up by MORE than this much, or the choice counts as
 * ambiguous (several new labels close in score, no unique winner) and the
 * card must not replay. Calibrated against the 12·1 night cards, whose
 * correct matches lead by 0.267–0.500.
 */
export const LABEL_MAP_AMBIGUITY_MARGIN = 0.08

/**
 * P2-A (v1.3.0) — map ONE answered label onto a new card's option labels.
 * Exact matches are used verbatim without guessing. Otherwise the best
 * character-bigram match must be a UNIQUE clear winner: strictly above every
 * other option, ahead of the runner-up by more than the ambiguity margin,
 * and at or above minSimilarity. Undefined = no trustworthy mapping — the
 * caller must NOT replay the card.
 */
export function mapSelectedLabel(label, optionLabels, options = {}) {
  const minSimilarity = typeof options.minSimilarity === 'number' ? options.minSimilarity : 0.2
  const ambiguityMargin = typeof options.ambiguityMargin === 'number'
    ? options.ambiguityMargin
    : LABEL_MAP_AMBIGUITY_MARGIN
  if (typeof label !== 'string' || label.length === 0 || !Array.isArray(optionLabels)) return undefined
  if (optionLabels.some(candidate => candidate === label)) {
    return { label, sim: 1, exact: true }
  }
  const scores = optionLabels
    .map(candidate => ({ label: candidate, sim: textSimilarity(label, candidate) }))
    .sort((a, b) => b.sim - a.sim)
  const best = scores[0]
  const runnerUp = scores.length > 1 ? scores[1].sim : 0
  if (best === undefined || best.sim < minSimilarity) return undefined
  if (runnerUp >= best.sim - ambiguityMargin) return undefined
  return { label: best.label, sim: best.sim, exact: false }
}

/**
 * P2-A (v1.3.0) — rewrite an answered card's value for a variant re-ask that
 * reworded the option labels. Pairs the old card's questions with the new
 * card's by sorted id (the same pairing cardIntentText compares; equal
 * question counts required), then maps every selected label onto its paired
 * question's options via mapSelectedLabel. Undefined when ANY answer cannot
 * be mapped — no trustworthy replay. On success returns a NEW value (the
 * ledger's stored answer is never mutated) whose selected labels are the new
 * card's real options, plus a mapping list (non-verbatim maps only) for the
 * replay banner.
 */
export function mapAnsweredCard(oldArguments, answeredValue, newArguments, options = {}) {
  const questionsOf = (args) => args !== null && typeof args === 'object'
    && Array.isArray(args.questions)
    ? [...args.questions].sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
    : []
  const answers = answeredValue !== null && typeof answeredValue === 'object'
    && Array.isArray(answeredValue.answers)
    ? answeredValue.answers
    : []
  const oldQuestions = questionsOf(oldArguments)
  const newQuestions = questionsOf(newArguments)
  if (oldQuestions.length === 0 || oldQuestions.length !== newQuestions.length) return undefined
  if (answers.length === 0) return undefined
  const mapping = []
  const rewrittenAnswers = []
  for (const answer of answers) {
    if (answer === null || typeof answer !== 'object') return undefined
    const oldIndex = oldQuestions.findIndex(q => q !== null && typeof q === 'object' && q.id === answer.id)
    if (oldIndex < 0) return undefined
    const pool = optionLabelsOf({ questions: [newQuestions[oldIndex]] })
    const selected = Array.isArray(answer.selected) ? answer.selected : []
    const mappedSelected = []
    for (const label of selected) {
      if (typeof label !== 'string') {
        mappedSelected.push(label)
        continue
      }
      const mapped = mapSelectedLabel(label, pool, options)
      if (mapped === undefined) return undefined
      if (!mapped.exact) mapping.push({ from: label, to: mapped.label, sim: mapped.sim })
      mappedSelected.push(mapped.label)
    }
    rewrittenAnswers.push({ ...answer, selected: mappedSelected })
  }
  return { value: { ...answeredValue, answers: rewrittenAnswers }, mapping }
}

/**
 * Extract { labels, value } from a settled card's ledger entry: prefer the
 * canonical value ({answers:[...]}), fall back to the rendered content's
 * answers JSON. Undefined when neither parses — the caller must NOT replay
 * an answer it cannot read.
 */
export function parseAnsweredCard(entry) {
  const fromAnswers = (answers) => {
    if (!Array.isArray(answers)) return undefined
    const labels = []
    for (const answer of answers) {
      if (answer === null || typeof answer !== 'object') continue
      if (Array.isArray(answer.selected)) {
        for (const label of answer.selected) {
          if (typeof label === 'string' && label.length > 0) labels.push(label)
        }
      }
    }
    return { labels, value: { answers } }
  }
  if (entry !== null && typeof entry === 'object'
    && entry.value !== undefined && entry.value !== null
    && typeof entry.value === 'object' && Array.isArray(entry.value.answers)) {
    const parsed = fromAnswers(entry.value.answers)
    if (parsed !== undefined) return parsed
  }
  const content = entry !== null && typeof entry === 'object' ? entry.content : undefined
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block === null || typeof block !== 'object' || block.type !== 'text'
        || typeof block.text !== 'string') continue
      try {
        const parsedText = JSON.parse(block.text)
        if (parsedText !== null && typeof parsedText === 'object' && Array.isArray(parsedText.answers)) {
          const parsed = fromAnswers(parsedText.answers)
          if (parsed !== undefined) return parsed
        }
      } catch {
        /* not JSON — keep scanning the remaining blocks */
      }
    }
  }
  return undefined
}
