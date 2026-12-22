# SnapLens

Client-side Marvel Snap deck screenshot scanner that converts deck screenshots into official in-game export codes. Runs entirely in the browser using WebGPU compute shaders with a WebAssembly SIMD128 fallback.

Live demo: [floatypotato123.github.io/snaplens](https://floatypotato123.github.io/snaplens/)

## How It Works

1. **Grid & Lattice Slicing (`src/layout_detector.js`)**
   Detects 6x2, 4x3, and 3x4 deck grids across PC, mobile, and tracker screenshots using Cost/Power badge geometry, producing 12 normalized `240x336` card crops.
2. **Coarse-to-Fine Dual-Channel ZNCC (`src/webgpu_matcher.js`, `src/logo_matcher.js`, `src/wasm/matcher.ts`)**
   Card artwork changes across variants and foil finishes, so matching runs strictly on the card title logo region using masked Zero-mean Normalized Cross-Correlation across both raw luminance and row-detrended channels:
   - **Stage 1 (Coarse):** 2x downscaled stride-5 templates across `1.0x`, `0.95x`, and `1.05x` scales.
   - **Stage 2 (Fine):** Full-resolution refinement across `1.0x` and aspect-tolerance scales (`0.90x`, `0.95x`, `1.03x`, `1.06x`), scored by the geometric mean of raw and detrended ZNCC.
   - **Stage 3 (Rescue):** On rare low-confidence slots (`< 40%`), falls back to a WASM worker for deeper detrended candidate and extended-scale matching.
   - Runs on WebGPU compute shaders when available (~0.5s desktop, ~1-2s mobile) and falls back automatically to parallel WebAssembly SIMD128 Web Workers.
3. **Global Assignment & Export (`src/deck_scanner.js`, `src/deck_encoder.js`)**
   Resolves the 12 slots via 1-to-1 maximum-weight assignment with monotonic Cost anchors (LNDS) and encodes the result into an official Base64 Marvel Snap deck code.

## Project Structure

```text
index.html                  App shell and layout
src/
  app.js                    UI state, clipboard/file input, card picker modal, recent scans
  deck_scanner.js           End-to-end scan pipeline, WebGPU/WASM worker orchestration, solver
  layout_detector.js        Badge-span grid detection and card slicing
  webgpu_matcher.js         WebGPU Stage 1 + Stage 2 compute shaders (WGSL)
  logo_matcher.js           WASM SIMD ZNCC matcher (fallback + Stage 3 rescue)
  template_utils.js         Shared template decoding, coarse/fine builders, token filters
  scanner_worker.js         Web Worker wrapper for LogoMatcher
  deck_encoder.js           Base64 Marvel Snap deck code encoder
  wasm/matcher.ts           AssemblyScript SIMD128 matching kernels
scripts/
  ingest_cards.py           Daily card metadata (Untapped) + native logo (SnapComplete) ingestion
data/
  cards_database.json       Card metadata catalog
  cards_templates.json      Compressed 1-bit logo masks + Int8 grayscale templates
test/
  benchmark_parallel.js     14-deck (168-card) parallel accuracy benchmark
```

## Local Development

```bash
node serve.js
```

Open `http://localhost:8080`.

## Building WebAssembly

```bash
npm install
npm run build:wasm
```

## Running Benchmarks

```bash
npm test
```

Runs the 14-suite (168-card) parallel benchmark against the WASM SIMD engine. (Note: `test/benchmark_worker.js` currently uses macOS `sips` for image decoding.)

## Card Database Updates

[`.github/workflows/daily_card_ingest.yml`](.github/workflows/daily_card_ingest.yml) runs `scripts/ingest_cards.py` daily to pull new card definitions from Untapped and standalone transparent `logo.webp` assets from SnapComplete, then commits any updates to `data/`.
