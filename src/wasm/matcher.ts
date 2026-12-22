// WebAssembly SIMD ZNCC Matcher for Marvel Snap
// Memory Map:
// 0      .. 80639:  downGray     (120x168 f32 = 80,640 bytes)
// 81920  .. 243199: downGrayDual (120x168x2 f32 = 161,280 bytes, interleaved [raw, det])
// 245760 .. 568319: cardGray     (240x336 f32 = 322,560 bytes)
// 573440 ..       : Dynamic heap for template point arrays & fine scratch buffers

const DOWN_GRAY_OFFSET: usize = 0;
const DOWN_DUAL_OFFSET: usize = 81920;
const CARD_GRAY_OFFSET: usize = 245760;
const DYNAMIC_HEAP_OFFSET: usize = 573440;

export function getDownGrayPtr(): usize { return DOWN_GRAY_OFFSET; }
export function getDownDualPtr(): usize { return DOWN_DUAL_OFFSET; }
export function getCardGrayPtr(): usize { return CARD_GRAY_OFFSET; }
export function getDynamicHeapPtr(): usize { return DYNAMIC_HEAP_OFFSET; }

// Result registers (primary / Raw)
let outZNCC: f32 = -1.0;
let outCX: i32 = 0;
let outCY: i32 = 0;
let outScale: f32 = 1.0;

// Secondary result registers (Detrended channel from fused searchCoarseDual)
let outZNCC2: f32 = -1.0;
let outCX2: i32 = 0;
let outCY2: i32 = 0;

export function getOutZNCC(): f32 { return outZNCC; }
export function getOutCX(): i32 { return outCX; }
export function getOutCY(): i32 { return outCY; }
export function getOutScale(): f32 { return outScale; }

export function getOutZNCC2(): f32 { return outZNCC2; }
export function getOutCX2(): i32 { return outCX2; }
export function getOutCY2(): i32 { return outCY2; }

@inline
function hsum4(v: v128): f32 {
    return f32x4.extract_lane(v, 0) + f32x4.extract_lane(v, 1) +
           f32x4.extract_lane(v, 2) + f32x4.extract_lane(v, 3);
}

// Helper: single-channel coarse evaluation from DOWN_GRAY_OFFSET using u16 offsets + v128 SIMD
@inline
function evalCoarseSingleAt(
    cx: i32,
    cy: i32,
    cw: i32,
    ch: i32,
    cCount: i32,
    cCount4: i32,
    invCount: f32,
    minOverlap: f32,
    cOffsetsPtr: usize,
    cPointsXPtr: usize,
    cPointsYPtr: usize,
    cPointsValPtr: usize,
    invCStd: f32
): f32 {
    const dW: i32 = 120;
    const dH: i32 = 168;
    const baseIdx = cy * dW + cx;

    if (cy >= 0 && cy + ch < dH && cx >= 0 && cx + cw < dW) {
        let sumVec = f32x4.splat(0.0);
        let sumSqVec = f32x4.splat(0.0);
        let dotVec = f32x4.splat(0.0);

        for (let p = 0; p < cCount4; p += 4) {
            const offPtr = cOffsetsPtr + (p << 1);
            const i0 = baseIdx + <i32>load<u16>(offPtr);
            const i1 = baseIdx + <i32>load<u16>(offPtr + 2);
            const i2 = baseIdx + <i32>load<u16>(offPtr + 4);
            const i3 = baseIdx + <i32>load<u16>(offPtr + 6);

            let vVec = v128.load32_zero(DOWN_GRAY_OFFSET + (i0 << 2));
            vVec = v128.load32_lane(DOWN_GRAY_OFFSET + (i1 << 2), vVec, 1);
            vVec = v128.load32_lane(DOWN_GRAY_OFFSET + (i2 << 2), vVec, 2);
            vVec = v128.load32_lane(DOWN_GRAY_OFFSET + (i3 << 2), vVec, 3);

            const tVec = v128.load(cPointsValPtr + (p << 2));
            sumVec = f32x4.add(sumVec, vVec);
            sumSqVec = f32x4.add(sumSqVec, f32x4.mul(vVec, vVec));
            dotVec = f32x4.add(dotVec, f32x4.mul(tVec, vVec));
        }

        let sum = hsum4(sumVec);
        let sumSq = hsum4(sumSqVec);
        let dotRaw = hsum4(dotVec);

        for (let p = cCount4; p < cCount; p++) {
            const off = <i32>load<u16>(cOffsetsPtr + (p << 1));
            const v = load<f32>(DOWN_GRAY_OFFSET + ((baseIdx + off) << 2));
            const t = load<f32>(cPointsValPtr + (p << 2));
            sum += v;
            sumSq += v * v;
            dotRaw += t * v;
        }

        if (dotRaw <= 0.0) return -1.0;
        const iStd = sumSq - (sum * sum) * invCount;
        if (iStd < 25.0) return -1.0;
        return (dotRaw * invCStd) / Mathf.sqrt(iStd);
    } else {
        let sum: f32 = 0.0;
        let sumSq: f32 = 0.0;
        let dotRaw: f32 = 0.0;
        let sumTpl: f32 = 0.0;
        let sumTplSq: f32 = 0.0;
        let overlap: f32 = 0.0;

        for (let p = 0; p < cCount; p++) {
            const px = cx + <i32>load<i16>(cPointsXPtr + (p << 1));
            const py = cy + <i32>load<i16>(cPointsYPtr + (p << 1));
            if (px >= 0 && px < dW && py >= 0 && py < dH) {
                const off = <i32>load<u16>(cOffsetsPtr + (p << 1));
                const v = load<f32>(DOWN_GRAY_OFFSET + ((baseIdx + off) << 2));
                const t = load<f32>(cPointsValPtr + (p << 2));
                sum += v;
                sumSq += v * v;
                dotRaw += t * v;
                sumTpl += t;
                sumTplSq += t * t;
                overlap += 1.0;
            }
        }
        if (overlap < minOverlap) return -1.0;
        const invOv: f32 = 1.0 / overlap;
        const dot = dotRaw - (sum * invOv) * sumTpl;
        if (dot <= 0.0) return -1.0;
        const iStd = sumSq - (sum * sum) * invOv;
        if (iStd < 25.0) return -1.0;
        const tVar = sumTplSq - (sumTpl * sumTpl) * invOv;
        if (tVar < 25.0) return -1.0;
        return dot / Mathf.sqrt(tVar * iStd);
    }
}

// 1A. Stage 1 Single-Channel Coarse Grid Search (u16 offsets + v128 SIMD + 1px peak refinement)
export function searchCoarse(
    cw: i32,
    ch: i32,
    minCY: i32,
    maxCY: i32,
    baseX1: i32,
    cCount: i32,
    cOffsetsPtr: usize,
    cPointsXPtr: usize,
    cPointsYPtr: usize,
    cPointsValPtr: usize,
    cStd: f32
): f32 {
    const cCount4: i32 = cCount & ~3;
    const invCount: f32 = 1.0 / <f32>cCount;
    const minOverlap: f32 = <f32>cCount * 0.78;
    const invCStd: f32 = cStd > 1e-6 ? (1.0 / cStd) : 0.0;

    let bestZNCC: f32 = -1.0;
    let bestCX: i32 = baseX1;
    let bestCY: i32 = minCY;

    for (let cy = minCY; cy <= maxCY; cy += 2) {
        for (let cx = baseX1 - 8; cx <= baseX1 + 8; cx += 2) {
            const zncc = evalCoarseSingleAt(
                cx, cy, cw, ch, cCount, cCount4, invCount, minOverlap,
                cOffsetsPtr, cPointsXPtr, cPointsYPtr, cPointsValPtr, invCStd
            );
            if (zncc > bestZNCC) {
                bestZNCC = zncc;
                bestCX = cx;
                bestCY = cy;
            }
        }
    }

    if (bestZNCC > 0.20) {
        const anchorCX = bestCX;
        const anchorCY = bestCY;
        for (let dcy = -1; dcy <= 1; dcy++) {
            const cy = anchorCY + dcy;
            if (cy < minCY || cy > maxCY) continue;
            for (let dcx = -1; dcx <= 1; dcx++) {
                if (dcx == 0 && dcy == 0) continue;
                const cx = anchorCX + dcx;
                if (cx < baseX1 - 8 || cx > baseX1 + 8) continue;
                const zncc = evalCoarseSingleAt(
                    cx, cy, cw, ch, cCount, cCount4, invCount, minOverlap,
                    cOffsetsPtr, cPointsXPtr, cPointsYPtr, cPointsValPtr, invCStd
                );
                if (zncc > bestZNCC) {
                    bestZNCC = zncc;
                    bestCX = cx;
                    bestCY = cy;
                }
            }
        }
    }

    outZNCC = bestZNCC;
    outCX = bestCX;
    outCY = bestCY;
    return bestZNCC;
}

// Helper: single-channel coarse refinement reading directly from interleaved DOWN_DUAL_OFFSET
// byteShift = 0 for Raw, 4 for Detrended
@inline
function evalCoarseFromDualAt(
    cx: i32,
    cy: i32,
    cw: i32,
    ch: i32,
    cCount: i32,
    cCount4: i32,
    invCount: f32,
    minOverlap: f32,
    cOffsetsPtr: usize,
    cPointsXPtr: usize,
    cPointsYPtr: usize,
    cPointsValPtr: usize,
    invCStd: f32,
    byteShift: usize
): f32 {
    const dW: i32 = 120;
    const dH: i32 = 168;
    const baseIdx = cy * dW + cx;
    const imgBase = DOWN_DUAL_OFFSET + byteShift;

    if (cy >= 0 && cy + ch < dH && cx >= 0 && cx + cw < dW) {
        let sumVec = f32x4.splat(0.0);
        let sumSqVec = f32x4.splat(0.0);
        let dotVec = f32x4.splat(0.0);

        for (let p = 0; p < cCount4; p += 4) {
            const offPtr = cOffsetsPtr + (p << 1);
            const i0 = baseIdx + <i32>load<u16>(offPtr);
            const i1 = baseIdx + <i32>load<u16>(offPtr + 2);
            const i2 = baseIdx + <i32>load<u16>(offPtr + 4);
            const i3 = baseIdx + <i32>load<u16>(offPtr + 6);

            let vVec = v128.load32_zero(imgBase + (i0 << 3));
            vVec = v128.load32_lane(imgBase + (i1 << 3), vVec, 1);
            vVec = v128.load32_lane(imgBase + (i2 << 3), vVec, 2);
            vVec = v128.load32_lane(imgBase + (i3 << 3), vVec, 3);

            const tVec = v128.load(cPointsValPtr + (p << 2));
            sumVec = f32x4.add(sumVec, vVec);
            sumSqVec = f32x4.add(sumSqVec, f32x4.mul(vVec, vVec));
            dotVec = f32x4.add(dotVec, f32x4.mul(tVec, vVec));
        }

        let sum = hsum4(sumVec);
        let sumSq = hsum4(sumSqVec);
        let dotRaw = hsum4(dotVec);

        for (let p = cCount4; p < cCount; p++) {
            const off = <i32>load<u16>(cOffsetsPtr + (p << 1));
            const v = load<f32>(imgBase + ((baseIdx + off) << 3));
            const t = load<f32>(cPointsValPtr + (p << 2));
            sum += v;
            sumSq += v * v;
            dotRaw += t * v;
        }

        if (dotRaw <= 0.0) return -1.0;
        const iStd = sumSq - (sum * sum) * invCount;
        if (iStd < 25.0) return -1.0;
        return (dotRaw * invCStd) / Mathf.sqrt(iStd);
    } else {
        let sum: f32 = 0.0;
        let sumSq: f32 = 0.0;
        let dotRaw: f32 = 0.0;
        let sumTpl: f32 = 0.0;
        let sumTplSq: f32 = 0.0;
        let overlap: f32 = 0.0;

        for (let p = 0; p < cCount; p++) {
            const px = cx + <i32>load<i16>(cPointsXPtr + (p << 1));
            const py = cy + <i32>load<i16>(cPointsYPtr + (p << 1));
            if (px >= 0 && px < dW && py >= 0 && py < dH) {
                const off = <i32>load<u16>(cOffsetsPtr + (p << 1));
                const v = load<f32>(imgBase + ((baseIdx + off) << 3));
                const t = load<f32>(cPointsValPtr + (p << 2));
                sum += v;
                sumSq += v * v;
                dotRaw += t * v;
                sumTpl += t;
                sumTplSq += t * t;
                overlap += 1.0;
            }
        }
        if (overlap < minOverlap) return -1.0;
        const invOv: f32 = 1.0 / overlap;
        const dot = dotRaw - (sum * invOv) * sumTpl;
        if (dot <= 0.0) return -1.0;
        const iStd = sumSq - (sum * sum) * invOv;
        if (iStd < 25.0) return -1.0;
        const tVar = sumTplSq - (sumTpl * sumTpl) * invOv;
        if (tVar < 25.0) return -1.0;
        return dot / Mathf.sqrt(tVar * iStd);
    }
}

// 1B. Stage 1 Fused Dual-Channel Coarse Search (Raw + Row-Detrended in a single SIMD pass)
export function searchCoarseDual(
    cw: i32,
    ch: i32,
    minCY: i32,
    maxCY: i32,
    baseX1: i32,
    cCount: i32,
    cOffsetsPtr: usize,
    cPointsXPtr: usize,
    cPointsYPtr: usize,
    cDualValPtr: usize,
    cRawValPtr: usize,
    cDetValPtr: usize,
    cRawStd: f32,
    cDetStd: f32
): f32 {
    const dW: i32 = 120;
    const dH: i32 = 168;
    const cCount2: i32 = cCount & ~1;
    const cCount4: i32 = cCount & ~3;
    const invCount: f32 = 1.0 / <f32>cCount;
    const minOverlap: f32 = <f32>cCount * 0.78;
    const invStdR: f32 = cRawStd > 1e-6 ? (1.0 / cRawStd) : 0.0;
    const invStdD: f32 = cDetStd >= 10.0 ? (1.0 / cDetStd) : 0.0;

    let bestR: f32 = -1.0;
    let bestCXR: i32 = baseX1;
    let bestCYR: i32 = minCY;

    let bestD: f32 = -1.0;
    let bestCXD: i32 = baseX1;
    let bestCYD: i32 = minCY;

    for (let cy = minCY; cy <= maxCY; cy += 2) {
        const cyInside = (cy >= 0 && cy + ch < dH);
        const rowOffset = cy * dW;
        for (let cx = baseX1 - 8; cx <= baseX1 + 8; cx += 2) {
            const baseIdx = rowOffset + cx;

            if (cyInside && cx >= 0 && cx + cw < dW) {
                let sumVec = f32x4.splat(0.0);
                let sumSqVec = f32x4.splat(0.0);
                let dotVec = f32x4.splat(0.0);

                for (let p = 0; p < cCount2; p += 2) {
                    const offPtr = cOffsetsPtr + (p << 1);
                    const i0 = baseIdx + <i32>load<u16>(offPtr);
                    const i1 = baseIdx + <i32>load<u16>(offPtr + 2);

                    let vVec = v128.load64_zero(DOWN_DUAL_OFFSET + (i0 << 3));
                    vVec = v128.load64_lane(DOWN_DUAL_OFFSET + (i1 << 3), vVec, 1);

                    const tVec = v128.load(cDualValPtr + (p << 3));
                    sumVec = f32x4.add(sumVec, vVec);
                    sumSqVec = f32x4.add(sumSqVec, f32x4.mul(vVec, vVec));
                    dotVec = f32x4.add(dotVec, f32x4.mul(tVec, vVec));
                }

                let sumR = f32x4.extract_lane(sumVec, 0) + f32x4.extract_lane(sumVec, 2);
                let sumD = f32x4.extract_lane(sumVec, 1) + f32x4.extract_lane(sumVec, 3);
                let sumSqR = f32x4.extract_lane(sumSqVec, 0) + f32x4.extract_lane(sumSqVec, 2);
                let sumSqD = f32x4.extract_lane(sumSqVec, 1) + f32x4.extract_lane(sumSqVec, 3);
                let dotR = f32x4.extract_lane(dotVec, 0) + f32x4.extract_lane(dotVec, 2);
                let dotD = f32x4.extract_lane(dotVec, 1) + f32x4.extract_lane(dotVec, 3);

                if (cCount2 < cCount) {
                    const idx = baseIdx + <i32>load<u16>(cOffsetsPtr + (cCount2 << 1));
                    const vr = load<f32>(DOWN_DUAL_OFFSET + (idx << 3));
                    const vd = load<f32>(DOWN_DUAL_OFFSET + (idx << 3) + 4);
                    const tr = load<f32>(cDualValPtr + (cCount2 << 3));
                    const td = load<f32>(cDualValPtr + (cCount2 << 3) + 4);
                    sumR += vr; sumSqR += vr * vr; dotR += tr * vr;
                    sumD += vd; sumSqD += vd * vd; dotD += td * vd;
                }

                if (dotR > 0.0) {
                    const iStdR = sumSqR - (sumR * sumR) * invCount;
                    if (iStdR >= 25.0) {
                        const zR = (dotR * invStdR) / Mathf.sqrt(iStdR);
                        if (zR > bestR) {
                            bestR = zR;
                            bestCXR = cx;
                            bestCYR = cy;
                        }
                    }
                }
                if (invStdD > 0.0 && dotD > 0.0) {
                    const iStdD = sumSqD - (sumD * sumD) * invCount;
                    if (iStdD >= 25.0) {
                        const zD = (dotD * invStdD) / Mathf.sqrt(iStdD);
                        if (zD > bestD) {
                            bestD = zD;
                            bestCXD = cx;
                            bestCYD = cy;
                        }
                    }
                }
            } else {
                let sumR: f32 = 0.0, sumSqR: f32 = 0.0, dotRawR: f32 = 0.0, sumTplR: f32 = 0.0, sumTplSqR: f32 = 0.0;
                let sumD: f32 = 0.0, sumSqD: f32 = 0.0, dotRawD: f32 = 0.0, sumTplD: f32 = 0.0, sumTplSqD: f32 = 0.0;
                let overlap: f32 = 0.0;

                for (let p = 0; p < cCount; p++) {
                    const px = cx + <i32>load<i16>(cPointsXPtr + (p << 1));
                    const py = cy + <i32>load<i16>(cPointsYPtr + (p << 1));
                    if (px >= 0 && px < dW && py >= 0 && py < dH) {
                        const idx = baseIdx + <i32>load<u16>(cOffsetsPtr + (p << 1));
                        const vr = load<f32>(DOWN_DUAL_OFFSET + (idx << 3));
                        const vd = load<f32>(DOWN_DUAL_OFFSET + (idx << 3) + 4);
                        const tr = load<f32>(cDualValPtr + (p << 3));
                        const td = load<f32>(cDualValPtr + (p << 3) + 4);
                        sumR += vr; sumSqR += vr * vr; dotRawR += tr * vr; sumTplR += tr; sumTplSqR += tr * tr;
                        sumD += vd; sumSqD += vd * vd; dotRawD += td * vd; sumTplD += td; sumTplSqD += td * td;
                        overlap += 1.0;
                    }
                }
                if (overlap < minOverlap) continue;
                const invOv: f32 = 1.0 / overlap;

                const dotR = dotRawR - (sumR * invOv) * sumTplR;
                if (dotR > 0.0) {
                    const iStdR = sumSqR - (sumR * sumR) * invOv;
                    if (iStdR >= 25.0) {
                        const tVarR = sumTplSqR - (sumTplR * sumTplR) * invOv;
                        if (tVarR >= 25.0) {
                            const zR = dotR / Mathf.sqrt(tVarR * iStdR);
                            if (zR > bestR) {
                                bestR = zR;
                                bestCXR = cx;
                                bestCYR = cy;
                            }
                        }
                    }
                }

                if (invStdD > 0.0) {
                    const dotD = dotRawD - (sumD * invOv) * sumTplD;
                    if (dotD > 0.0) {
                        const iStdD = sumSqD - (sumD * sumD) * invOv;
                        if (iStdD >= 25.0) {
                            const tVarD = sumTplSqD - (sumTplD * sumTplD) * invOv;
                            if (tVarD >= 25.0) {
                                const zD = dotD / Mathf.sqrt(tVarD * iStdD);
                                if (zD > bestD) {
                                    bestD = zD;
                                    bestCXD = cx;
                                    bestCYD = cy;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Independent 1px local peak refinement for Raw channel
    if (bestR > 0.20) {
        const anchorCX = bestCXR;
        const anchorCY = bestCYR;
        for (let dcy = -1; dcy <= 1; dcy++) {
            const cy = anchorCY + dcy;
            if (cy < minCY || cy > maxCY) continue;
            for (let dcx = -1; dcx <= 1; dcx++) {
                if (dcx == 0 && dcy == 0) continue;
                const cx = anchorCX + dcx;
                if (cx < baseX1 - 8 || cx > baseX1 + 8) continue;
                const zncc = evalCoarseFromDualAt(
                    cx, cy, cw, ch, cCount, cCount4, invCount, minOverlap,
                    cOffsetsPtr, cPointsXPtr, cPointsYPtr, cRawValPtr, invStdR, 0
                );
                if (zncc > bestR) {
                    bestR = zncc;
                    bestCXR = cx;
                    bestCYR = cy;
                }
            }
        }
    }

    // Independent 1px local peak refinement for Detrended channel
    if (invStdD > 0.0 && bestD > 0.20) {
        const anchorCX = bestCXD;
        const anchorCY = bestCYD;
        for (let dcy = -1; dcy <= 1; dcy++) {
            const cy = anchorCY + dcy;
            if (cy < minCY || cy > maxCY) continue;
            for (let dcx = -1; dcx <= 1; dcx++) {
                if (dcx == 0 && dcy == 0) continue;
                const cx = anchorCX + dcx;
                if (cx < baseX1 - 8 || cx > baseX1 + 8) continue;
                const zncc = evalCoarseFromDualAt(
                    cx, cy, cw, ch, cCount, cCount4, invCount, minOverlap,
                    cOffsetsPtr, cPointsXPtr, cPointsYPtr, cDetValPtr, invStdD, 4
                );
                if (zncc > bestD) {
                    bestD = zncc;
                    bestCXD = cx;
                    bestCYD = cy;
                }
            }
        }
    }

    outZNCC = bestR;
    outCX = bestCXR;
    outCY = bestCYR;

    outZNCC2 = bestD;
    outCX2 = bestCXD;
    outCY2 = bestCYD;

    return bestR;
}

// Helper: evaluate full-resolution scale-1.0 ZNCC at a single (cx, cy) with v128 SIMD
@inline
function evalFineScale1At(
    cx: i32,
    cy: i32,
    sw: i32,
    sh: i32,
    sCount: i32,
    sCount4: i32,
    invCount: f32,
    minFineOverlap: f32,
    sOffsetsPtr: usize,
    sPointsXPtr: usize,
    sPointsYPtr: usize,
    sPointsValPtr: usize,
    sInvStd: f32,
    sSumTpl: f32
): f32 {
    const cW: i32 = 240;
    const cH: i32 = 336;

    if (cy >= 0 && cy + sh < cH && cx >= 0 && cx + sw < cW) {
        const baseIdx = cy * cW + cx;
        let sumVec = f32x4.splat(0.0);
        let sumSqVec = f32x4.splat(0.0);
        let dotVec = f32x4.splat(0.0);

        for (let p = 0; p < sCount4; p += 4) {
            const offPtr = sOffsetsPtr + (p << 2);
            const i0 = baseIdx + load<i32>(offPtr);
            const i1 = baseIdx + load<i32>(offPtr + 4);
            const i2 = baseIdx + load<i32>(offPtr + 8);
            const i3 = baseIdx + load<i32>(offPtr + 12);

            let vVec = v128.load32_zero(CARD_GRAY_OFFSET + (i0 << 2));
            vVec = v128.load32_lane(CARD_GRAY_OFFSET + (i1 << 2), vVec, 1);
            vVec = v128.load32_lane(CARD_GRAY_OFFSET + (i2 << 2), vVec, 2);
            vVec = v128.load32_lane(CARD_GRAY_OFFSET + (i3 << 2), vVec, 3);

            const tVec = v128.load(sPointsValPtr + (p << 2));
            sumVec = f32x4.add(sumVec, vVec);
            sumSqVec = f32x4.add(sumSqVec, f32x4.mul(vVec, vVec));
            dotVec = f32x4.add(dotVec, f32x4.mul(tVec, vVec));
        }

        let sum = hsum4(sumVec);
        let sumSq = hsum4(sumSqVec);
        let dotRaw = hsum4(dotVec);

        for (let p = sCount4; p < sCount; p++) {
            const off = load<i32>(sOffsetsPtr + (p << 2));
            const v = load<f32>(CARD_GRAY_OFFSET + ((baseIdx + off) << 2));
            const t = load<f32>(sPointsValPtr + (p << 2));
            sum += v;
            sumSq += v * v;
            dotRaw += t * v;
        }

        const dot = dotRaw - (sum * invCount) * sSumTpl;
        if (dot <= 0.0) return -1.0;
        const iStd = sumSq - (sum * sum) * invCount;
        if (iStd < 50.0) return -1.0;
        return (dot * sInvStd) / Mathf.sqrt(iStd);
    } else {
        let sum: f32 = 0.0;
        let sumSq: f32 = 0.0;
        let dotRaw: f32 = 0.0;
        let sumTpl: f32 = 0.0;
        let sumTplSq: f32 = 0.0;
        let overlap: f32 = 0.0;

        for (let p = 0; p < sCount; p++) {
            const px = cx + <i32>load<i16>(sPointsXPtr + (p << 1));
            const py = cy + <i32>load<i16>(sPointsYPtr + (p << 1));
            if (px >= 0 && px < cW && py >= 0 && py < cH) {
                const v = load<f32>(CARD_GRAY_OFFSET + ((py * cW + px) << 2));
                const t = load<f32>(sPointsValPtr + (p << 2));
                sum += v;
                sumSq += v * v;
                dotRaw += t * v;
                sumTpl += t;
                sumTplSq += t * t;
                overlap += 1.0;
            }
        }
        if (overlap < minFineOverlap) return -1.0;
        const invOv: f32 = 1.0 / overlap;
        const dot = dotRaw - (sum * invOv) * sumTpl;
        if (dot <= 0.0) return -1.0;
        const iStd = sumSq - (sum * sum) * invOv;
        if (iStd < 50.0) return -1.0;
        const tVar = sumTplSq - (sumTpl * sumTpl) * invOv;
        if (tVar < 50.0) return -1.0;
        return dot / Mathf.sqrt(tVar * iStd);
    }
}

// 2. Stage 2: Fine Refinement at Scale 1.0 (stride-2 grid + exact 1px 8-neighbor peak refinement)
export function searchFineScale1(
    sw: i32,
    sh: i32,
    fineBaseX: i32,
    fineBaseY: i32,
    maxBaselineY: i32,
    sCount: i32,
    sOffsetsPtr: usize,
    sPointsXPtr: usize,
    sPointsYPtr: usize,
    sPointsValPtr: usize,
    sInvStd: f32,
    sSumTpl: f32
): f32 {
    const sCount4: i32 = sCount & ~3;
    const invCount: f32 = 1.0 / <f32>sCount;
    const minFineOverlap: f32 = <f32>sCount * 0.78;

    let bestFineZNCC: f32 = -1.0;
    let bestFineX: i32 = fineBaseX;
    let bestFineY: i32 = fineBaseY;

    // Pass 1: stride-2 grid (35 positions vs 117)
    for (let cy = fineBaseY - 4; cy <= fineBaseY + 4; cy += 2) {
        if (cy + sh > maxBaselineY) continue;
        for (let cx = fineBaseX - 6; cx <= fineBaseX + 6; cx += 2) {
            const zncc = evalFineScale1At(
                cx, cy, sw, sh, sCount, sCount4, invCount, minFineOverlap,
                sOffsetsPtr, sPointsXPtr, sPointsYPtr, sPointsValPtr, sInvStd, sSumTpl
            );
            if (zncc > bestFineZNCC) {
                bestFineZNCC = zncc;
                bestFineX = cx;
                bestFineY = cy;
            }
        }
    }

    // Pass 2: exact 1px peak refinement around best stride-2 candidate
    if (bestFineZNCC > 0.08) {
        const anchorX = bestFineX;
        const anchorY = bestFineY;
        for (let dy = -1; dy <= 1; dy++) {
            const cy = anchorY + dy;
            if (cy < fineBaseY - 4 || cy > fineBaseY + 4 || cy + sh > maxBaselineY) continue;
            for (let dx = -1; dx <= 1; dx++) {
                if (dx == 0 && dy == 0) continue;
                const cx = anchorX + dx;
                if (cx < fineBaseX - 6 || cx > fineBaseX + 6) continue;
                const zncc = evalFineScale1At(
                    cx, cy, sw, sh, sCount, sCount4, invCount, minFineOverlap,
                    sOffsetsPtr, sPointsXPtr, sPointsYPtr, sPointsValPtr, sInvStd, sSumTpl
                );
                if (zncc > bestFineZNCC) {
                    bestFineZNCC = zncc;
                    bestFineX = cx;
                    bestFineY = cy;
                }
            }
        }
    }

    outZNCC = bestFineZNCC;
    outCX = bestFineX;
    outCY = bestFineY;
    outScale = 1.0;
    return bestFineZNCC;
}

// Helper: evaluate arbitrary-scale ZNCC at (cx, cy) with unclipped SIMD fast path
@inline
function evalFineScaleAt(
    cx: i32,
    cy: i32,
    maxSX: i32,
    maxSY: i32,
    sCount: i32,
    pStep: i32,
    minFineOverlap: f32,
    scaledOffPtr: usize,
    scaledXPtr: usize,
    scaledYPtr: usize,
    sPointsValPtr: usize,
    preSumTpl: f32,
    preInvTStd: f32,
    preInvOv: f32
): f32 {
    const cW: i32 = 240;
    const cH: i32 = 336;

    if (cx >= 0 && cx + maxSX < cW && cy >= 0 && cy + maxSY < cH) {
        if (preInvTStd == 0.0) return -1.0;
        const baseIdx = cy * cW + cx;
        let sumVec = f32x4.splat(0.0);
        let sumSqVec = f32x4.splat(0.0);
        let dotVec = f32x4.splat(0.0);
        let sum: f32 = 0.0;
        let sumSq: f32 = 0.0;
        let dotRaw: f32 = 0.0;

        if (pStep == 1) {
            const sCount4 = sCount & ~3;
            for (let p = 0; p < sCount4; p += 4) {
                const offPtr = scaledOffPtr + (p << 2);
                const i0 = baseIdx + load<i32>(offPtr);
                const i1 = baseIdx + load<i32>(offPtr + 4);
                const i2 = baseIdx + load<i32>(offPtr + 8);
                const i3 = baseIdx + load<i32>(offPtr + 12);

                let vVec = v128.load32_zero(CARD_GRAY_OFFSET + (i0 << 2));
                vVec = v128.load32_lane(CARD_GRAY_OFFSET + (i1 << 2), vVec, 1);
                vVec = v128.load32_lane(CARD_GRAY_OFFSET + (i2 << 2), vVec, 2);
                vVec = v128.load32_lane(CARD_GRAY_OFFSET + (i3 << 2), vVec, 3);

                const tVec = v128.load(sPointsValPtr + (p << 2));
                sumVec = f32x4.add(sumVec, vVec);
                sumSqVec = f32x4.add(sumSqVec, f32x4.mul(vVec, vVec));
                dotVec = f32x4.add(dotVec, f32x4.mul(tVec, vVec));
            }
            sum = hsum4(sumVec);
            sumSq = hsum4(sumSqVec);
            dotRaw = hsum4(dotVec);
            for (let p = sCount4; p < sCount; p++) {
                const off = load<i32>(scaledOffPtr + (p << 2));
                const v = load<f32>(CARD_GRAY_OFFSET + ((baseIdx + off) << 2));
                const t = load<f32>(sPointsValPtr + (p << 2));
                sum += v;
                sumSq += v * v;
                dotRaw += t * v;
            }
        } else {
            // pStep == 2: process 4 even indices (p, p+2, p+4, p+6) per SIMD iteration
            const sCount8 = sCount & ~7;
            for (let p = 0; p < sCount8; p += 8) {
                const offPtr = scaledOffPtr + (p << 2);
                const i0 = baseIdx + load<i32>(offPtr);
                const i1 = baseIdx + load<i32>(offPtr + 8);
                const i2 = baseIdx + load<i32>(offPtr + 16);
                const i3 = baseIdx + load<i32>(offPtr + 24);

                let vVec = v128.load32_zero(CARD_GRAY_OFFSET + (i0 << 2));
                vVec = v128.load32_lane(CARD_GRAY_OFFSET + (i1 << 2), vVec, 1);
                vVec = v128.load32_lane(CARD_GRAY_OFFSET + (i2 << 2), vVec, 2);
                vVec = v128.load32_lane(CARD_GRAY_OFFSET + (i3 << 2), vVec, 3);

                const tA = v128.load(sPointsValPtr + (p << 2));
                const tB = v128.load(sPointsValPtr + ((p + 4) << 2));
                const tVec = i32x4.shuffle(tA, tB, 0, 2, 4, 6);

                sumVec = f32x4.add(sumVec, vVec);
                sumSqVec = f32x4.add(sumSqVec, f32x4.mul(vVec, vVec));
                dotVec = f32x4.add(dotVec, f32x4.mul(tVec, vVec));
            }
            sum = hsum4(sumVec);
            sumSq = hsum4(sumSqVec);
            dotRaw = hsum4(dotVec);
            for (let p = sCount8; p < sCount; p += 2) {
                const off = load<i32>(scaledOffPtr + (p << 2));
                const v = load<f32>(CARD_GRAY_OFFSET + ((baseIdx + off) << 2));
                const t = load<f32>(sPointsValPtr + (p << 2));
                sum += v;
                sumSq += v * v;
                dotRaw += t * v;
            }
        }

        const dot = dotRaw - (sum * preInvOv) * preSumTpl;
        if (dot <= 0.0) return -1.0;
        const iStd = sumSq - (sum * sum) * preInvOv;
        if (iStd < 50.0) return -1.0;
        return (dot * preInvTStd) / Mathf.sqrt(iStd);
    }

    // Clipped fallback (exact per-pixel bounds check)
    let sum: f32 = 0.0;
    let sumSq: f32 = 0.0;
    let dotRaw: f32 = 0.0;
    let sumTpl: f32 = 0.0;
    let sumTplSq: f32 = 0.0;
    let overlap: f32 = 0.0;

    for (let p = 0; p < sCount; p += pStep) {
        const px = cx + <i32>load<i16>(scaledXPtr + (p << 1));
        const py = cy + <i32>load<i16>(scaledYPtr + (p << 1));
        if (px >= 0 && px < cW && py >= 0 && py < cH) {
            const v = load<f32>(CARD_GRAY_OFFSET + ((py * cW + px) << 2));
            const t = load<f32>(sPointsValPtr + (p << 2));
            sum += v;
            sumSq += v * v;
            dotRaw += t * v;
            sumTpl += t;
            sumTplSq += t * t;
            overlap += 1.0;
        }
    }

    if (overlap < minFineOverlap) return -1.0;

    const invOv: f32 = 1.0 / overlap;
    const dot = dotRaw - (sum * invOv) * sumTpl;
    if (dot <= 0.0) return -1.0;

    const iStd = sumSq - (sum * sum) * invOv;
    if (iStd < 50.0) return -1.0;

    const tVar = sumTplSq - (sumTpl * sumTpl) * invOv;
    if (tVar < 50.0) return -1.0;

    return dot / Mathf.sqrt(tVar * iStd);
}

// 3. Stage 3: Fine Search at Arbitrary Scale (stride-2 grid + exact 1px full-res peak refinement)
export function searchFineScale(
    scaledW: i32,
    scaledH: i32,
    maxSX: i32,
    maxSY: i32,
    fineBaseX: i32,
    fineBaseY: i32,
    maxBaselineY: i32,
    scale: f32,
    sCount: i32,
    scaledOffPtr: usize,
    scaledXPtr: usize,
    scaledYPtr: usize,
    sPointsValPtr: usize,
    sStd: f32
): f32 {
    const minFineOverlap2: f32 = <f32>(sCount >> 1) * 0.78;
    const minFineOverlap1: f32 = <f32>sCount * 0.78;

    // Precompute exact template stats once for pStep == 2 (even indices)
    let sumTpl2: f32 = 0.0;
    let sumTplSq2: f32 = 0.0;
    let cnt2: i32 = 0;
    for (let p = 0; p < sCount; p += 2) {
        const t = load<f32>(sPointsValPtr + (p << 2));
        sumTpl2 += t;
        sumTplSq2 += t * t;
        cnt2++;
    }
    const invOv2: f32 = cnt2 > 0 ? (1.0 / <f32>cnt2) : 0.0;
    const tVar2 = sumTplSq2 - (sumTpl2 * sumTpl2) * invOv2;
    const invTStd2: f32 = tVar2 >= 50.0 ? (1.0 / Mathf.sqrt(tVar2)) : 0.0;

    let bestCoarseZNCC: f32 = -1.0;
    let bestX: i32 = fineBaseX;
    let bestY: i32 = fineBaseY;

    // Pass 1: stride-2 grid with pixel stride 2 (25 half-density evals)
    for (let cy = fineBaseY - 4; cy <= fineBaseY + 4; cy += 2) {
        if (cy + scaledH > maxBaselineY) continue;
        for (let cx = fineBaseX - 4; cx <= fineBaseX + 4; cx += 2) {
            const zncc = evalFineScaleAt(
                cx, cy, maxSX, maxSY, sCount, 2, minFineOverlap2,
                scaledOffPtr, scaledXPtr, scaledYPtr, sPointsValPtr,
                sumTpl2, invTStd2, invOv2
            );
            if (zncc > bestCoarseZNCC) {
                bestCoarseZNCC = zncc;
                bestX = cx;
                bestY = cy;
            }
        }
    }

    // Pass 2: exact 1px full-density refinement in 3x3 neighborhood of Pass 1 peak
    let bestZNCC: f32 = -1.0;
    if (bestCoarseZNCC > 0.08) {
        // Template values in sPointsValPtr are already zero-mean with std == sStd
        const invOv1: f32 = 1.0 / <f32>sCount;
        const invTStd1: f32 = (sStd * sStd) >= 50.0 ? (1.0 / sStd) : 0.0;

        const anchorX = bestX;
        const anchorY = bestY;
        for (let dy = -1; dy <= 1; dy++) {
            const cy = anchorY + dy;
            if (cy < fineBaseY - 5 || cy > fineBaseY + 5 || cy + scaledH > maxBaselineY) continue;
            for (let dx = -1; dx <= 1; dx++) {
                const cx = anchorX + dx;
                if (cx < fineBaseX - 5 || cx > fineBaseX + 5) continue;
                const zncc = evalFineScaleAt(
                    cx, cy, maxSX, maxSY, sCount, 1, minFineOverlap1,
                    scaledOffPtr, scaledXPtr, scaledYPtr, sPointsValPtr,
                    0.0, invTStd1, invOv1
                );
                if (zncc > bestZNCC) {
                    bestZNCC = zncc;
                    bestX = cx;
                    bestY = cy;
                }
            }
        }
    }

    outZNCC = bestZNCC;
    outCX = bestX;
    outCY = bestY;
    outScale = scale;
    return bestZNCC;
}

export function searchFineScaleAuto(
    origW: i32,
    origH: i32,
    fineBaseX: i32,
    fineBaseY: i32,
    maxBaselineY: i32,
    scale: f32,
    coarseScale: f32,
    sCount: i32,
    origXPtr: usize,
    origYPtr: usize,
    scaledOffPtr: usize,
    scaledXPtr: usize,
    scaledYPtr: usize,
    sPointsValPtr: usize,
    sStd: f32
): f32 {
    const scaledW: i32 = <i32>Mathf.round(<f32>origW * scale);
    const scaledH: i32 = <i32>Mathf.round(<f32>origH * scale);

    // Relative centering compensation from coarse scale to fine evaluation scale
    const shiftX: i32 = <i32>Mathf.round((<f32>origW * coarseScale - <f32>scaledW) * 0.5);
    const shiftY: i32 = <i32>Mathf.round((<f32>origH * coarseScale - <f32>scaledH) * 0.5);
    const adjBaseX: i32 = fineBaseX + shiftX;
    const adjBaseY: i32 = fineBaseY + shiftY;

    if (adjBaseY - 5 + scaledH > maxBaselineY) return -1.0;

    let maxSX: i32 = 0;
    let maxSY: i32 = 0;
    for (let p = 0; p < sCount; p++) {
        const ox = <f32>load<i16>(origXPtr + (p << 1));
        const oy = <f32>load<i16>(origYPtr + (p << 1));
        const sx = <i32>Mathf.round(ox * scale);
        const sy = <i32>Mathf.round(oy * scale);
        store<i16>(scaledXPtr + (p << 1), <i16>sx);
        store<i16>(scaledYPtr + (p << 1), <i16>sy);
        store<i32>(scaledOffPtr + (p << 2), sy * 240 + sx);
        if (sx > maxSX) maxSX = sx;
        if (sy > maxSY) maxSY = sy;
    }

    return searchFineScale(
        scaledW, scaledH,
        maxSX, maxSY,
        adjBaseX, adjBaseY,
        maxBaselineY,
        scale,
        sCount,
        scaledOffPtr,
        scaledXPtr,
        scaledYPtr,
        sPointsValPtr,
        sStd
    );
}
