import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Resolve repo paths from THIS file's location, never the caller's cwd.
// new URL('.', import.meta.url) yields the tests/ DIRECTORY url (trailing
// slash); path.join treats that directory name as a segment, so exactly ONE
// '..' pop takes us from tests/ to the repo root.
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const scriptPath = join(repoRoot, 'scripts', 'check-integration-guide-exports.mjs')
const guidePath = join(repoRoot, 'docs', 'integration-guide.md')
const readmePath = join(repoRoot, 'README.md')

test('integration guide export check passes', () => {
  const result = spawnSync(process.execPath, ['scripts/check-integration-guide-exports.mjs'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}\nstderr: ${result.stderr}`)
  assert.ok(result.stdout.includes('All documented exports verified'),
    `expected success message in stdout, got: ${result.stdout}`)
})

test('export check fails on a bogus export name (negative control)', () => {
  // Run the tampered source directly via `node --input-type=module -e` with
  // cwd=scripts/ instead of writing a temp file, so the test never writes into
  // the repo (read-only checkouts work). Resolution is identical: for eval'd
  // modules Node sets import.meta.url to <cwd>/[eval1], so the script's
  // '../backend-selector.js' resolves to the same repo-root file it would for
  // a real file living in scripts/.
  const source = readFileSync(scriptPath, 'utf8')
  const marker = "  'clearModelCache',"
  assert.ok(source.includes(marker), 'expected clearModelCache entry in backend-selector exports array')
  const tampered = source.replace(marker, "  'clearModelCache',\n  'isLocalhost',")
  assert.notEqual(tampered, source, 'injection of bogus name did not change the script')

  const result = spawnSync(process.execPath, ['--input-type=module', '-e', tampered], {
    cwd: join(repoRoot, 'scripts'),
    encoding: 'utf8',
  })
  assert.equal(result.status, 1, `expected exit 1, got ${result.status}\nstdout: ${result.stdout}`)
  assert.ok(result.stderr.includes('isLocalhost'),
    `expected stderr to mention isLocalhost, got: ${result.stderr}`)
  assert.ok(result.stderr.includes('backend-selector.js'),
    `expected stderr to mention backend-selector.js, got: ${result.stderr}`)
})

test('integration guide structure', () => {
  assert.ok(existsSync(guidePath), 'docs/integration-guide.md must exist')
  const guide = readFileSync(guidePath, 'utf8')
  const headings = guide.split('\n').filter((line) => line.startsWith('## '))
  assert.ok(headings.length >= 6, `expected >= 6 '## ' headings, found ${headings.length}`)
  const readme = readFileSync(readmePath, 'utf8')
  assert.ok(readme.includes('docs/integration-guide.md'),
    'README.md must reference docs/integration-guide.md')
})