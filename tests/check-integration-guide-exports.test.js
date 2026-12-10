import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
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
  // The script resolves '../backend-selector.js' via import.meta.url, so the
  // temp copy must live in scripts/ itself for that relative resolution to work.
  const tmpScriptPath = join(repoRoot, 'scripts', `.check-integration-guide-exports.tmp-${process.pid}.mjs`)
  try {
    const source = readFileSync(scriptPath, 'utf8')
    const marker = "  'clearModelCache',"
    assert.ok(source.includes(marker), 'expected clearModelCache entry in backend-selector exports array')
    const tampered = source.replace(marker, "  'clearModelCache',\n  'isLocalhost',")
    assert.notEqual(tampered, source, 'injection of bogus name did not change the script')
    writeFileSync(tmpScriptPath, tampered)

    const tmpScriptName = `.check-integration-guide-exports.tmp-${process.pid}.mjs`
    const result = spawnSync(process.execPath, [`scripts/${tmpScriptName}`], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
    assert.equal(result.status, 1, `expected exit 1, got ${result.status}\nstdout: ${result.stdout}`)
    assert.ok(result.stderr.includes('isLocalhost'),
      `expected stderr to mention isLocalhost, got: ${result.stderr}`)
    assert.ok(result.stderr.includes('backend-selector.js'),
      `expected stderr to mention backend-selector.js, got: ${result.stderr}`)
  } finally {
    if (existsSync(tmpScriptPath)) rmSync(tmpScriptPath)
  }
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