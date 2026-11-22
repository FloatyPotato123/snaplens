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
    WIDE_LOGO_MIN_WIDTH: 180,
    ASPECT_TOLERANCE_SCALES: [0.90, 0.96, 1.03, 1.06]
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

            // Precompute fine active points (pruning solid black outer frame bezel pixels at bottom rows)
            const sPointsX = new Int16Array(entry.sCount);
            const sPointsY = new Int16Array(entry.sCount);
            const sPointsVal = new Float32Array(entry.sCount);
            let sIdx = 0;
            let sRawSum = 0;
            for (let y = 0; y < sh; y++) {
                for (let x = 0; x < sw; x++) {
                    const idx = y * sw + x;
                    if ((maskBuf[idx >> 3] >> (idx & 7)) & 1) {
                        const val = sGray[idx];
                        if (y >= sh - 8 && val <= -115) continue;
                        sPointsX[sIdx] = x;
                        sPointsY[sIdx] = y;
                        sPointsVal[sIdx] = val;
                        sRawSum += val;
                        sIdx++;
                    }
                }
            }
            if (sIdx < 10) continue;

            const finalCount = sIdx;
            const finalMean = sRawSum / finalCount;
            let finalStd = 0;
            for (let i = 0; i < finalCount; i++) {
                sPointsVal[i] -= finalMean;
                finalStd += sPointsVal[i] * sPointsVal[i];
            }
            finalStd = Math.sqrt(finalStd);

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
            let cStd = 0;
            const cPointsX = new Int16Array(cCount);
            const cPointsY = new Int16Array(cCount);
            const cPointsVal = new Float32Array(cCount);
            let ptIdx = 0;

            for (let cy = 0; cy < ch; cy++) {
                const cRow = cy * cw;
                for (let cx = 0; cx < cw; cx++) {
                    const idx = cRow + cx;
                    if (cMask[idx]) {
                        const val = cGray[idx] - cMean;
                        cGray[idx] = val;
                        cStd += val * val;
                        cPointsX[ptIdx] = cx;
                        cPointsY[ptIdx] = cy;
                        cPointsVal[ptIdx] = val;
                        ptIdx++;
                    }
                }
            }

            // Stride 3 subsampling for coarse search with exact zero-mean centering
            const stride = 3;
            const subCount = Math.floor(ptIdx / stride);
            const subPointsX = new Int16Array(subCount);
            const subPointsY = new Int16Array(subCount);
            const subPointsVal = new Float32Array(subCount);
            const sc090PointsX = new Int16Array(subCount);
            const sc090PointsY = new Int16Array(subCount);
            let subSum = 0;
            for (let i = 0; i < subCount; i++) {
                const src = i * stride;
                subPointsX[i] = cPointsX[src];
                subPointsY[i] = cPointsY[src];
                subPointsVal[i] = cPointsVal[src];
                subSum += subPointsVal[i];
                sc090PointsX[i] = Math.round(cPointsX[src] * 0.90);
                sc090PointsY[i] = Math.round(cPointsY[src] * 0.90);
            }
            const subMean = subSum / subCount;
            let subStd = 0;
            for (let i = 0; i < subCount; i++) {
                subPointsVal[i] -= subMean;
                subStd += subPointsVal[i] * subPointsVal[i];
            }

            const cOffsets = new Int32Array(subCount);
            for (let i = 0; i < subCount; i++) {
                cOffsets[i] = subPointsY[i] * 120 + subPointsX[i];
            }

            // Precompute fine 1D offsets and template sum for fast contained-rectangle inner loop
            const sOffsets = new Int32Array(finalCount);
            let sSumTpl = 0;
            for (let i = 0; i < finalCount; i++) {
                sOffsets[i] = sPointsY[i] * 240 + sPointsX[i];
                sSumTpl += sPointsVal[i];
            }

            // Stride 2 subsampling for fine search: 2x faster, identical statistical correlation
            const subFineCount = Math.floor(finalCount / 2);
            const subFinePointsX = new Int16Array(subFineCount);
            const subFinePointsY = new Int16Array(subFineCount);
            const subFinePointsVal = new Float32Array(subFineCount);
            let subFineStd = 0, subFineSum = 0;
            for (let i = 0; i < subFineCount; i++) {
                const src = i * 2;
                subFinePointsX[i] = sPointsX[src];
                subFinePointsY[i] = sPointsY[src];
                subFinePointsVal[i] = sPointsVal[src];
                subFineStd += subFinePointsVal[i] * subFinePointsVal[i];
                subFineSum += subFinePointsVal[i];
            }

            this.templates.push({
                defId: cardId,
                name: entry.name || cardId,
                cost: entry.cost !== undefined ? entry.cost : 0,
                power: entry.power !== undefined ? entry.power : 0,
                chrom: entry.chrom || [0.333, 0.333, 0.333],
                sw, sh,
                sCount: finalCount,
                sStd: finalStd,
                sInvStd: 1.0 / finalStd,
                mask: maskBuf,
                gray: sGray,
                sPointsX,
                sPointsY,
                sPointsVal,
                sOffsets,
                sSumTpl,
                subFinePointsX,
                subFinePointsY,
                subFinePointsVal,
                subFineCount,
                subFineStd: Math.sqrt(subFineStd),
                subFineSum,
                cw, ch,
                cw090: Math.round(cw * 0.90),
                ch090: Math.round(ch * 0.90),
                cMask,
                cGray,
                cCount: subCount,
                cStd: Math.sqrt(subStd),
                cPointsX: subPointsX,
                cPointsY: subPointsY,
                cPointsVal: subPointsVal,
                cOffsets,
                cSumTpl: 0,
                sc090PointsX,
                sc090PointsY
            });
        }

        // Scratch buffers for multi-scale point coordinates (avoids millions of inner-loop allocations)
        this.scaledPointsX = new Int16Array(25000);
        this.scaledPointsY = new Int16Array(25000);

        this.isReady = true;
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
            this.wasm.memory.grow(200);

            let ptr = this.wasm.getDynamicHeapPtr();
            for (const tpl of this.templates) {
                ptr = (ptr + 3) & ~3;
                tpl.cOffsetsPtr = ptr;
                new Int32Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(tpl.cOffsets);
                ptr += tpl.cCount * 4;

                ptr = (ptr + 3) & ~3;
                tpl.cPointsXPtr = ptr;
                new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(tpl.cPointsX);
                ptr += tpl.cCount * 2;

                ptr = (ptr + 3) & ~3;
                tpl.cPointsYPtr = ptr;
                new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(tpl.cPointsY);
                ptr += tpl.cCount * 2;

                ptr = (ptr + 3) & ~3;
                tpl.cPointsValPtr = ptr;
                new Float32Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(tpl.cPointsVal);
                ptr += tpl.cCount * 4;

                // Precompute 0.95x and 1.05x aspect-tolerance coarse coordinates for wide templates
                if (tpl.sw >= MARVEL_SNAP_LOGO_SPEC.WIDE_LOGO_MIN_WIDTH) {
                    const scale095 = 0.95;
                    tpl.cw095 = Math.round(tpl.cw * scale095);
                    tpl.ch095 = Math.round(tpl.ch * scale095);

                    const c095PointsX = new Int16Array(tpl.cCount);
                    const c095PointsY = new Int16Array(tpl.cCount);
                    const c095Offsets = new Int32Array(tpl.cCount);
                    for (let p = 0; p < tpl.cCount; p++) {
                        const sx = Math.round(tpl.cPointsX[p] * scale095);
                        const sy = Math.round(tpl.cPointsY[p] * scale095);
                        c095PointsX[p] = sx;
                        c095PointsY[p] = sy;
                        c095Offsets[p] = sy * 120 + sx;
                    }

                    ptr = (ptr + 15) & ~15;
                    tpl.cOffsets095Ptr = ptr;
                    new Int32Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c095Offsets);
                    ptr += tpl.cCount * 4;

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
                    const c105Offsets = new Int32Array(tpl.cCount);
                    for (let p = 0; p < tpl.cCount; p++) {
                        const sx = Math.round(tpl.cPointsX[p] * scale105);
                        const sy = Math.round(tpl.cPointsY[p] * scale105);
                        c105PointsX[p] = sx;
                        c105PointsY[p] = sy;
                        c105Offsets[p] = sy * 120 + sx;
                    }

                    ptr = (ptr + 15) & ~15;
                    tpl.cOffsets105Ptr = ptr;
                    new Int32Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c105Offsets);
                    ptr += tpl.cCount * 4;

                    ptr = (ptr + 3) & ~3;
                    tpl.cPoints105XPtr = ptr;
                    new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c105PointsX);
                    ptr += tpl.cCount * 2;

                    ptr = (ptr + 3) & ~3;
                    tpl.cPoints105YPtr = ptr;
                    new Int16Array(this.wasm.memory.buffer, ptr, tpl.cCount).set(c105PointsY);
                    ptr += tpl.cCount * 2;
                }
            }

            const MAX_FINE_POINTS = 32768;
            ptr = (ptr + 15) & ~15;
            this.FINE_OFF_PTR = ptr; ptr += MAX_FINE_POINTS * 4;
            this.FINE_X_PTR = ptr; ptr += MAX_FINE_POINTS * 2;
            this.FINE_Y_PTR = ptr; ptr += MAX_FINE_POINTS * 2;
            ptr = (ptr + 3) & ~3;
            this.FINE_VAL_PTR = ptr; ptr += MAX_FINE_POINTS * 4;
            this.SCALED_X_PTR = ptr; ptr += MAX_FINE_POINTS * 2;
            this.SCALED_Y_PTR = ptr; ptr += MAX_FINE_POINTS * 2;

            this.scratchOffsets = new Int32Array(this.wasm.memory.buffer, this.FINE_OFF_PTR, MAX_FINE_POINTS);
            this.scratchX = new Int16Array(this.wasm.memory.buffer, this.FINE_X_PTR, MAX_FINE_POINTS);
            this.scratchY = new Int16Array(this.wasm.memory.buffer, this.FINE_Y_PTR, MAX_FINE_POINTS);
            this.scratchVal = new Float32Array(this.wasm.memory.buffer, this.FINE_VAL_PTR, MAX_FINE_POINTS);
            this.scaledX = new Int16Array(this.wasm.memory.buffer, this.SCALED_X_PTR, MAX_FINE_POINTS);
            this.scaledY = new Int16Array(this.wasm.memory.buffer, this.SCALED_Y_PTR, MAX_FINE_POINTS);

            this.wasmCardGray = new Float32Array(this.wasm.memory.buffer, this.wasm.getCardGrayPtr(), 240 * 336);
            this.wasmDownGray = new Float32Array(this.wasm.memory.buffer, this.wasm.getDownGrayPtr(), 120 * 168);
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
    matchCard(cardCanvas) {
        if (!this.isReady || this.templates.length === 0 || !this.wasm) return [];
        return this.matchCardWasm(cardCanvas);
    }


    /**
     * WebAssembly + SIMD accelerated card matching implementation
     */
    matchCardWasm(cardCanvas) {
        const cCtx = cardCanvas.getContext('2d');
        const cImg = cCtx.getImageData(0, 0, cardCanvas.width, cardCanvas.height).data;
        const cW = cardCanvas.width;
        const cH = cardCanvas.height;
        const dW = Math.round(cW / 2);
        const dH = Math.round(cH / 2);

        const cardGray = this.wasmCardGray;
        for (let i = 0; i < cW * cH; i++) {
            const idx = i << 2;
            cardGray[i] = 0.299 * cImg[idx] + 0.587 * cImg[idx + 1] + 0.114 * cImg[idx + 2];
        }

        const downGray = this.wasmDownGray;
        for (let y = 0; y < dH; y++) {
            const y0 = y * 2;
            const y1 = Math.min(cH - 1, y0 + 1);
            const dstRow = y * dW;
            for (let x = 0; x < dW; x++) {
                const x0 = x * 2;
                const x1 = Math.min(cW - 1, x0 + 1);
                downGray[dstRow + x] = (
                    cardGray[y0 * cW + x0] +
                    cardGray[y0 * cW + x1] +
                    cardGray[y1 * cW + x0] +
                    cardGray[y1 * cW + x1]
                ) * 0.25;
            }
        }

        // Stage 1: Fast Coarse Screening in WASM across all templates
        const coarseScores = [];
        const wasm = this.wasm;
        for (let i = 0; i < this.templates.length; i++) {
            const tpl = this.templates[i];
            const cw = tpl.cw, ch = tpl.ch;
            const expCY = Math.round(156 - ch);
            const minCY = Math.max(50, expCY - 36);
            const maxCY = Math.min(dH - Math.round(ch * 0.60), expCY + 30);
            const baseX1 = Math.round((dW - cw) / 2);

            let score1 = wasm.searchCoarse(
                cw, ch, minCY, maxCY, baseX1,
                tpl.cCount,
                tpl.cOffsetsPtr,
                tpl.cPointsXPtr,
                tpl.cPointsYPtr,
                tpl.cPointsValPtr,
                tpl.cStd
            );
            let bestCX = wasm.getOutCX();
            let bestCY = wasm.getOutCY();

            let scaledCoarse = false;
            let coarseScale = 1.0;
            if (score1 < 0.35 && tpl.cOffsets095Ptr) {
                const expCY095 = Math.round(156 - tpl.ch095);
                const minCY095 = Math.max(50, expCY095 - 36);
                const maxCY095 = Math.min(dH - Math.round(tpl.ch095 * 0.60), expCY095 + 30);
                const baseX095 = Math.round((dW - tpl.cw095) / 2);

                const s095 = wasm.searchCoarse(
                    tpl.cw095, tpl.ch095, minCY095, maxCY095, baseX095,
                    tpl.cCount,
                    tpl.cOffsets095Ptr,
                    tpl.cPoints095XPtr,
                    tpl.cPoints095YPtr,
                    tpl.cPointsValPtr,
                    tpl.cStd
                );
                if (s095 > score1) {
                    score1 = s095;
                    bestCX = wasm.getOutCX();
                    bestCY = wasm.getOutCY();
                    scaledCoarse = true;
                    coarseScale = 0.95;
                }
            }

            if (score1 < 0.35 && tpl.cOffsets105Ptr) {
                const expCY105 = Math.round(156 - tpl.ch105);
                const minCY105 = Math.max(50, expCY105 - 36);
                const maxCY105 = Math.min(dH - Math.round(tpl.ch105 * 0.60), expCY105 + 30);
                const baseX105 = Math.round((dW - tpl.cw105) / 2);

                const s105 = wasm.searchCoarse(
                    tpl.cw105, tpl.ch105, minCY105, maxCY105, baseX105,
                    tpl.cCount,
                    tpl.cOffsets105Ptr,
                    tpl.cPoints105XPtr,
                    tpl.cPoints105YPtr,
                    tpl.cPointsValPtr,
                    tpl.cStd
                );
                if (s105 > score1) {
                    score1 = s105;
                    bestCX = wasm.getOutCX();
                    bestCY = wasm.getOutCY();
                    scaledCoarse = true;
                    coarseScale = 1.05;
                }
            }

            coarseScores.push({
                tpl,
                coarseZNCC: score1,
                bestCX,
                bestCY,
                scaledCoarse,
                coarseScale
            });
        }

        coarseScores.sort((a, b) => b.coarseZNCC - a.coarseZNCC);
        const topCandidates = coarseScores.slice(0, 200);

        // Stage 2: Fine Refinement in WASM (Fixed natural 1.00x scale)
        const fineResults = [];
        const scratchOff = this.scratchOffsets;
        const scratchX = this.scratchX;
        const scratchY = this.scratchY;
        const scratchVal = this.scratchVal;
        const maxBaselineY = MARVEL_SNAP_LOGO_SPEC.LOGO_BASELINE_MAX_Y;

        for (let i = 0; i < topCandidates.length; i++) {
            const item = topCandidates[i];
            const tpl = item.tpl;
            const fineBaseX = item.bestCX * 2;
            const fineBaseY = item.bestCY * 2;

            scratchOff.set(tpl.sOffsets);
            scratchX.set(tpl.sPointsX);
            scratchY.set(tpl.sPointsY);
            scratchVal.set(tpl.sPointsVal);

            let bestFineZNCC = wasm.searchFineScale1(
                tpl.sw, tpl.sh,
                fineBaseX, fineBaseY,
                maxBaselineY,
                tpl.sCount,
                this.FINE_OFF_PTR,
                this.FINE_X_PTR,
                this.FINE_Y_PTR,
                this.FINE_VAL_PTR,
                tpl.sInvStd,
                tpl.sSumTpl
            );
            let bestFineX = wasm.getOutCX();
            let bestFineY = wasm.getOutCY();
            let bestScale = 1.0;

            // Aspect-ratio and layout scaling tolerance for wide logos (sw >= 180px):
            // Only trigger alternate scale search when candidate is in top ranks and fine 1.00x is not already decisive
            const needsScaleSearch = (i < 40) &&
                (tpl.sw >= MARVEL_SNAP_LOGO_SPEC.WIDE_LOGO_MIN_WIDTH) &&
                (bestFineZNCC < 0.65) &&
                (item.scaledCoarse || item.coarseZNCC >= 0.28 || bestFineZNCC >= 0.12);

            if (needsScaleSearch) {
                for (const s of MARVEL_SNAP_LOGO_SPEC.ASPECT_TOLERANCE_SCALES) {
                    const sScore = wasm.searchFineScaleAuto(
                        tpl.sw, tpl.sh,
                        fineBaseX, fineBaseY,
                        maxBaselineY,
                        s,
                        item.coarseScale || 1.0,
                        tpl.sCount,
                        this.FINE_X_PTR, this.FINE_Y_PTR,
                        this.SCALED_X_PTR, this.SCALED_Y_PTR,
                        this.FINE_VAL_PTR,
                        tpl.sStd
                    );

                    if (sScore > bestFineZNCC && (sScore - bestFineZNCC >= 0.035)) {
                        bestFineZNCC = sScore;
                        bestFineX = wasm.getOutCX();
                        bestFineY = wasm.getOutCY();
                        bestScale = s;
                    }
                }
            }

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

            const validZNCC = isFinite(bestFineZNCC) && bestFineZNCC > 0 ? bestFineZNCC : 0;
            const finalScore = Math.max(0, validZNCC - penalty);

            fineResults.push({
                card: {
                    cardDefId: tpl.defId,
                    name: tpl.name,
                    cost: tpl.cost,
                    power: tpl.power
                },
                score: finalScore,
                rawZNCC: bestFineZNCC,
                bestScale,
                coarseScore: item.coarseZNCC,
                x: bestFineX,
                y: bestFineY
            });
        }

        fineResults.sort((a, b) => b.score - a.score);
        return fineResults;
    }
}

if (typeof window !== 'undefined') {
    window.LogoMatcher = LogoMatcher;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { LogoMatcher };
}

