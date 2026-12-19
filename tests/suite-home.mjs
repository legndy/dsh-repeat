// Suite-level home isolation (review-1 m1): every regular suite drives
// guard.apply(), and since v3.3.0 the plugin's operator audit is an ALWAYS-ON
// JSONL file under ~/.dsh/logs/ — without isolation every `node tests/*.mjs`
// run appends to the REAL user home's tool-ledger-guard.log (the F10 section
// pins the sink behavior but only isolates itself). Importing this module
// redirects USERPROFILE/HOME to a fresh throwaway home for the whole suite
// process, so every apply() in every section writes only that temp home and
// the real home stays byte-identical. Section-level redirects (F10) keep
// working: they save/restore on top of this one. The temp home is removed on
// process exit.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const suiteHome = mkdtempSync(join(tmpdir(), 'tlg-suite-home-'))
process.env.USERPROFILE = suiteHome
process.env.HOME = suiteHome
process.on('exit', () => {
  try { rmSync(suiteHome, { recursive: true, force: true }) } catch { /* best effort */ }
})
