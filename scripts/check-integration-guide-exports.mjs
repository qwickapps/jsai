// scripts/check-integration-guide-exports.mjs
// Verifies that every export name documented in docs/integration-guide.md
// actually exists (and is defined) in the corresponding source module.
// Plain Node ESM, no dependencies, no test framework.
// Usage: node scripts/check-integration-guide-exports.mjs
// Exits 0 with 'All documented exports verified' on success; collects all
// failures, prints them, and exits 1 on failure.

const bsPath = new URL('../backend-selector.js', import.meta.url)
const ocPath = new URL('../ollama-client.js', import.meta.url)
const evPath = new URL('../events.js', import.meta.url)

const bs = await import(bsPath.href)
const oc = await import(ocPath.href)
const ev = await import(evPath.href)

// Exactly the three confirmed export lists from the integration guide plan —
// do NOT add names that are not really exported (e.g. isLocalhost is a
// private function in backend-selector.js, NOT an export).
const backendSelectorExports = [
  'configure',
  'loadSettings',
  'saveSettings',
  'detectWebgpu',
  'detectOllama',
  'detectBackends',
  'pickTier',
  'chat',
  'chatWithFallback',
  'chatByokStream',
  'getModelCatalog',
  'detectRecommendedModel',
  'validateModel',
  'KNOWN_MODELS',
  'ONNX_ERROR_CODES',
  'formatOnnxError',
  'BYOK_PROVIDERS',
  'preloadModel',
  'isModelCached',
  'clearModelCache',
]

const ollamaClientExports = [
  'chatOllamaStream',
  'listOllamaModels',
  'preloadOllamaModel',
  'ollamaModelLabel',
  'DEFAULT_OLLAMA_URL',
  'OllamaClientError',
]

const eventsExports = ['events', 'setDebugMode', 'getDebugMode']

const failures = []

for (const [moduleName, moduleObj, expectedNames] of [
  ['backend-selector.js', bs, backendSelectorExports],
  ['ollama-client.js', oc, ollamaClientExports],
  ['events.js', ev, eventsExports],
]) {
  for (const name of expectedNames) {
    if (!(name in moduleObj) || moduleObj[name] === undefined) {
      failures.push(`${moduleName} does not export '${name}'`)
    }
  }
}

if (failures.length > 0) {
  console.error('Integration guide documents exports that are missing:')
  for (const failure of failures) {
    console.error(`  - ${failure}`)
  }
  process.exit(1)
}

console.log('All documented exports verified')
process.exit(0)