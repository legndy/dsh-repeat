import { createHash } from 'node:crypto'
import { statSync, readFileSync } from 'node:fs'

/** Deep key-sort of a parsed-JSON value so property order never splits signatures. */
export function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) sorted[key] = sortJsonValue(value[key])
    return sorted
  }
  return value
}

/** Canonical string form of a call's arguments: deep key-sort, then stringify. */
export function canonicalizeArguments(argumentsValue) {
  return JSON.stringify(sortJsonValue(argumentsValue))
}

/** One call's ledger signature: [toolName, canonicalArguments]. */
export function signatureKey(toolName, argumentsValue) {
  return JSON.stringify([toolName, canonicalizeArguments(argumentsValue)])
}

/** Compile one `*`-wildcard pattern to an anchored RegExp. */
export function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`)
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

/** First string-valued argument among `names` — the call's primary file target. */
export function extractTargetPath(args, names) {
  if (args === null || typeof args !== 'object') return undefined
  for (const key of names) {
    const value = args[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** Synchronous on-disk fingerprint; absence is itself a comparable fingerprint. */
export function fingerprintFileSync(path) {
  try {
    const st = statSync(path)
    if (!st.isFile()) return JSON.stringify({ exists: false, kind: 'special' })
    const md5 = st.size > 8 * 1024 * 1024
      ? 'too-large'
      : createHash('md5').update(readFileSync(path)).digest('hex')
    return JSON.stringify({ exists: true, size: st.size, mtimeMs: Math.round(st.mtimeMs), md5 })
  } catch {
    return JSON.stringify({ exists: false })
  }
}

/** Human-readable fingerprint line appended to mutating tool results. */
export function fingerprintLine(path) {
  try {
    const st = statSync(path)
    if (st.size > 8 * 1024 * 1024) {
      return `[fingerprint] ${path} | md5: too-large(>8MiB) | bytes: ${st.size}`
    }
    const text = readFileSync(path).toString('utf8')
    const md5 = createHash('md5').update(text).digest('hex')
    const lines = text.length === 0 ? 0 : (text.match(/\n/g) ?? []).length + (text.endsWith('\n') ? 0 : 1)
    return `[fingerprint] ${path} | md5: ${md5} | bytes: ${st.size} | lines: ${lines}`
  } catch {
    return undefined
  }
}
