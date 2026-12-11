# Model Catalog

## Overview

The model catalog (`KNOWN_MODELS` in `backend-selector.js`) is the single source of truth for models this library can load and run. It serves three purposes:

1. **Validation** — `validateModel()` fails fast on typos or unsupported dtypes before any pipeline call
2. **dtype metadata** — `loadWebgpuGenerator()` reads each model's registry entry to choose its dtype (first listed) and to validate it. The registry does NOT set fallback order.
3. **UI integration** — host apps can call `getModelCatalog()` and `compareModels()` to display model metadata (size, speed, quality) in picker UIs

## Fallback Ordering

The fallback chain is built by `loadWebgpuGenerator()` from the `configure()` settings (`webgpuModel`, `modelFallbacks`, `maxFallbackAttempts`), not by the registry. The ordering is:

```
[webgpuModel, ...modelFallbacks].slice(0, maxFallbackAttempts)
```

All three values (`webgpuModel`, `modelFallbacks`, `maxFallbackAttempts`) are set via `configure()`. Adding a new entry to `KNOWN_MODELS` does NOT add it to the fallback attempts — callers must explicitly list it in `modelFallbacks`. `KNOWN_MODELS` is a plain mutable object (it is not frozen): copying each catalog entry's `dtype` array only isolates those returned arrays, it does not make the registry itself immutable.

Example — a two-model fallback chain:

```javascript
backend.configure({
  webgpuModel: 'onnx-community/SmolLM2-135M-Instruct-ONNX',
  modelFallbacks: ['Xenova/distilgpt2'],
  maxFallbackAttempts: 2,
})
```

If the primary model fails (validation error or pipeline-creation error), the chain advances to each entry in `modelFallbacks`, bounded by `maxFallbackAttempts`. If all attempts fail, the last error is thrown with a message listing all tried models.

## Adding a Model

To add a new model to the catalog, edit the `KNOWN_MODELS` object in `backend-selector.js` and add an entry with these required fields:

```javascript
'model-id': {
  size: '135M',                    // human-readable size string (for display)
  sizeBytes: 135_000_000,          // rough byte estimate (for catalog & comparisons)
  dtype: ['q4', 'q8'],             // array of supported dtypes, q4 first if available
  task: 'text-generation',         // ONNX task type
  requiresChatTemplate: true,      // does this model need a chat template?
  speed: 'fast',                   // categorical speed estimate: 'fast'|'medium'|'slow'
  quality: 'medium',               // categorical quality estimate: 'low'|'medium'|'high'
  recommended: true,               // exactly ONE model must have recommended: true
}
```

### Field Semantics

- **sizeBytes**: Rough estimate for catalog display and download-time calculations. Not a benchmark — actual download time depends on network conditions and server load.
- **speed/quality**: Categorical estimates for UI display, not measured performance. Use conservatively; a 'fast' model might still be too slow for the host's use case.
- **recommended**: Exactly one model in the catalog must have `recommended: true`. This is the model returned by `detectRecommendedModel()` regardless of WebGPU availability (SmolLM2 q4 fits WASM heap fine).

### ValidateModel Consistency

After adding a model, verify that `validateModel()` accepts it:

```bash
node -e "import('./backend-selector.js').then(b => { console.log(b.validateModel('model-id', 'q4', 'text-generation')) })"
```

The signature is `validateModel(modelId, dtype = 'q4', task = 'text-generation')`. It throws if the model is unknown, the dtype is unsupported, or the task doesn't match.

### dtype Semantics

- **q4**: Smallest quantization, best for memory-constrained environments (WASM heap ~512MB)
- **q8**: Balanced quantization, better quality than q4 but ~2x larger

The first dtype in the array is used as the default when `loadWebgpuGenerator()` builds the pipeline.

## Recommendation Logic

`detectRecommendedModel()` returns the model with `recommended: true` in the registry. Currently both device states (WebGPU available/unavailable) recommend the same model: **SmolLM2-135M-Instruct-ONNX**.

**Why convergence?** SmolLM2 q4 at ~135MB fits comfortably in WASM heap. The ONNX error code 337749000 ("Model too large for WASM heap") suggests q4 quantization, which SmolLM2 already provides. The recommendation is state-independent because:

- WebGPU: q4 or q8 both work; q4 is smaller and faster to load
- WASM-only: q4 at 135MB fits the typical ~512MB heap budget

The detection result affects **dtype choice** by the host, not the model id. A host app might choose q8 on WebGPU (better quality) and q4 on WASM (smaller), but the model recommendation itself doesn't change.

**How to change it**: Edit the `recommended` field in `KNOWN_MODELS` to mark a different model as true (and unset the current one).

## compareModels Usage

`compareModels(modelIds)` returns an array of comparison objects for host-app model picker UIs:

```javascript
import { compareModels } from './backend-selector.js'

const comparison = compareModels([
  'onnx-community/SmolLM2-135M-Instruct-ONNX',
  'Xenova/distilgpt2'
])

// Returns:
// [
//   {
//     id: 'onnx-community/SmolLM2-135M-Instruct-ONNX',
//     sizeMB: 135,
//     downloadTimeEstimateSec: 27.0,
//     inferenceSpeed: 'fast',
//     quality: 'medium'
//   },
//   {
//     id: 'Xenova/distilgpt2',
//     sizeMB: 164,
//     downloadTimeEstimateSec: 32.8,
//     inferenceSpeed: 'medium',
//     quality: 'low'
//   }
// ]
```

**Download time estimate**: Assumes ~5MB/s network throughput. This is a rough estimate, not a guarantee. Actual download time varies with server load, CDN routing, and user's connection.

**Unknown model**: Throws `Error('Unknown model in catalog: ' + id)` if any modelId is not in `KNOWN_MODELS`.

## SizeBytes / Speed / Quality Are Estimates

All three fields (`sizeBytes`, `speed`, `quality`) are **rough estimates**, not benchmarks:

- **sizeBytes**: Based on typical model file sizes from HuggingFace, rounded to millions of bytes. Actual size may vary by ±20% depending on quantization and metadata.
- **speed**: Categorical ('fast'|'medium'|'slow') based on model architecture and parameter count, not measured inference latency on specific hardware.
- **quality**: Categorical ('low'|'medium'|'high') based on model size and training data quality, not benchmark scores.

Use these fields for display and rough comparisons, not for performance guarantees or SLA decisions.
