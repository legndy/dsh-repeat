// Tier A — pure helper units, no harness.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, check, section } from './harness.mjs'
// ---------------------------------------------------------------------------
// Tier A — pure helpers
// ---------------------------------------------------------------------------

section('Tier A: pure helpers')

check('signatureKey is order-insensitive',
  guard.signatureKey('read', { file_path: '/a', offset: 1 })
    === guard.signatureKey('read', { offset: 1, file_path: '/a' }))

check('signatureKey separates tools and values',
  guard.signatureKey('read', { file_path: '/a' }) !== guard.signatureKey('write', { file_path: '/a' }))

check('wildcardToRegExp anchors and matches',
  guard.wildcardToRegExp('str_replace*').test('str_replace_editor')
    && !guard.wildcardToRegExp('str_replace*').test('xstr_replace_editor')
    && guard.wildcardToRegExp('*_agent').test('wait_agent'))

check('commandSimilarity identical-normalized = 1',
  guard.commandSimilarity(guard.normalizeCommand('rm  -rf  "/tmp/a b"'), guard.normalizeCommand('rm -rf /tmp/a-b'.replace('/tmp/a-b', '/tmp/a b'))) === 1)

check('commandSimilarity unrelated ≈ 0',
  guard.commandSimilarity('rm -rf /tmp/a', 'grep -n foo bar.txt') < 0.2)

check('extractTargetPath prefers file_path then path',
  guard.extractTargetPath({ path: '/p', file_path: '/f' }, ['file_path', 'path']) === '/f'
    && guard.extractTargetPath({ path: '/p' }, ['file_path', 'path']) === '/p')

check('previewArguments caps and annotates',
  guard.previewArguments('x'.repeat(50), 10) === `${'x'.repeat(10)}… (+40 more chars)`)

// --- P2-A pure helpers ---
check('cardIntentText is order-insensitive over questions',
  guard.cardIntentText({ questions: [
    { id: 'b', header: 'HB', question: 'QB', options: [{ label: 'OB2' }, { label: 'OB1' }] },
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'OA' }] },
  ] }) === guard.cardIntentText({ questions: [
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'OA' }] },
    { id: 'b', header: 'HB', question: 'QB', options: [{ label: 'OB2' }, { label: 'OB1' }] },
  ] }))

check('cardIntentText carries headers, text and sorted labels',
  guard.cardIntentText({ questions: [
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'O2' }, { label: 'O1' }] },
  ] }).includes('HA') && guard.cardIntentText({ questions: [
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'O2' }, { label: 'O1' }] },
  ] }).includes('O1,O2') && guard.cardIntentText({ questions: [
    { id: 'a', header: 'HA', question: 'QA', options: [{ label: 'O2' }, { label: 'O1' }] },
  ] }).includes('QA'))

check('textSimilarity identical = 1 and CJK variant pairs stay high',
  guard.textSimilarity('「继续回归」本轮先跑哪条线？', '「继续回归」这一轮先跑哪条线？') > 0.6)

check('textSimilarity unrelated texts ≈ 0',
  guard.textSimilarity('先跑哪条线？两线并行', '方案是否照此落图？确认落图并起跑') < 0.3)

check('optionLabelsOf extracts labels only',
  JSON.stringify(guard.optionLabelsOf({ questions: [
    { id: 'a', options: [{ label: 'L1' }, { description: 'no label' }, { label: 'L2' }] },
    { id: 'b' },
  ] })) === JSON.stringify(['L1', 'L2']))

check('parseAnsweredCard prefers canonical value',
  (() => {
    const parsed = guard.parseAnsweredCard({ value: { answers: [{ id: 'q', selected: ['A'] }] }, content: [] })
    return parsed !== undefined && JSON.stringify(parsed.labels) === JSON.stringify(['A'])
      && JSON.stringify(parsed.value) === JSON.stringify({ answers: [{ id: 'q', selected: ['A'] }] })
  })())

check('parseAnsweredCard falls back to rendered content',
  (() => {
    const parsed = guard.parseAnsweredCard({ value: undefined,
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q', selected: ['B'] }] }) }] })
    return parsed !== undefined && JSON.stringify(parsed.labels) === JSON.stringify(['B'])
  })())

check('parseAnsweredCard returns undefined for unreadable answers',
  guard.parseAnsweredCard({ value: { choice: 'blue' }, content: [{ type: 'text', text: 'answer: not-json' }] }) === undefined)

{
  const dir = mkdtempSync(join(tmpdir(), 'tlg-'))
  const file = join(dir, 'f.txt')
  writeFileSync(file, 'alpha\nbeta\n')
  const fp = JSON.parse(guard.fingerprintFileSync(file))
  const line = guard.fingerprintLine(file)
  rmSync(dir, { recursive: true, force: true })
  const expectedMd5 = createHash('md5').update('alpha\nbeta\n').digest('hex')
  check('fingerprintFileSync hashes content', fp.md5 === expectedMd5 && fp.size === 11)
  check('fingerprintLine reports md5/bytes/lines',
    typeof line === 'string' && line.includes(`md5: ${expectedMd5}`) && line.includes('lines: 2'))
  check('fingerprintFileSync of missing file is stable',
    guard.fingerprintFileSync(join(dir, 'gone')) === JSON.stringify({ exists: false }))
}
