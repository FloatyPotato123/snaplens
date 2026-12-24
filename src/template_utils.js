/**
 * Shared template preprocessing utilities and constants for SnapLens.
 * Single source of truth used by LogoMatcher (WASM), WebGPUMatcher, DeckScanner, and benchmarks.
 */

const ASSET_VERSION = '95';

const NON_COLLECTIBLE_TOKENS = new Set([
    'vibranium', 'Vibranium', 'Rock', 'Ninja', 'Demon', 'DoomBot', 'DoomBot2099', 'Drone',
    'EbonyBlade', 'AcidArrow', 'BasicArrow', 'GrappleArrow', 'PymParticleArrow',
    'Mjolnir', 'Stormbreaker', 'MuramasaShard', 'SinisterClone', 'TheVoid',
    'TigerSpirit', 'WidowsBite', 'WidowsKiss', 'WinterSoldier', 'Pig', 'Ice', 'IceCube',
    'MindStone', 'PowerStone', 'RealityStone', 'SoulStone', 'SpaceStone', 'TimeStone',
    'Raptor', 'Monster', 'Chimichanga', 'CapsShield', 'Spell01Agamotto', 'Spell02Agamotto',
    'Spell03Agamotto', 'Spell04Agamotto', 'Spell05Agamotto', 'TenRings', 'TheTenRings',
    'ZombieHorde'
]);

function decodeBase64Bytes(b64) {
    if (typeof Buffer !== 'undefined') {
        const buf = Buffer.from(b64, 'base64');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
}

/**
 * Builds the 2x downsampled, stride-5 zero-mean coarse point cloud + row-detrended channel
 * from a template's 1-bit mask and Int8 grayscale pixels.
 */
function buildCoarseTemplate(sw, sh, maskBuf, sGray) {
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

    if (cCount < 10) return null;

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

    const stride = 5;
    const subCount = Math.floor(ptIdx / stride);
    if (subCount < 10) return null;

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
    let subStdSq = 0;
    for (let i = 0; i < subCount; i++) {
        subPointsVal[i] -= subMean;
        subStdSq += subPointsVal[i] * subPointsVal[i];
    }

    const cOffsets = new Uint16Array(subCount);
    for (let i = 0; i < subCount; i++) {
        cOffsets[i] = subPointsY[i] * 120 + subPointsX[i];
    }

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
    let cDetStdSq = 0;
    for (let i = 0; i < subCount; i++) {
        cDetPointsVal[i] -= cDetMean;
        cDetStdSq += cDetPointsVal[i] * cDetPointsVal[i];
    }

    return {
        cw,
        ch,
        cCount: subCount,
        cStd: Math.sqrt(subStdSq),
        cPointsX: subPointsX,
        cPointsY: subPointsY,
        cPointsVal: subPointsVal,
        cDetPointsVal,
        cDetStd: Math.sqrt(cDetStdSq),
        cOffsets
    };
}

/**
 * Unpacks full-resolution fine template points (raw + row-detrended) into caller-provided scratch buffers.
 * scratchOff is optional (pass null when only x/y/vals are needed).
 */
function unpackFineTemplate(sw, sh, maskBuf, sGray, scratch) {
    const { scratchX, scratchY, scratchOff, scratchRawVal, scratchDetVal, scratchRowSum, scratchRowCnt } = scratch;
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
                if (scratchOff) scratchOff[sIdx] = dstRowOff + x;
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
}

const TemplateUtils = {
    ASSET_VERSION,
    NON_COLLECTIBLE_TOKENS,
    decodeBase64Bytes,
    buildCoarseTemplate,
    unpackFineTemplate
};

if (typeof self !== 'undefined') {
    self.TemplateUtils = TemplateUtils;
}
if (typeof window !== 'undefined') {
    window.TemplateUtils = TemplateUtils;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = TemplateUtils;
}
