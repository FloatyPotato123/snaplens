/**
 * Marvel Snap Fast Native Logo Matcher (ZNCC Engine)
 * 
 * Matches sliced card canvases against native reference logo templates
 * using Masked Zero-mean Normalized Cross-Correlation (ZNCC).
 * 
 * Invariance Properties:
 * - Linear brightness and contrast invariant: (I - I_mean) / sigma_I
 * - Invariant to card variants: Inked (B&W), Gold monochrome, Rainbow Foil, and 3D glares
 * - Robust to stylized comic typography that defeats traditional OCR
 * 
 * Architecture:
 * - Centered Horizontal Prior: anchors search around card center (+-12px), cutting permutations by 20x
 * - Coarse-to-Fine Search: 2x downscaled screen across 700+ candidates followed by sub-pixel fine refinement
/**
 * Marvel Snap Card Visual Specifications & Template Matcher Constants
 * 
 * Physical Layout of a standard 240x336 Marvel Snap card:
 * - y: 0 to 60 (top 18%): Card top frame, Cost (left) and Power (right) badges
 * - y: 60 to 220 (middle 48%): Character artwork, 3D breaks, framebreak effects
 * - y: 200 to 318 (lower 30%): Card Logo / Name banner
 * - y: 318 to 336 (bottom 5%): Ability text description panel / rarity trim
 * 
 * In Marvel Snap client renders:
 * 1. The bottom of the title logo NEVER crosses into the ability description panel
 *    (yBottom <= 318 on 336h canvas).
 * 2. Multi-scale search is anchored at 1.00x because all cards are rendered at identical
 *    mesh scale in the deck view. Any deviations (e.g. 0.96x or 1.04x) must prove a statistically
 *    significant correlation gain (minDelta) over the natural 1.00x baseline to prevent
 *    overfitting to high-frequency image noise.
 */
const MARVEL_SNAP_LOGO_SPEC = {
    CANVAS_WIDTH: 240,
    CANVAS_HEIGHT: 336,
    LOGO_BASELINE_MAX_Y: 350,
    WIDE_LOGO_MIN_WIDTH: 150,
    ASPECT_TOLERANCE_SCALES: [0.90, 0.95, 1.03, 1.06]
};

class LogoMatcher {
    constructor(templatesData = null, wasmBinary = null, collectibleSet = null) {
        this.isReady = false;
        this.templates = [];
        this.wasm = null;

        if (templatesData) {
            this.initDatabase(templatesData, wasmBinary, collectibleSet);
        }
    }

    /**
     * Initializes templates database from JSON data (cards_templates.json)
     * @param {Object} templatesData - Dictionary of cardDefId -> template object
     * @param {ArrayBuffer|Buffer|null} wasmBinary - Optional compiled WASM binary
     * @param {Set<string>|null} collectibleSet - Optional set of obtainable collectible cardDefIds
     */
    initDatabase(templatesData, wasmBinary = null, collectibleSet = null) {
        const t0 = (typeof performance !== 'undefined') ? performance.now() : Date.now();
        this.templates = [];

        for (const [defId, entry] of Object.entries(templatesData)) {
            const cardId = entry.cardDefId || entry.defId || defId;
            if (collectibleSet && !collectibleSet.has(cardId)) continue;

            const sw = entry.sw;
            const sh = entry.sh;
            if (!sw || !sh || !entry.mask || !entry.gray) continue;

            // Decode base64 mask and gray arrays
            let maskBuf, grayBuf;
            if (typeof Buffer !== 'undefined') {
                maskBuf = Buffer.from(entry.mask, 'base64');
                grayBuf = Buffer.from(entry.gray, 'base64');
            } else if (typeof atob === 'function') {
                const binMask = atob(entry.mask);
                maskBuf = new Uint8Array(binMask.length);
                for (let i = 0; i < binMask.length; i++) maskBuf[i] = binMask.charCodeAt(i);

                const binGray = atob(entry.gray);
                grayBuf = new Uint8Array(binGray.length);
                for (let i = 0; i < binGray.length; i++) grayBuf[i] = binGray.charCodeAt(i);
            }

            const sGray = new Int8Array(grayBuf.buffer, grayBuf.byteOffset, grayBuf.length);

            // Precompute 2x downscaled coarse template using 2x2 box filter (preserves thin strokes)
            const cw = Math.round(sw / 2);
            const ch = Math.round(sh / 2);
            const cMask = new Uint8Array(cw * ch);
            const cGray = new Float32Array(cw * ch);
            let cCount = 0;
            let cSum = 0;

            for (let cy = 0; cy < ch; cy++) {
                const sy0 = cy * 2;
                const sy1 = Math.min(sh - 1, sy0 + 1);
                const cRow = cy * cw;
                for (let cx = 0; cx < cw; cx++) {
                    const sx0 = cx * 2;
                    const sx1 = Math.min(sw - 1, sx0 + 1);

                    let boxSum = 0;
                    let boxCount = 0;

                    for (let sy = sy0; sy <= sy1; sy++) {
                        const sRow = sy * sw;
                        for (let sx = sx0; sx <= sx1; sx++) {
                            const pIdx = sRow + sx;
                            if ((maskBuf[pIdx >> 3] >> (pIdx & 7)) & 1) {
                                if (sy >= sh - 8 && sGray[pIdx] <= -115) continue;
                                boxSum += sGray[pIdx];
                                boxCount++;
                            }
                        }
                    }

                    if (boxCount > 0) {
                        const val = boxSum / boxCount;
                        cGray[cRow + cx] = val;
                        cMask[cRow + cx] = 1;
                        cSum += val;
                        cCount++;
                    }
                }
            }

            if (cCount < 10) continue;

            const cMean = cSum / cCount;
            const cPointsX = new Int16Array(cCount);
            const cPointsY = new Int16Array(cCount);
            const cPointsVal = new Float32Array(cCount);
            let ptIdx = 0;

            for (let cy = 0; cy < ch; cy++) {
                const cRow = cy * cw;
                for (let cx = 0; cx < cw; cx++) {
                    const idx = cRow + cx;
                    if (cMask[idx]) {
                        cPointsX[ptIdx] = cx;
                        cPointsY[ptIdx] = cy;
                        cPointsVal[ptIdx] = cGray[idx] - cMean;
                        ptIdx++;
                    }
                }
            }

            // Stride 5 subsampling for coarse search with exact zero-mean centering (~600 pts/logo: fast & low WASM RAM)
            const stride = 5;
            const subCount = Math.floor(ptIdx / stride);
            if (subCount < 10) continue;
            const subPointsX = new Int16Array(subCount);
            const subPointsY = new Int16Array(subCount);
            const subPointsVal = new Float32Array(subCount);
            let subSum = 0;
            for (let i = 0; i < subCount; i++) {
                const src = i * stride;
                subPointsX[i] = cPointsX[src];
                subPointsY[i] = cPointsY[src];
                subPointsVal[i] = cPointsVal[src];
                subSum += subPointsVal[i];
            }
            const subMean = subSum / subCount;
            let subStd = 0;
            for (let i = 0; i < subCount; i++) {
                subPointsVal[i] -= subMean;
                subStd += subPointsVal[i] * subPointsVal[i];
            }

            const cOffsets = new Uint16Array(subCount);
            for (let i = 0; i < subCount; i++) {
                cOffsets[i] = subPointsY[i] * 120 + subPointsX[i];
            }

            // Precompute row-detrended coarse values for dual-channel screening
            const cRowSum = new Float32Array(ch);
            const cRowCnt = new Int32Array(ch);
            for (let i = 0; i < subCount; i++) {
                const y = subPointsY[i];
                cRowSum[y] += subPointsVal[i];
                cRowCnt[y]++;
            }
            const cDetPointsVal = new Float32Array(subCount);
            let cDetSum = 0;
            for (let i = 0; i < subCount; i++) {
                const y = subPointsY[i];
                const rm = cRowCnt[y] > 2 ? (cRowSum[y] / cRowCnt[y]) : 0;
                cDetPointsVal[i] = subPointsVal[i] - rm;
                cDetSum += cDetPointsVal[i];
            }
            const cDetMean = cDetSum / subCount;
            let cDetStd = 0;
            for (let i = 0; i < subCount; i++) {
                cDetPointsVal[i] -= cDetMean;
                cDetStd += cDetPointsVal[i] * cDetPointsVal[i];
            }
            cDetStd = Math.sqrt(cDetStd);

            // Store compact compressed mask + int8 gray (~18 KB/card) and unpack fine points lazily in Stage 2
            this.templates.push({
                defId: cardId,
                name: entry.name || cardId,
                cost: entry.cost !== undefined ? entry.cost : 0,
                power: entry.power !== undefined ? entry.power : 0,
                sw, sh,
                maskBuf,
                sGray,
                cw, ch,
                cCount: subCount,
                cStd: Math.sqrt(subStd),
                cPointsX: subPointsX,
                cPointsY: subPointsY,
                cPointsVal: subPointsVal,
                cDetPointsVal,
                cDetStd,
                cOffsets
            });
        }

        this.isReady = true;
        this.templateByDefId = new Map();
        for (const tpl of this.templates) {
            this.templateByDefId.set(tpl.defId, tpl);
        }
        const elapsed = (typeof performance !== 'undefined') ? (performance.now() - t0).toFixed(1) : (Date.now() - t0);
        console.log(`[LogoMatcher] Initialized ${this.templates.length} card logo templates in ${elapsed}ms`);

        if (wasmBinary || (typeof process !== 'undefined' && process.versions && process.versions.node)) {
            this.initWasm(wasmBinary);
        }
    }

    /**
     * Initializes the AssemblyScript WebAssembly + SIMD matching engine
     * @param {ArrayBuffer|Buffer|null} wasmBinary - WASM binary buffer
     * @returns {boolean} Whether WASM initialization succeeded
     */
    initWasm(wasmBinary = null) {
        if (!wasmBinary) {
            if (typeof require !== 'undefined' && typeof process !== 'undefined' && process.versions && process.versions.node) {
                try {
                    const fs = require('fs');
                    const path = require('path');
                    const p = path.join(__dirname, 'wasm/matcher.wasm');
                    if (fs.existsSync(p)) wasmBinary = fs.readFileSync(p);
                } catch (_) {}
            }
        }
        if (!wasmBinary) return false;

        try {
            const module = new WebAssembly.Module(wasmBinary);
            const instance = new WebAssembly.Instance(module, { env: { abort: () => {} } });
            this.wasm = instance.exports;

            // Dynamically size WASM linear memory so growing card databases never overflow the heap
            let requiredBytes = this.wasm.getDynamicHeapPtr() + 32768 * 24 + 1024 * 1024;
            for (const tpl of this.templates) {
                requiredBytes += tpl.cCount * 22 + 128;
                if (tpl.sw >= MARVEL_SNAP_LOGO_SPEC.WIDE_LOGO_MIN_WIDTH) {
                    requiredBytes += tpl.cCount * 12 + 128;
                }
            }
            const currentBytes = this.wasm.memory.buffer.byteLength;
            if (requiredBytes > currentBytes) {
                const extraPages = Math.ceil((requiredBytes - currentBytes) / 65536);
                this.wasm.memory.grow(extraPages);
            }

            let ptr = this.wasm.getDynamicHeapPtr();
            for (const tpl of this.templates) {
                ptr = (ptr + 15) & ~15;
                tpl.cOffsetsPtr = ptr;
                new Uint16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(tpl.cOffsets);
                ptr += tpl.cCount * 2;

                ptr = (ptr + 3) & ~3;
                tpl.cPointsXPtr = ptr;
                new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(tpl.cPointsX);
                ptr += tpl.cCount * 2;

                ptr = (ptr + 3) & ~3;
                tpl.cPointsYPtr = ptr;
                new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(tpl.cPointsY);
                ptr += tpl.cCount * 2;

                ptr = (ptr + 15) & ~15;
                tpl.cPointsValPtr = ptr;
                new Float32Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(tpl.cPointsVal);
                ptr += tpl.cCount * 4;

                ptr = (ptr + 15) & ~15;
                tpl.cDetPointsValPtr = ptr;
                new Float32Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(tpl.cDetPointsVal);
                ptr += tpl.cCount * 4;

                ptr = (ptr + 15) & ~15;
                tpl.cDualPointsValPtr = ptr;
                const dualView = new Float32Array(this.wasm.memory.buffer, ptr, tpl.cCount * 2);
                for (let p = 0; p < tpl.cCount; p++) {
                    dualView[p << 1] = tpl.cPointsVal[p];
                    dualView[(p << 1) + 1] = tpl.cDetPointsVal[p];
                }
                ptr += tpl.cCount * 8;

                // Precompute 0.95x and 1.05x aspect-tolerance coarse coordinates for wide templates
                if (tpl.sw >= MARVEL_SNAP_LOGO_SPEC.WIDE_LOGO_MIN_WIDTH) {
                    const scale095 = 0.95;
                    tpl.cw095 = Math.round(tpl.cw * scale095);
                    tpl.ch095 = Math.round(tpl.ch * scale095);

                    const c095PointsX = new Int16Array(tpl.cCount);
                    const c095PointsY = new Int16Array(tpl.cCount);
                    const c095Offsets = new Uint16Array(tpl.cCount);
                    for (let p = 0; p < tpl.cCount; p++) {
                        const sx = Math.round(tpl.cPointsX[p] * scale095);
                        const sy = Math.round(tpl.cPointsY[p] * scale095);
                        c095PointsX[p] = sx;
                        c095PointsY[p] = sy;
                        c095Offsets[p] = sy * 120 + sx;
                    }

                    ptr = (ptr + 15) & ~15;
                    tpl.cOffsets095Ptr = ptr;
                    new Uint16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c095Offsets);
                    ptr += tpl.cCount * 2;

                    ptr = (ptr + 3) & ~3;
                    tpl.cPoints095XPtr = ptr;
                    new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c095PointsX);
                    ptr += tpl.cCount * 2;

                    ptr = (ptr + 3) & ~3;
                    tpl.cPoints095YPtr = ptr;
                    new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c095PointsY);
                    ptr += tpl.cCount * 2;

                    const scale105 = 1.05;
                    tpl.cw105 = Math.round(tpl.cw * scale105);
                    tpl.ch105 = Math.round(tpl.ch * scale105);

                    const c105PointsX = new Int16Array(tpl.cCount);
                    const c105PointsY = new Int16Array(tpl.cCount);
                    const c105Offsets = new Uint16Array(tpl.cCount);
                    for (let p = 0; p < tpl.cCount; p++) {
                        const sx = Math.round(tpl.cPointsX[p] * scale105);
                        const sy = Math.round(tpl.cPointsY[p] * scale105);
                        c105PointsX[p] = sx;
                        c105PointsY[p] = sy;
                        c105Offsets[p] = sy * 120 + sx;
                    }

                    ptr = (ptr + 15) & ~15;
                    tpl.cOffsets105Ptr = ptr;
                    new Uint16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c105Offsets);
                    ptr += tpl.cCount * 2;

                    ptr = (ptr + 3) & ~3;
                    tpl.cPoints105XPtr = ptr;
                    new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c105PointsX);
                    ptr += tpl.cCount * 2;

                    ptr = (ptr + 3) & ~3;
                    tpl.cPoints105YPtr = ptr;
                    new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c105PointsY);
                    ptr += tpl.cCount * 2;
                }

                // Release temporary JS coarse arrays now that they live in WASM linear memory
                tpl.cOffsets = null;
                tpl.cPointsX = null;
                tpl.cPointsY = null;
                tpl.cPointsVal = null;
                tpl.cDetPointsVal = null;
            }

            const MAX_FINE_POINTS = 32768;
            ptr = (ptr + 15) & ~15;
            this.FINE_OFF_PTR = ptr; ptr += MAX_FINE_POINTS * 4;
            this.FINE_X_PTR = ptr; ptr += MAX_FINE_POINTS * 2;
            this.FINE_Y_PTR = ptr; ptr += MAX_FINE_POINTS * 2;
            ptr = (ptr + 15) & ~15;
            this.FINE_VAL_PTR = ptr; ptr += MAX_FINE_POINTS * 4;
            ptr = (ptr + 15) & ~15;
            this.SCALED_OFF_PTR = ptr; ptr += MAX_FINE_POINTS * 4;
            this.SCALED_X_PTR = ptr; ptr += MAX_FINE_POINTS * 2;
            this.SCALED_Y_PTR = ptr; ptr += MAX_FINE_POINTS * 2;

            this.scratchOffsets = new Int32Array(this.wasm.memory.buffer, this.FINE_OFF_PTR, MAX_FINE_POINTS);
            this.scratchCoarseOff = new Uint16Array(this.wasm.memory.buffer, this.FINE_OFF_PTR, MAX_FINE_POINTS);
            this.scratchX = new Int16Array(this.wasm.memory.buffer, this.FINE_X_PTR, MAX_FINE_POINTS);
            this.scratchY = new Int16Array(this.wasm.memory.buffer, this.FINE_Y_PTR, MAX_FINE_POINTS);
            this.scratchVal = new Float32Array(this.wasm.memory.buffer, this.FINE_VAL_PTR, MAX_FINE_POINTS);
            this.scaledX = new Int16Array(this.wasm.memory.buffer, this.SCALED_X_PTR, MAX_FINE_POINTS);
            this.scaledY = new Int16Array(this.wasm.memory.buffer, this.SCALED_Y_PTR, MAX_FINE_POINTS);
            this.scratchRawVal = new Float32Array(MAX_FINE_POINTS);
            this.scratchDetVal = new Float32Array(MAX_FINE_POINTS);
            this.scratchRowSum = new Float32Array(512);
            this.scratchRowCnt = new Int32Array(512);

            this.wasmCardGray = new Float32Array(this.wasm.memory.buffer, this.wasm.getCardGrayPtr(), 240 * 336);
            this.wasmDownGray = new Float32Array(this.wasm.memory.buffer, this.wasm.getDownGrayPtr(), 120 * 168);
            this.wasmDownDual = new Float32Array(this.wasm.memory.buffer, this.wasm.getDownDualPtr(), 120 * 168 * 2);
            console.log(`[LogoMatcher] WebAssembly SIMD Acceleration Enabled! Coarse templates heap: ${(ptr / 1024).toFixed(0)} KB`);
            return true;
        } catch (e) {
            console.warn('[LogoMatcher] Failed to initialize WASM engine:', e);
            this.wasm = null;
            return false;
        }
    }

    /**
     * Matches a normalized 240x336 card canvas against reference logo templates using WASM SIMD
     * 
     * @param {HTMLCanvasElement|Object} cardCanvas - 240x336 card canvas
     * @returns {Array<{ card: Object, score: number, coarseScore: number, x: number, y: number }>}
     */
    matchCard(cardCanvas, precomputedCoarse = null) {
        if (!this.isReady || this.templates.length === 0 || !this.wasm) return [];
        return this.matchCardWasm(cardCanvas, precomputedCoarse);
    }


    /**
     * WebAssembly + SIMD accelerated card matching implementation
     */
    matchCardWasm(cardCanvas, precomputedCoarse = null) {
        const cCtx = cardCanvas.getContext('2d');
        const cImg = cCtx.getImageData(0, 0, cardCanvas.width, cardCanvas.height).data;
        const cW = cardCanvas.width;
        const cH = cardCanvas.height;
        const dW = Math.round(cW / 2);
        const dH = Math.round(cH / 2);

        // Build both raw grayscale and row-detrended grayscale (removes vertical lighting/border ramp bias)
        const rawCardGray = new Float32Array(cW * cH);
        const detCardGray = new Float32Array(cW * cH);
        for (let y = 0; y < cH; y++) {
            const rowOff = y * cW;
            let rSum = 0;
            for (let x = 0; x < cW; x++) {
                const idx = (rowOff + x) << 2;
                const lum = 0.299 * cImg[idx] + 0.587 * cImg[idx + 1] + 0.114 * cImg[idx + 2];
                rawCardGray[rowOff + x] = lum;
                if (x >= 12 && x < cW - 12) rSum += lum;
            }
            const rMean = rSum / (cW - 24);
            for (let x = 0; x < cW; x++) {
                detCardGray[rowOff + x] = rawCardGray[rowOff + x] - rMean;
            }
        }

        const wasm = this.wasm;

        let rawCoarseScores;
        let detCoarseScores;
        let detDownGray = null;

        if (precomputedCoarse && precomputedCoarse.rawCoarseScores && precomputedCoarse.detCoarseScores) {
            // Stage 1 already computed on GPU via WebGPUCoarseMatcher — hydrate template refs in O(N)
            rawCoarseScores = [];
            for (const item of precomputedCoarse.rawCoarseScores) {
                const tpl = this.templateByDefId.get(item.defId);
                if (tpl) {
                    rawCoarseScores.push({
                        tpl, coarseZNCC: item.coarseZNCC, bestCX: item.bestCX, bestCY: item.bestCY,
                        scaledCoarse: item.scaledCoarse, coarseScale: item.coarseScale, channel: 'raw'
                    });
                }
            }
            detCoarseScores = [];
            for (const item of precomputedCoarse.detCoarseScores) {
                const tpl = this.templateByDefId.get(item.defId);
                if (tpl) {
                    detCoarseScores.push({
                        tpl, coarseZNCC: item.coarseZNCC, bestCX: item.bestCX, bestCY: item.bestCY,
                        scaledCoarse: item.scaledCoarse, coarseScale: item.coarseScale, channel: 'det'
                    });
                }
            }
        } else {
            const rawDownGray = new Float32Array(dW * dH);
            detDownGray = new Float32Array(dW * dH);
            const wasmDownDual = this.wasmDownDual;
            for (let y = 0; y < dH; y++) {
                const y0 = y * 2;
                const y1 = Math.min(cH - 1, y0 + 1);
                const dstRow = y * dW;
                for (let x = 0; x < dW; x++) {
                    const x0 = x * 2;
                    const x1 = Math.min(cW - 1, x0 + 1);
                    const rVal = (
                        rawCardGray[y0 * cW + x0] + rawCardGray[y0 * cW + x1] +
                        rawCardGray[y1 * cW + x0] + rawCardGray[y1 * cW + x1]
                    ) * 0.25;
                    const dVal = (
                        detCardGray[y0 * cW + x0] + detCardGray[y0 * cW + x1] +
                        detCardGray[y1 * cW + x0] + detCardGray[y1 * cW + x1]
                    ) * 0.25;
                    const dstIdx = dstRow + x;
                    rawDownGray[dstIdx] = rVal;
                    detDownGray[dstIdx] = dVal;
                    wasmDownDual[dstIdx << 1] = rVal;
                    wasmDownDual[(dstIdx << 1) + 1] = dVal;
                }
            }

            // Stage 1: Fused Dual-Channel Coarse Screening (Raw + Row-Detrended in a single SIMD pass)
            this.wasmDownGray.set(rawDownGray);
            rawCoarseScores = [];
            detCoarseScores = [];
            for (let i = 0; i < this.templates.length; i++) {
                const tpl = this.templates[i];
                const cw = tpl.cw, ch = tpl.ch;
                const expCY = Math.round(156 - ch);
                const minCY = Math.max(50, expCY - 36);
                const maxCY = Math.min(dH - Math.round(ch * 0.85), expCY + 24);
                const baseX1 = Math.round((dW - cw) / 2);
                const hasDet = tpl.cDetStd >= 10;

                let rScore = wasm.searchCoarseDual(
                    cw, ch, minCY, maxCY, baseX1,
                    tpl.cCount,
                    tpl.cOffsetsPtr, tpl.cPointsXPtr, tpl.cPointsYPtr,
                    tpl.cDualPointsValPtr, tpl.cPointsValPtr, tpl.cDetPointsValPtr,
                    tpl.cStd, hasDet ? tpl.cDetStd : 0.0
                );
                let rCX = wasm.getOutCX();
                let rCY = wasm.getOutCY();
                let rScaled = false;
                let rScale = 1.0;

                let dScore = wasm.getOutZNCC2();
                let dCX = wasm.getOutCX2();
                let dCY = wasm.getOutCY2();
                let dScaled = false;
                let dScale = 1.0;

                if (tpl.cOffsets095Ptr) {
                    const needR095 = rScore < 0.45;
                    const needD095 = hasDet && dScore < 0.40;
                    if (needR095 && needD095) {
                        const expCY095 = Math.round(156 - tpl.ch095);
                        const minCY095 = Math.max(50, expCY095 - 36);
                        const maxCY095 = Math.min(dH - Math.round(tpl.ch095 * 0.85), expCY095 + 24);
                        const baseX095 = Math.round((dW - tpl.cw095) / 2);
                        const s095R = wasm.searchCoarseDual(
                            tpl.cw095, tpl.ch095, minCY095, maxCY095, baseX095,
                            tpl.cCount,
                            tpl.cOffsets095Ptr, tpl.cPoints095XPtr, tpl.cPoints095YPtr,
                            tpl.cDualPointsValPtr, tpl.cPointsValPtr, tpl.cDetPointsValPtr,
                            tpl.cStd, tpl.cDetStd
                        );
                        if (s095R > rScore) {
                            rScore = s095R; rCX = wasm.getOutCX(); rCY = wasm.getOutCY();
                            rScaled = true; rScale = 0.95;
                        }
                        const s095D = wasm.getOutZNCC2();
                        if (s095D > dScore) {
                            dScore = s095D; dCX = wasm.getOutCX2(); dCY = wasm.getOutCY2();
                            dScaled = true; dScale = 0.95;
                        }
                    } else if (needR095) {
                        const expCY095 = Math.round(156 - tpl.ch095);
                        const minCY095 = Math.max(50, expCY095 - 36);
                        const maxCY095 = Math.min(dH - Math.round(tpl.ch095 * 0.85), expCY095 + 24);
                        const baseX095 = Math.round((dW - tpl.cw095) / 2);
                        const s095R = wasm.searchCoarse(
                            tpl.cw095, tpl.ch095, minCY095, maxCY095, baseX095,
                            tpl.cCount,
                            tpl.cOffsets095Ptr, tpl.cPoints095XPtr, tpl.cPoints095YPtr,
                            tpl.cPointsValPtr, tpl.cStd
                        );
                        if (s095R > rScore) {
                            rScore = s095R; rCX = wasm.getOutCX(); rCY = wasm.getOutCY();
                            rScaled = true; rScale = 0.95;
                        }
                    } else if (needD095) {
                        const expCY095 = Math.round(156 - tpl.ch095);
                        const minCY095 = Math.max(50, expCY095 - 36);
                        const maxCY095 = Math.min(dH - Math.round(tpl.ch095 * 0.85), expCY095 + 24);
                        const baseX095 = Math.round((dW - tpl.cw095) / 2);
                        wasm.searchCoarseDual(
                            tpl.cw095, tpl.ch095, minCY095, maxCY095, baseX095,
                            tpl.cCount,
                            tpl.cOffsets095Ptr, tpl.cPoints095XPtr, tpl.cPoints095YPtr,
                            tpl.cDualPointsValPtr, tpl.cPointsValPtr, tpl.cDetPointsValPtr,
                            tpl.cStd, tpl.cDetStd
                        );
                        const s095D = wasm.getOutZNCC2();
                        if (s095D > dScore) {
                            dScore = s095D; dCX = wasm.getOutCX2(); dCY = wasm.getOutCY2();
                            dScaled = true; dScale = 0.95;
                        }
                    }
                }

                if (rScore < 0.45 && tpl.cOffsets105Ptr) {
                    const expCY105 = Math.round(156 - tpl.ch105);
                    const minCY105 = Math.max(50, expCY105 - 36);
                    const maxCY105 = Math.min(dH - Math.round(tpl.ch105 * 0.85), expCY105 + 24);
                    const baseX105 = Math.round((dW - tpl.cw105) / 2);
                    const s105 = wasm.searchCoarse(
                        tpl.cw105, tpl.ch105, minCY105, maxCY105, baseX105,
                        tpl.cCount,
                        tpl.cOffsets105Ptr, tpl.cPoints105XPtr, tpl.cPoints105YPtr,
                        tpl.cPointsValPtr, tpl.cStd
                    );
                    if (s105 > rScore) {
                        rScore = s105; rCX = wasm.getOutCX(); rCY = wasm.getOutCY();
                        rScaled = true; rScale = 1.05;
                    }
                }

                rawCoarseScores.push({ tpl, coarseZNCC: rScore, bestCX: rCX, bestCY: rCY, scaledCoarse: rScaled, coarseScale: rScale, channel: 'raw' });
                if (hasDet) {
                    detCoarseScores.push({ tpl, coarseZNCC: dScore, bestCX: dCX, bestCY: dCY, scaledCoarse: dScaled, coarseScale: dScale, channel: 'det' });
                }
            }
        }

        rawCoarseScores.sort((a, b) => b.coarseZNCC - a.coarseZNCC);
        detCoarseScores.sort((a, b) => b.coarseZNCC - a.coarseZNCC);

        // Merge top candidates from both channels (preserving alternate alignment if coarse channels disagree)
        const topRaw = rawCoarseScores.slice(0, 120);
        const topDet = detCoarseScores.slice(0, 80);
        const rawByDef = new Map();
        const topCandidates = [];
        for (const item of topRaw) {
            rawByDef.set(item.tpl.defId, item);
            topCandidates.push(item);
        }
        for (const item of topDet) {
            const existing = rawByDef.get(item.tpl.defId);
            if (!existing) {
                topCandidates.push(item);
            } else if (Math.abs(existing.bestCX - item.bestCX) > 3 || Math.abs(existing.bestCY - item.bestCY) > 3 || existing.coarseScale !== item.coarseScale) {
                topCandidates.push(item);
            }
        }

        // Stage 2: Fine Refinement in WASM + Dual-Channel (Raw x Row-Detrended) Geometric Verification
        const scratchOff = this.scratchOffsets;
        const scratchX = this.scratchX;
        const scratchY = this.scratchY;
        const scratchVal = this.scratchVal;
        const scratchRawVal = this.scratchRawVal;
        const scratchDetVal = this.scratchDetVal;
        const scratchRowSum = this.scratchRowSum;
        const scratchRowCnt = this.scratchRowCnt;
        const maxBaselineY = MARVEL_SNAP_LOGO_SPEC.LOGO_BASELINE_MAX_Y;

        let loadedChannel = null;
        const bestByDef = new Map();

        const unpackFine = (tpl) => {
            const maskBuf = tpl.maskBuf;
            const sGray = tpl.sGray;
            const sw = tpl.sw;
            const sh = tpl.sh;
            let sIdx = 0;
            let sRawSum = 0;
            for (let y = 0; y < sh; y++) {
                const rowOff = y * sw;
                const dstRowOff = y * 240;
                for (let x = 0; x < sw; x++) {
                    const idx = rowOff + x;
                    if ((maskBuf[idx >> 3] >> (idx & 7)) & 1) {
                        const val = sGray[idx];
                        if (y >= sh - 8 && val <= -115) continue;
                        scratchX[sIdx] = x;
                        scratchY[sIdx] = y;
                        scratchOff[sIdx] = dstRowOff + x;
                        scratchRawVal[sIdx] = val;
                        sRawSum += val;
                        sIdx++;
                    }
                }
            }
            if (sIdx < 10) return null;
            const finalMean = sRawSum / sIdx;
            let finalStdSq = 0;
            let sSumTpl = 0;
            for (let y = 0; y < sh; y++) {
                scratchRowSum[y] = 0;
                scratchRowCnt[y] = 0;
            }
            for (let i = 0; i < sIdx; i++) {
                const v = scratchRawVal[i] - finalMean;
                scratchRawVal[i] = v;
                finalStdSq += v * v;
                sSumTpl += v;
                const y = scratchY[i];
                scratchRowSum[y] += v;
                scratchRowCnt[y]++;
            }
            const sStd = Math.sqrt(finalStdSq);
            let sDetSum = 0;
            for (let i = 0; i < sIdx; i++) {
                const y = scratchY[i];
                const rm = scratchRowCnt[y] > 2 ? (scratchRowSum[y] / scratchRowCnt[y]) : 0;
                const dv = scratchRawVal[i] - rm;
                scratchDetVal[i] = dv;
                sDetSum += dv;
            }
            const sDetMean = sDetSum / sIdx;
            let sDetStdSq = 0;
            for (let i = 0; i < sIdx; i++) {
                const dv = scratchDetVal[i] - sDetMean;
                scratchDetVal[i] = dv;
                sDetStdSq += dv * dv;
            }
            const sDetStd = Math.sqrt(sDetStdSq);
            return {
                sCount: sIdx,
                sStd,
                sInvStd: sStd > 1e-3 ? (1.0 / sStd) : 0,
                sSumTpl,
                sDetStd,
                sDetInvStd: sDetStd > 1e-3 ? (1.0 / sDetStd) : 0
            };
        };

        const evalDualAt = (cnt, x, y, scale) => {
            let sR = 0, sR2 = 0, dR = 0, tR = 0, tR2 = 0, n = 0;
            let sD = 0, sD2 = 0, dD = 0, tD = 0, tD2 = 0;
            if (scale === 1.0) {
                for (let p = 0; p < cnt; p++) {
                    const px = x + scratchX[p];
                    const py = y + scratchY[p];
                    if (px >= 0 && px < cW && py >= 0 && py < cH) {
                        const idx = py * cW + px;
                        const vr = rawCardGray[idx], tr = scratchRawVal[p];
                        sR += vr; sR2 += vr * vr; dR += tr * vr; tR += tr; tR2 += tr * tr;
                        const vd = detCardGray[idx], td = scratchDetVal[p];
                        sD += vd; sD2 += vd * vd; dD += td * vd; tD += td; tD2 += td * td;
                        n++;
                    }
                }
            } else {
                for (let p = 0; p < cnt; p++) {
                    const px = x + Math.round(scratchX[p] * scale);
                    const py = y + Math.round(scratchY[p] * scale);
                    if (px >= 0 && px < cW && py >= 0 && py < cH) {
                        const idx = py * cW + px;
                        const vr = rawCardGray[idx], tr = scratchRawVal[p];
                        sR += vr; sR2 += vr * vr; dR += tr * vr; tR += tr; tR2 += tr * tr;
                        const vd = detCardGray[idx], td = scratchDetVal[p];
                        sD += vd; sD2 += vd * vd; dD += td * vd; tD += td; tD2 += td * td;
                        n++;
                    }
                }
            }
            if (n < cnt * 0.72) return { zRaw: 0, zDet: 0 };
            const numR = dR - (sR / n) * tR;
            const varIR = sR2 - (sR * sR) / n;
            const varTR = tR2 - (tR * tR) / n;
            const zRaw = (numR > 0 && varIR > 50 && varTR > 50) ? (numR / Math.sqrt(varIR * varTR)) : 0;

            const numD = dD - (sD / n) * tD;
            const varID = sD2 - (sD * sD) / n;
            const varTD = tD2 - (tD * tD) / n;
            const zDet = (numD > 0 && varID > 50 && varTD > 50) ? (numD / Math.sqrt(varID * varTD)) : 0;
            return { zRaw, zDet };
        };

        for (let i = 0; i < topCandidates.length; i++) {
            const item = topCandidates[i];
            const tpl = item.tpl;
            const isDet = item.channel === 'det';
            if (loadedChannel !== item.channel) {
                this.wasmCardGray.set(isDet ? detCardGray : rawCardGray);
                loadedChannel = item.channel;
            }

            const fine = unpackFine(tpl);
            if (!fine) continue;
            const sCount = fine.sCount;
            scratchVal.set((isDet ? scratchDetVal : scratchRawVal).subarray(0, sCount));

            const coarseScale = item.coarseScale || 1.0;
            const fineBaseX = item.bestCX * 2;
            const fineBaseY = item.bestCY * 2;
            const fineBaseX1 = fineBaseX + Math.round(tpl.sw * (coarseScale - 1.0) * 0.5);
            const fineBaseY1 = fineBaseY + Math.round(tpl.sh * (coarseScale - 1.0) * 0.5);

            const base100ZNCC = wasm.searchFineScale1(
                tpl.sw, tpl.sh,
                fineBaseX1, fineBaseY1,
                maxBaselineY,
                sCount,
                this.FINE_OFF_PTR,
                this.FINE_X_PTR,
                this.FINE_Y_PTR,
                this.FINE_VAL_PTR,
                isDet ? fine.sDetInvStd : fine.sInvStd,
                isDet ? 0 : fine.sSumTpl
            );
            let bestFineZNCC = base100ZNCC;
            let bestFineX = wasm.getOutCX();
            let bestFineY = wasm.getOutCY();
            let bestScale = 1.0;

            const rankInChannel = isDet ? (i - topRaw.length) : i;
            const needsScaleSearch = (tpl.sw >= MARVEL_SNAP_LOGO_SPEC.WIDE_LOGO_MIN_WIDTH) &&
                (bestFineZNCC < 0.72) &&
                ((rankInChannel < 45 && (item.coarseZNCC >= 0.24 || bestFineZNCC >= 0.12)) || (rankInChannel < 90 && item.scaledCoarse));

            if (needsScaleSearch) {
                const tplStd = isDet ? fine.sDetStd : fine.sStd;
                for (const s of MARVEL_SNAP_LOGO_SPEC.ASPECT_TOLERANCE_SCALES) {
                    const sScore = wasm.searchFineScaleAuto(
                        tpl.sw, tpl.sh,
                        fineBaseX, fineBaseY,
                        maxBaselineY,
                        s,
                        coarseScale,
                        sCount,
                        this.FINE_X_PTR, this.FINE_Y_PTR,
                        this.SCALED_OFF_PTR, this.SCALED_X_PTR, this.SCALED_Y_PTR,
                        this.FINE_VAL_PTR,
                        tplStd
                    );

                    if (sScore > bestFineZNCC && (sScore - base100ZNCC >= 0.035)) {
                        bestFineZNCC = sScore;
                        bestFineX = wasm.getOutCX();
                        bestFineY = wasm.getOutCY();
                        bestScale = s;
                    }
                }
            }

            // Dual-channel geometric mean: requires BOTH raw luminance match AND horizontal letter detail
            const { zRaw, zDet } = evalDualAt(sCount, bestFineX, bestFineY, bestScale);
            const dualZNCC = Math.sqrt(Math.max(0, zRaw) * Math.max(0, zDet));

            // Natural bounds check: card logos reside in the lower card region
            const actualBaseline = bestFineY + Math.round(tpl.sh * bestScale);
            let penalty = 0;
            if (actualBaseline < 250) {
                penalty += (250 - actualBaseline) * 0.010;
            } else if (actualBaseline > 345) {
                penalty += (actualBaseline - 345) * 0.010;
            }

            const expBaseX = Math.round((cW - tpl.sw * bestScale) / 2);
            const dx = Math.abs(bestFineX - expBaseX);
            if (dx > 18) {
                penalty += (dx - 18) * 0.005;
            }

            const finalScore = Math.max(0, (isFinite(dualZNCC) ? dualZNCC : 0) - penalty);

            const prev = bestByDef.get(tpl.defId);
            if (!prev || finalScore > prev.score) {
                bestByDef.set(tpl.defId, {
                    card: {
                        cardDefId: tpl.defId,
                        name: tpl.name,
                        cost: tpl.cost,
                        power: tpl.power
                    },
                    score: finalScore,
                    rawZNCC: zRaw,
                    detZNCC: zDet,
                    bestScale,
                    coarseScore: item.coarseZNCC,
                    x: bestFineX,
                    y: bestFineY
                });
            }
        }

        const fineResults = Array.from(bestByDef.values());
        fineResults.sort((a, b) => b.score - a.score);

        // Stage 3: Adaptive Low-Confidence Rescue Pass (ZERO cost on confident cards >= 40%).
        // Only triggers on rare uncertain slots (< 40%) to recover:
        //   (a) low-contrast logos whose detrended coarse peak ranked past top-80 (e.g. Kraven on dark art)
        //   (b) narrower logos rendered +8..25% larger by web trackers (e.g. GalactusFirstSteps, Elektra)
        if (fineResults.length === 0 || fineResults[0].score < 0.40) {
            const recordCandidate = (tpl, bestFineX, bestFineY, bestScale, coarseScore, sCount) => {
                const { zRaw, zDet } = evalDualAt(sCount, bestFineX, bestFineY, bestScale);
                const dualZNCC = Math.sqrt(Math.max(0, zRaw) * Math.max(0, zDet));
                const actualBaseline = bestFineY + Math.round(tpl.sh * bestScale);
                let penalty = 0;
                if (actualBaseline < 250) penalty += (250 - actualBaseline) * 0.010;
                else if (actualBaseline > 345) penalty += (actualBaseline - 345) * 0.010;
                const expBaseX = Math.round((cW - tpl.sw * bestScale) / 2);
                const dx = Math.abs(bestFineX - expBaseX);
                if (dx > 18) penalty += (dx - 18) * 0.005;
                const finalScore = Math.max(0, (isFinite(dualZNCC) ? dualZNCC : 0) - penalty);
                const prev = bestByDef.get(tpl.defId);
                if (!prev || finalScore > prev.score) {
                    bestByDef.set(tpl.defId, {
                        card: { cardDefId: tpl.defId, name: tpl.name, cost: tpl.cost, power: tpl.power },
                        score: finalScore, rawZNCC: zRaw, detZNCC: zDet, bestScale, coarseScore, x: bestFineX, y: bestFineY
                    });
                }
            };

            // Rescue A: deeper detrended coarse candidates (ranks 80..180)
            this.wasmCardGray.set(detCardGray);
            const deepDet = detCoarseScores.slice(80, 180);
            for (let i = 0; i < deepDet.length; i++) {
                const item = deepDet[i];
                const tpl = item.tpl;
                const fine = unpackFine(tpl);
                if (!fine) continue;
                const sCount = fine.sCount;
                scratchVal.set(scratchDetVal.subarray(0, sCount));
                const coarseScale = item.coarseScale || 1.0;
                const fineBaseX = item.bestCX * 2;
                const fineBaseY = item.bestCY * 2;
                const fineBaseX1 = fineBaseX + Math.round(tpl.sw * (coarseScale - 1.0) * 0.5);
                const fineBaseY1 = fineBaseY + Math.round(tpl.sh * (coarseScale - 1.0) * 0.5);
                const base100ZNCC = wasm.searchFineScale1(
                    tpl.sw, tpl.sh, fineBaseX1, fineBaseY1, maxBaselineY, sCount,
                    this.FINE_OFF_PTR, this.FINE_X_PTR, this.FINE_Y_PTR, this.FINE_VAL_PTR,
                    fine.sDetInvStd, 0
                );
                let bestFineZNCC = base100ZNCC;
                let bestFineX = wasm.getOutCX();
                let bestFineY = wasm.getOutCY();
                let bestScale = 1.0;
                if (tpl.sw >= MARVEL_SNAP_LOGO_SPEC.WIDE_LOGO_MIN_WIDTH && bestFineZNCC < 0.72 && (item.coarseZNCC >= 0.22 || bestFineZNCC >= 0.12)) {
                    for (const s of MARVEL_SNAP_LOGO_SPEC.ASPECT_TOLERANCE_SCALES) {
                        const sScore = wasm.searchFineScaleAuto(
                            tpl.sw, tpl.sh, fineBaseX, fineBaseY, maxBaselineY, s, coarseScale, sCount,
                            this.FINE_X_PTR, this.FINE_Y_PTR, this.SCALED_OFF_PTR, this.SCALED_X_PTR, this.SCALED_Y_PTR,
                            this.FINE_VAL_PTR, fine.sDetStd
                        );
                        if (sScore > bestFineZNCC && (sScore - base100ZNCC >= 0.035)) {
                            bestFineZNCC = sScore; bestFineX = wasm.getOutCX(); bestFineY = wasm.getOutCY(); bestScale = s;
                        }
                    }
                }
                recordCandidate(tpl, bestFineX, bestFineY, bestScale, item.coarseZNCC, sCount);
            }

            // Rescue B: extended up-scale coarse+fine pass on detrended channel:
            //   - 1.05x (precomputed in WASM heap) for all wide logos (catches low-contrast +3-5% logos like Kraven)
            //   - 1.08x & 1.22x for narrower templates (sw <= 215, catches web-tracker upscaled logos like GalactusFirstSteps, Elektra)
            if (!detDownGray) {
                detDownGray = new Float32Array(dW * dH);
                for (let y = 0; y < dH; y++) {
                    const y0 = y * 2;
                    const y1 = Math.min(cH - 1, y0 + 1);
                    const dstRow = y * dW;
                    for (let x = 0; x < dW; x++) {
                        const x0 = x * 2;
                        const x1 = Math.min(cW - 1, x0 + 1);
                        detDownGray[dstRow + x] = (
                            detCardGray[y0 * cW + x0] + detCardGray[y0 * cW + x1] +
                            detCardGray[y1 * cW + x0] + detCardGray[y1 * cW + x1]
                        ) * 0.25;
                    }
                }
            }
            this.wasmDownGray.set(detDownGray);
            const memI16 = new Int16Array(wasm.memory.buffer);
            const extCoarse = [];
            const extCoarseScales = [1.08, 1.22];
            for (let i = 0; i < this.templates.length; i++) {
                const tpl = this.templates[i];
                if (tpl.cDetStd < 10) continue;
                if (tpl.cOffsets105Ptr) {
                    const expCY105 = Math.round(156 - tpl.ch105);
                    const minCY105 = Math.max(45, expCY105 - 36);
                    const maxCY105 = Math.min(dH - Math.round(tpl.ch105 * 0.85), expCY105 + 24);
                    const baseX105 = Math.round((dW - tpl.cw105) / 2);
                    const sc105 = wasm.searchCoarse(
                        tpl.cw105, tpl.ch105, minCY105, maxCY105, baseX105,
                        tpl.cCount, tpl.cOffsets105Ptr, tpl.cPoints105XPtr, tpl.cPoints105YPtr,
                        tpl.cDetPointsValPtr, tpl.cDetStd
                    );
                    if (sc105 >= 0.22) {
                        extCoarse.push({ tpl, coarseZNCC: sc105, bestCX: wasm.getOutCX(), bestCY: wasm.getOutCY(), coarseScale: 1.05 });
                    }
                }
                if (tpl.sw > 215) continue;
                const xBase = tpl.cPointsXPtr >> 1;
                const yBase = tpl.cPointsYPtr >> 1;
                const cnt = tpl.cCount;
                for (const cs of extCoarseScales) {
                    const cwS = Math.round(tpl.cw * cs);
                    const chS = Math.round(tpl.ch * cs);
                    if (cwS > 122 || chS > 96) continue;
                    for (let p = 0; p < cnt; p++) {
                        const sx = Math.round(memI16[xBase + p] * cs);
                        const sy = Math.round(memI16[yBase + p] * cs);
                        scratchX[p] = sx;
                        scratchY[p] = sy;
                        this.scratchCoarseOff[p] = sy * 120 + sx;
                    }
                    const expCY = Math.round(156 - chS);
                    const minCY = Math.max(45, expCY - 36);
                    const maxCY = Math.min(dH - Math.round(chS * 0.85), expCY + 24);
                    const baseX = Math.round((dW - cwS) / 2);
                    const sc = wasm.searchCoarse(
                        cwS, chS, minCY, maxCY, baseX, cnt,
                        this.FINE_OFF_PTR, this.FINE_X_PTR, this.FINE_Y_PTR,
                        tpl.cDetPointsValPtr, tpl.cDetStd
                    );
                    if (sc >= 0.22) {
                        extCoarse.push({ tpl, coarseZNCC: sc, bestCX: wasm.getOutCX(), bestCY: wasm.getOutCY(), coarseScale: cs });
                    }
                }
            }
            extCoarse.sort((a, b) => b.coarseZNCC - a.coarseZNCC);
            const topExt = extCoarse.slice(0, 30);
            for (let i = 0; i < topExt.length; i++) {
                const item = topExt[i];
                const tpl = item.tpl;
                const fine = unpackFine(tpl);
                if (!fine) continue;
                const sCount = fine.sCount;
                scratchVal.set(scratchDetVal.subarray(0, sCount));
                const fineBaseX = item.bestCX * 2;
                const fineBaseY = item.bestCY * 2;
                const fineScales = item.coarseScale <= 1.06
                    ? [1.03, 1.06]
                    : (item.coarseScale < 1.15 ? [1.06, 1.08, 1.10] : [1.18, 1.22, 1.25]);
                let bestFineZNCC = -1, bestFineX = fineBaseX, bestFineY = fineBaseY, bestScale = fineScales[0];
                for (const s of fineScales) {
                    const sScore = wasm.searchFineScaleAuto(
                        tpl.sw, tpl.sh, fineBaseX, fineBaseY, maxBaselineY, s, item.coarseScale, sCount,
                        this.FINE_X_PTR, this.FINE_Y_PTR, this.SCALED_OFF_PTR, this.SCALED_X_PTR, this.SCALED_Y_PTR,
                        this.FINE_VAL_PTR, fine.sDetStd
                    );
                    if (sScore > bestFineZNCC) {
                        bestFineZNCC = sScore; bestFineX = wasm.getOutCX(); bestFineY = wasm.getOutCY(); bestScale = s;
                    }
                }
                if (bestFineZNCC > 0.20) {
                    recordCandidate(tpl, bestFineX, bestFineY, bestScale, item.coarseZNCC, sCount);
                }
            }

            const rescued = Array.from(bestByDef.values());
            rescued.sort((a, b) => b.score - a.score);
            return rescued;
        }

        return fineResults;
    }
}

if (typeof window !== 'undefined') {
    window.LogoMatcher = LogoMatcher;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { LogoMatcher };
}

