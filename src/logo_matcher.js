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
const getTemplateUtils = () => {
    if (typeof TemplateUtils !== 'undefined') return TemplateUtils;
    if (typeof self !== 'undefined' && self.TemplateUtils) return self.TemplateUtils;
    if (typeof window !== 'undefined' && window.TemplateUtils) return window.TemplateUtils;
    if (typeof require !== 'undefined') {
        try { return require('./template_utils.js'); } catch (_) {}
    }
    return null;
};

const getBadgeDigitReader = () => {
    if (typeof BadgeDigitReader !== 'undefined') return BadgeDigitReader;
    if (typeof self !== 'undefined' && self.BadgeDigitReader) return self.BadgeDigitReader;
    if (typeof window !== 'undefined' && window.BadgeDigitReader) return window.BadgeDigitReader;
    if (typeof require !== 'undefined') {
        try { return require('./badge_digit_reader.js').BadgeDigitReader; } catch (_) {}
    }
    return null;
};

const MARVEL_SNAP_LOGO_SPEC = {
    // Canonical normalized card canvas (5:7 aspect ratio)
    CANVAS_WIDTH: 240,
    CANVAS_HEIGHT: 336,
    LOGO_BASELINE_MAX_Y: 350,            // Hard lower bound during fine search
    WIDE_LOGO_MIN_WIDTH: 150,            // Logos >= 150px wide get aspect-scale tolerance
    ASPECT_TOLERANCE_SCALES: [0.90, 0.925, 0.95, 1.03, 1.06],

    // Stage 1 coarse search window (at 1/2 resolution: 120x168)
    COARSE_EXPECTED_BASELINE_Y: 156,     // Expected logo bottom in half-res card space
    COARSE_MIN_Y: 50,                    // Never search inside the top Cost/Power badge strip
    COARSE_SEARCH_UP_PX: 36,             // Search up to 36 half-res px above expected baseline
    COARSE_SEARCH_DOWN_PX: 24,           // Search up to 24 half-res px below expected baseline
    COARSE_MIN_DET_STD: 10,              // Minimum detrended template contrast to run det channel

    // Stage 2 two-tier fine candidate budgets and early-exit thresholds
    TIER1_RAW_CANDIDATES: 25,
    TIER1_DET_CANDIDATES: 20,
    TIER2_RAW_CANDIDATES: 120,
    TIER2_DET_CANDIDATES: 80,
    EARLY_EXIT_MIN_SCORE: 0.52,          // Confident winner score to skip Tier 2
    EARLY_EXIT_MIN_MARGIN: 0.12,         // Required lead over #2 candidate to skip Tier 2
    // Badge digit pre-filter early-exit thresholds (WASM CPU fast-path)
    FASTPATH_COST_POWER_MIN_SCORE: 0.56,
    FASTPATH_COST_POWER_SINGLE_MIN: 0.54,
    FASTPATH_COST_MIN_SCORE: 0.54,
    FASTPATH_MIN_MARGIN: 0.10,
    SCALE_SEARCH_MIN_GAIN: 0.035,        // Non-1.0x scale must beat 1.0x by >= 0.035 to avoid noise overfitting
    SCALE_SEARCH_SKIP_FINE_SCORE: 0.72,  // Already-strong 1.0x fine score skips extra aspect scales
    SCALE_SEARCH_SKIP_BEST_SCORE: 0.58,  // Once a card has a strong leader, skip aspect scales on weak candidates

    // Layout prior penalties (penalize matches that drift out of the title banner zone)
    BASELINE_MIN_Y: 250,                 // Logos above y=250 are usually character artwork false positives
    BASELINE_MAX_Y: 345,                 // Logos past y=345 spill off the bottom edge of the card
    BASELINE_PENALTY_PER_PX: 0.010,
    CENTER_MAX_DX: 18,                   // Card titles are centered; penalize horizontal drift > 18px
    CENTER_PENALTY_PER_PX: 0.005,

    // Stage 3 rescue pass (only runs on rare uncertain slots)
    RESCUE_TRIGGER_SCORE: 0.46,          // Trigger deeper detrended + scaled coarse rescue below 46%
    RESCUE_DEEP_DET_END: 180,            // Deep detrended coarse ranks 80..180
    RESCUE_EXT_MIN_COARSE: 0.22,
    RESCUE_EXT_MAX_WIDTH: 215,           // Narrower logos that web trackers sometimes upscale +8..25%
    RESCUE_EXT_COARSE_SCALES: [1.08, 1.22],
    RESCUE_EXT_TOP_K: 30,
};

function computeLayoutPenalty(tplWidth, tplHeight, bestFineX, bestFineY, bestScale, canvasWidth) {
    const actualBaseline = bestFineY + Math.round(tplHeight * bestScale);
    let penalty = 0;
    if (actualBaseline < MARVEL_SNAP_LOGO_SPEC.BASELINE_MIN_Y) {
        penalty += (MARVEL_SNAP_LOGO_SPEC.BASELINE_MIN_Y - actualBaseline) * MARVEL_SNAP_LOGO_SPEC.BASELINE_PENALTY_PER_PX;
    } else if (actualBaseline > MARVEL_SNAP_LOGO_SPEC.BASELINE_MAX_Y) {
        penalty += (actualBaseline - MARVEL_SNAP_LOGO_SPEC.BASELINE_MAX_Y) * MARVEL_SNAP_LOGO_SPEC.BASELINE_PENALTY_PER_PX;
    }

    const expBaseX = Math.round((canvasWidth - tplWidth * bestScale) / 2);
    const dx = Math.abs(bestFineX - expBaseX);
    if (dx > MARVEL_SNAP_LOGO_SPEC.CENTER_MAX_DX) {
        penalty += (dx - MARVEL_SNAP_LOGO_SPEC.CENTER_MAX_DX) * MARVEL_SNAP_LOGO_SPEC.CENTER_PENALTY_PER_PX;
    }
    return penalty;
}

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

            const utils = getTemplateUtils();
            const maskBuf = utils.decodeBase64Bytes(entry.mask);
            const grayBuf = utils.decodeBase64Bytes(entry.gray);
            const sGray = new Int8Array(grayBuf.buffer, grayBuf.byteOffset, grayBuf.length);

            const coarse = utils.buildCoarseTemplate(sw, sh, maskBuf, sGray);
            if (!coarse) continue;

            // Store compact compressed mask + int8 gray (~18 KB/card) and unpack fine points lazily in Stage 2
            this.templates.push({
                defId: cardId,
                name: entry.name || cardId,
                cost: entry.cost !== undefined ? entry.cost : 0,
                power: entry.power !== undefined ? entry.power : 0,
                sw, sh,
                maskBuf,
                sGray,
                ...coarse
            });
        }

        this.isReady = true;
        this.templateByDefId = new Map();
        this.templatesByCost = new Map();
        this.templatesByCostPower = new Map();
        for (const tpl of this.templates) {
            this.templateByDefId.set(tpl.defId, tpl);
            if (!this.templatesByCost.has(tpl.cost)) this.templatesByCost.set(tpl.cost, []);
            this.templatesByCost.get(tpl.cost).push(tpl);
            const cpKey = `${tpl.cost}_${tpl.power}`;
            if (!this.templatesByCostPower.has(cpKey)) this.templatesByCostPower.set(cpKey, []);
            this.templatesByCostPower.get(cpKey).push(tpl);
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

        let rawCoarseScores = [];
        let detCoarseScores = [];
        let detDownGray = null;
        const isGpuPrecomputed = Boolean(precomputedCoarse && precomputedCoarse.rawCoarseScores && precomputedCoarse.detCoarseScores);

        if (isGpuPrecomputed) {
            // Stage 1 already computed on GPU via WebGPUCoarseMatcher — hydrate template refs in O(N)
            for (const item of precomputedCoarse.rawCoarseScores) {
                const tpl = this.templateByDefId.get(item.defId);
                if (tpl) {
                    rawCoarseScores.push({
                        tpl, coarseZNCC: item.coarseZNCC, bestCX: item.bestCX, bestCY: item.bestCY,
                        scaledCoarse: item.scaledCoarse, coarseScale: item.coarseScale, channel: 'raw'
                    });
                }
            }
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
            this.wasmDownGray.set(rawDownGray);
        }

        const seenCoarseDefs = new Set();
        const runCoarseSubset = (templateSubset) => {
            const batchRaw = [];
            const batchDet = [];
            for (let i = 0; i < templateSubset.length; i++) {
                const tpl = templateSubset[i];
                if (seenCoarseDefs.has(tpl.defId)) continue;
                seenCoarseDefs.add(tpl.defId);

                const cw = tpl.cw, ch = tpl.ch;
                const expCY = Math.round(MARVEL_SNAP_LOGO_SPEC.COARSE_EXPECTED_BASELINE_Y - ch);
                const minCY = Math.max(MARVEL_SNAP_LOGO_SPEC.COARSE_MIN_Y, expCY - MARVEL_SNAP_LOGO_SPEC.COARSE_SEARCH_UP_PX);
                const maxCY = Math.min(dH - Math.round(ch * 0.85), expCY + MARVEL_SNAP_LOGO_SPEC.COARSE_SEARCH_DOWN_PX);
                const baseX1 = Math.round((dW - cw) / 2);
                const hasDet = tpl.cDetStd >= MARVEL_SNAP_LOGO_SPEC.COARSE_MIN_DET_STD;

                const rScore = wasm.searchCoarseDual(
                    cw, ch, minCY, maxCY, baseX1,
                    tpl.cCount,
                    tpl.cOffsetsPtr, tpl.cPointsXPtr, tpl.cPointsYPtr,
                    tpl.cDualPointsValPtr, tpl.cPointsValPtr, tpl.cDetPointsValPtr,
                    tpl.cStd, hasDet ? tpl.cDetStd : 0.0
                );
                const rItem = { tpl, coarseZNCC: rScore, bestCX: wasm.getOutCX(), bestCY: wasm.getOutCY(), scaledCoarse: false, coarseScale: 1.0, channel: 'raw' };
                rawCoarseScores.push(rItem);
                batchRaw.push(rItem);

                if (hasDet) {
                    const dItem = { tpl, coarseZNCC: wasm.getOutZNCC2(), bestCX: wasm.getOutCX2(), bestCY: wasm.getOutCY2(), scaledCoarse: false, coarseScale: 1.0, channel: 'det' };
                    detCoarseScores.push(dItem);
                    batchDet.push(dItem);
                }
            }
            return { batchRaw, batchDet };
        };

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

        const utils = getTemplateUtils();
        const fineScratch = { scratchX, scratchY, scratchOff, scratchRawVal, scratchDetVal, scratchRowSum, scratchRowCnt };
        const unpackFine = (tpl) => utils.unpackFineTemplate(tpl.sw, tpl.sh, tpl.maskBuf, tpl.sGray, fineScratch);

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

        let bestOverallScore = 0;
        let secondOverallScore = 0;
        let bestOverallDefId = null;

        const runFineBatch = (candidates) => {
            for (let i = 0; i < candidates.length; i++) {
                const item = candidates[i];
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

                const rankInChannel = item.rankInChannel;
                const needsScaleSearch = (tpl.sw >= MARVEL_SNAP_LOGO_SPEC.WIDE_LOGO_MIN_WIDTH) &&
                    (bestFineZNCC < MARVEL_SNAP_LOGO_SPEC.SCALE_SEARCH_SKIP_FINE_SCORE) &&
                    (bestOverallScore < MARVEL_SNAP_LOGO_SPEC.SCALE_SEARCH_SKIP_BEST_SCORE || bestFineZNCC >= 0.35) &&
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

                        if (sScore > bestFineZNCC && (sScore - base100ZNCC >= MARVEL_SNAP_LOGO_SPEC.SCALE_SEARCH_MIN_GAIN)) {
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
                const penalty = computeLayoutPenalty(tpl.sw, tpl.sh, bestFineX, bestFineY, bestScale, cW);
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
                    if (finalScore > bestOverallScore) {
                        if (bestOverallDefId && bestOverallDefId !== tpl.defId) {
                            secondOverallScore = bestOverallScore;
                        }
                        bestOverallScore = finalScore;
                        bestOverallDefId = tpl.defId;
                    } else if (tpl.defId !== bestOverallDefId && finalScore > secondOverallScore) {
                        secondOverallScore = finalScore;
                    }
                }
            }
        };

        const mergeAndRefine = (rawList, detList, maxRaw, maxDet) => {
            rawList.sort((a, b) => b.coarseZNCC - a.coarseZNCC);
            detList.sort((a, b) => b.coarseZNCC - a.coarseZNCC);
            const topRaw = rawList.slice(0, maxRaw);
            const topDet = detList.slice(0, maxDet);
            const rawByDef = new Map();
            const tier1 = [];
            const tier2 = [];

            for (let r = 0; r < topRaw.length; r++) {
                const item = topRaw[r];
                item.rankInChannel = r;
                rawByDef.set(item.tpl.defId, item);
                if (r < MARVEL_SNAP_LOGO_SPEC.TIER1_RAW_CANDIDATES) tier1.push(item);
                else tier2.push(item);
            }
            for (let d = 0; d < topDet.length; d++) {
                const item = topDet[d];
                item.rankInChannel = d;
                const existing = rawByDef.get(item.tpl.defId);
                const include = !existing ||
                    Math.abs(existing.bestCX - item.bestCX) > 3 ||
                    Math.abs(existing.bestCY - item.bestCY) > 3 ||
                    existing.coarseScale !== item.coarseScale;
                if (!include) continue;
                if (d < MARVEL_SNAP_LOGO_SPEC.TIER1_DET_CANDIDATES) tier1.push(item);
                else tier2.push(item);
            }

            runFineBatch(tier1);
            if (tier2.length > 0 && !(bestOverallScore >= MARVEL_SNAP_LOGO_SPEC.EARLY_EXIT_MIN_SCORE && (bestOverallScore - secondOverallScore) >= MARVEL_SNAP_LOGO_SPEC.EARLY_EXIT_MIN_MARGIN)) {
                runFineBatch(tier2);
            }
        };

        const runScaledCoarseSubset = (templateSubset) => {
            if (!detDownGray) return { batchRaw: [], batchDet: [] };
            const batchRaw = [];
            const batchDet = [];
            for (let i = 0; i < templateSubset.length; i++) {
                const tpl = templateSubset[i];
                const hasDet = tpl.cDetStd >= MARVEL_SNAP_LOGO_SPEC.COARSE_MIN_DET_STD;
                for (const [scale, cw, ch, offPtr, xPtr, yPtr] of [
                    [0.95, tpl.cw095, tpl.ch095, tpl.cOffsets095Ptr, tpl.cPoints095XPtr, tpl.cPoints095YPtr],
                    [1.05, tpl.cw105, tpl.ch105, tpl.cOffsets105Ptr, tpl.cPoints105XPtr, tpl.cPoints105YPtr],
                ]) {
                    if (!offPtr) continue;
                    const expCY = Math.round(MARVEL_SNAP_LOGO_SPEC.COARSE_EXPECTED_BASELINE_Y - ch);
                    const minCY = Math.max(45, expCY - MARVEL_SNAP_LOGO_SPEC.COARSE_SEARCH_UP_PX);
                    const maxCY = Math.min(dH - Math.round(ch * 0.85), expCY + MARVEL_SNAP_LOGO_SPEC.COARSE_SEARCH_DOWN_PX);
                    const baseX = Math.round((dW - cw) / 2);
                    const rScore = wasm.searchCoarseDual(
                        cw, ch, minCY, maxCY, baseX, tpl.cCount,
                        offPtr, xPtr, yPtr,
                        tpl.cDualPointsValPtr, tpl.cPointsValPtr, tpl.cDetPointsValPtr,
                        tpl.cStd, hasDet ? tpl.cDetStd : 0.0
                    );
                    if (rScore >= MARVEL_SNAP_LOGO_SPEC.RESCUE_EXT_MIN_COARSE) {
                        batchRaw.push({ tpl, coarseZNCC: rScore, bestCX: wasm.getOutCX(), bestCY: wasm.getOutCY(), scaledCoarse: true, coarseScale: scale, channel: 'raw' });
                    }
                    const dScore = wasm.getOutZNCC2();
                    if (hasDet && dScore >= MARVEL_SNAP_LOGO_SPEC.RESCUE_EXT_MIN_COARSE) {
                        batchDet.push({ tpl, coarseZNCC: dScore, bestCX: wasm.getOutCX2(), bestCY: wasm.getOutCY2(), scaledCoarse: true, coarseScale: scale, channel: 'det' });
                    }
                }
            }
            return { batchRaw, batchDet };
        };

        // WASM CPU Fast-Path: pre-filter by Cost+Power (~15 cards) -> Cost (~90 cards) -> full 532 fallback.
        // Zero work is duplicated across tiers because seenCoarseDefs skips already-evaluated templates.
        let fastPathMatched = false;
        if (!isGpuPrecomputed) {
            const digitReader = getBadgeDigitReader();
            if (digitReader) {
                const stats = digitReader.readCardStats(cImg, cW, cH);
                if (stats.cost !== null && stats.power !== null) {
                    const cpSubset = this.templatesByCostPower.get(`${stats.cost}_${stats.power}`);
                    if (cpSubset && cpSubset.length > 0) {
                        const { batchRaw, batchDet } = runCoarseSubset(cpSubset);
                        mergeAndRefine(batchRaw, batchDet, cpSubset.length, cpSubset.length);
                        const neededScore = cpSubset.length === 1
                            ? MARVEL_SNAP_LOGO_SPEC.FASTPATH_COST_POWER_SINGLE_MIN
                            : MARVEL_SNAP_LOGO_SPEC.FASTPATH_COST_POWER_MIN_SCORE;
                        const cpHit = () => bestOverallScore >= neededScore &&
                            (cpSubset.length === 1 || (bestOverallScore - secondOverallScore) >= MARVEL_SNAP_LOGO_SPEC.FASTPATH_MIN_MARGIN);
                        // If 1.0x missed on a slightly wide/narrow crop (e.g. PNG/tracker ±3-5% scale),
                        // check precomputed 0.95x/1.05x on just this tiny Cost+Power bucket (~10ms).
                        if (!cpHit()) {
                            const scaled = runScaledCoarseSubset(cpSubset);
                            if (scaled.batchRaw.length > 0 || scaled.batchDet.length > 0) {
                                mergeAndRefine(scaled.batchRaw, scaled.batchDet, scaled.batchRaw.length, scaled.batchDet.length);
                            }
                        }
                        if (cpHit()) {
                            fastPathMatched = true;
                        }
                    }
                }
                if (!fastPathMatched && stats.cost !== null) {
                    const costSubset = this.templatesByCost.get(stats.cost);
                    if (costSubset && costSubset.length > 0) {
                        const { batchRaw, batchDet } = runCoarseSubset(costSubset);
                        mergeAndRefine(batchRaw, batchDet, MARVEL_SNAP_LOGO_SPEC.TIER1_RAW_CANDIDATES, MARVEL_SNAP_LOGO_SPEC.TIER1_DET_CANDIDATES);
                        if (bestOverallScore >= MARVEL_SNAP_LOGO_SPEC.FASTPATH_COST_MIN_SCORE && (bestOverallScore - secondOverallScore) >= MARVEL_SNAP_LOGO_SPEC.FASTPATH_MIN_MARGIN) {
                            fastPathMatched = true;
                        }
                    }
                }
            }
        }

        if (!fastPathMatched) {
            if (!isGpuPrecomputed) {
                runCoarseSubset(this.templates);
            }
            mergeAndRefine(rawCoarseScores, detCoarseScores, MARVEL_SNAP_LOGO_SPEC.TIER2_RAW_CANDIDATES, MARVEL_SNAP_LOGO_SPEC.TIER2_DET_CANDIDATES);
        }

        const fineResults = Array.from(bestByDef.values());
        fineResults.sort((a, b) => b.score - a.score);

        // Stage 3: Adaptive Low-Confidence Rescue Pass (ZERO cost on confident cards >= 46%).
        // Only triggers on rare uncertain slots (< 46%) to recover:
        //   (a) low-contrast logos whose detrended coarse peak ranked past top-80 (e.g. Kraven on dark art)
        //   (b) wide logos shrunk/stretched to 0.95x / 1.05x (deferred from Stage 1)
        //   (c) narrower logos rendered +8..25% larger by web trackers (e.g. GalactusFirstSteps, Elektra)
        if (fineResults.length === 0 || fineResults[0].score < MARVEL_SNAP_LOGO_SPEC.RESCUE_TRIGGER_SCORE) {
            const recordCandidate = (tpl, bestFineX, bestFineY, bestScale, coarseScore, sCount) => {
                const { zRaw, zDet } = evalDualAt(sCount, bestFineX, bestFineY, bestScale);
                const dualZNCC = Math.sqrt(Math.max(0, zRaw) * Math.max(0, zDet));
                const penalty = computeLayoutPenalty(tpl.sw, tpl.sh, bestFineX, bestFineY, bestScale, cW);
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
            const deepDet = detCoarseScores.slice(MARVEL_SNAP_LOGO_SPEC.TIER2_DET_CANDIDATES, MARVEL_SNAP_LOGO_SPEC.RESCUE_DEEP_DET_END);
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
                if (tpl.cOffsets095Ptr) {
                    const expCY095 = Math.round(156 - tpl.ch095);
                    const minCY095 = Math.max(45, expCY095 - 36);
                    const maxCY095 = Math.min(dH - Math.round(tpl.ch095 * 0.85), expCY095 + 24);
                    const baseX095 = Math.round((dW - tpl.cw095) / 2);
                    const sc095 = wasm.searchCoarse(
                        tpl.cw095, tpl.ch095, minCY095, maxCY095, baseX095,
                        tpl.cCount, tpl.cOffsets095Ptr, tpl.cPoints095XPtr, tpl.cPoints095YPtr,
                        tpl.cDetPointsValPtr, tpl.cDetStd
                    );
                    if (sc095 >= 0.22) {
                        extCoarse.push({ tpl, coarseZNCC: sc095, bestCX: wasm.getOutCX(), bestCY: wasm.getOutCY(), coarseScale: 0.95 });
                    }
                }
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
                const fineScales = item.coarseScale < 0.98
                    ? [0.90, 0.95, 1.00]
                    : (item.coarseScale <= 1.06
                        ? [1.03, 1.06]
                        : (item.coarseScale < 1.15 ? [1.06, 1.08, 1.10] : [1.18, 1.22, 1.25]));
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

