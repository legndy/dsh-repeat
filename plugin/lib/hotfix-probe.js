import { statSync, readFileSync, readdirSync } from 'node:fs'
import { join as pathJoin } from 'node:path'
import { createRequire } from 'node:module'
import { homedir as osHomedir } from 'node:os'

// v2.1.6 — hotfix field detection (12-08 review Finding 1: the config flag
// drifts from reality when an npx refresh repaints the lib). Probe the real
// dsh-llm-deepseek bytes for the pairing-hotfix marker on first use, cache
// for the session; the config flag is only the fallback for unresolvable libs.
let hotfixProbeState
export function __setHotfixProbe(value) {
  hotfixProbeState = value
}
export function probeHotfixPresence() {
  if (hotfixProbeState !== undefined) return hotfixProbeState
  try {
    hotfixProbeState = probeHotfixPresenceUncached()
  } catch (error) {
    hotfixProbeState = { present: false, resolved: false, error: String(error) }
  }
  return hotfixProbeState
}
function probeHotfixPresenceUncached() {
  const marker = 'dsh-pairing-hotfix'
  const candidates = []
  try {
    candidates.push(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-llm-deepseek'))
  } catch {}
  const roots = [
    pathJoin(osHomedir(), 'AppData', 'Local', 'npm-cache', '_npx'),
    pathJoin(osHomedir(), '.npm', '_npx'),
  ]
  const fallback = []
  for (const rootDir of roots) {
    let names = []
    try { names = readdirSync(rootDir) } catch { continue }
    for (const dirName of names) {
      fallback.push(pathJoin(rootDir, dirName, 'node_modules', '@deepseek-ai', 'dsh-llm-deepseek', 'lib', 'index.js'))
    }
  }
  fallback.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs } catch { return 0 }
  })
  candidates.push(...fallback)
  for (const candidate of candidates) {
    let text
    try { text = readFileSync(candidate, 'utf8') } catch { continue }
    return { present: text.includes(marker), resolved: true, source: candidate }
  }
  return { present: false, resolved: false, source: '' }
}
export function resolveHotfixPresent(probe, cfg) {
  if (probe && probe.resolved) return probe.present === true
  return cfg ? cfg.hotfixPresent !== false : true
}
