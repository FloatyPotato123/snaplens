/**
 * Marvel Snap WebGPU Stage 1 Coarse ZNCC Accelerator
 *
 * Runs the exact same dual-channel (Raw + Row-Detrended) coarse ZNCC grid search
 * and 1px local peak refinement as src/wasm/matcher.ts, parallelized across the GPU
 * for all 12 deck slots in a single compute dispatch.
 *
 * Falls back cleanly to null (CPU WASM SIMD) whenever WebGPU is unavailable.
 */

class WebGPUCoarseMatcher {
    constructor() {
        this.device = null;
        this.pipeline = null;
        this.bindGroupLayout = null;
        this.isReady = false;

        this.templates = [];      // [{ defId, idx, hasDet, task100, task095, task105 }]
        this.numTasks = 0;

        this.tasksBuf = null;
        this.ptCoordsBuf = null;
        this.ptValsBuf = null;
        this.imgsBuf = null;
        this.outBuf = null;
        this.readbackBuf = null;
        this.bindGroup = null;
        this.maxCards = 12;
        this._busy = false;
    }

    static isSupported() {
        return (typeof navigator !== 'undefined') && !!navigator.gpu;
    }

    /**
     * Initializes WebGPU device, compiles WGSL shader, and uploads coarse templates once.
     * @param {Object} templatesData - Dictionary of cardDefId -> template entry (filtered)
     * @returns {Promise<boolean>}
     */
    async init(templatesData) {
        if (!WebGPUCoarseMatcher.isSupported() || !templatesData) return false;
        const t0 = performance.now();

        try {
            const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
            if (!adapter) return false;

            const device = await adapter.requestDevice();
            if (!device) return false;
            this.device = device;

            device.lost.then((info) => {
                console.warn('[WebGPUCoarse] Device lost, falling back to WASM:', info.message);
                this.isReady = false;
            });

            // 1. Build identical coarse point clouds as LogoMatcher.initDatabase
            const WIDE_LOGO_MIN_WIDTH = 150;
            const dW = 120;
            const dH = 168;

            const tasksList = [];       // flat list of task descriptors
            const coordChunks = [];     // Uint32Array per task: (px & 0xFFFF) | (py << 16)
            const valChunks = [];       // Float32Array per template: [tr0, td0, tr1, td1, ...]
            let totalCoords = 0;
            let totalVals = 0;

            this.templates = [];

            for (const [defId, entry] of Object.entries(templatesData)) {
                const cardId = entry.cardDefId || entry.defId || defId;
                const sw = entry.sw;
                const sh = entry.sh;
                if (!sw || !sh || !entry.mask || !entry.gray) continue;

                const binMask = atob(entry.mask);
                const maskBuf = new Uint8Array(binMask.length);
                for (let i = 0; i < binMask.length; i++) maskBuf[i] = binMask.charCodeAt(i);

                const binGray = atob(entry.gray);
                const grayBuf = new Uint8Array(binGray.length);
                for (let i = 0; i < binGray.length; i++) grayBuf[i] = binGray.charCodeAt(i);
                const sGray = new Int8Array(grayBuf.buffer, grayBuf.byteOffset, grayBuf.length);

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
                        let boxSum = 0, boxCount = 0;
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
                let subStdSq = 0;
                for (let i = 0; i < subCount; i++) {
                    subPointsVal[i] -= subMean;
                    subStdSq += subPointsVal[i] * subPointsVal[i];
                }
                const cStd = Math.sqrt(subStdSq);

                // Row-detrended coarse values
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
                const cDetStd = Math.sqrt(cDetStdSq);
                const hasDet = cDetStd >= 10.0;

                // Pack shared [tr, td] values for this template
                const valOffset = totalVals;
                const dualVals = new Float32Array(subCount * 2);
                for (let i = 0; i < subCount; i++) {
                    dualVals[i << 1] = subPointsVal[i];
                    dualVals[(i << 1) + 1] = cDetPointsVal[i];
                }
                valChunks.push(dualVals);
                totalVals += subCount;

                const pushScaleTask = (scale, evalDet) => {
                    const scw = scale === 1.0 ? cw : Math.round(cw * scale);
                    const sch = scale === 1.0 ? ch : Math.round(ch * scale);
                    const expCY = Math.round(156 - sch);
                    const minCY = Math.max(50, expCY - 36);
                    const maxCY = Math.min(dH - Math.round(sch * 0.85), expCY + 24);
                    const baseX1 = Math.round((dW - scw) / 2);

                    const coords = new Uint32Array(subCount);
                    if (scale === 1.0) {
                        for (let p = 0; p < subCount; p++) {
                            coords[p] = (subPointsX[p] & 0xFFFF) | ((subPointsY[p] & 0xFFFF) << 16);
                        }
                    } else {
                        for (let p = 0; p < subCount; p++) {
                            const sx = Math.round(subPointsX[p] * scale);
                            const sy = Math.round(subPointsY[p] * scale);
                            coords[p] = (sx & 0xFFFF) | ((sy & 0xFFFF) << 16);
                        }
                    }

                    const coordOffset = totalCoords;
                    coordChunks.push(coords);
                    totalCoords += subCount;

                    const taskIdx = tasksList.length;
                    tasksList.push({
                        cw: scw,
                        ch: sch,
                        minCY,
                        maxCY,
                        baseX1,
                        cCount: subCount,
                        coordOffset,
                        valOffset,
                        invStdR: cStd > 1e-6 ? (1.0 / cStd) : 0.0,
                        invStdD: (evalDet && hasDet) ? (1.0 / cDetStd) : 0.0
                    });
                    return taskIdx;
                };

                const task100 = pushScaleTask(1.0, true);
                let task095 = -1;
                let task105 = -1;
                if (sw >= WIDE_LOGO_MIN_WIDTH) {
                    task095 = pushScaleTask(0.95, true);
                    task105 = pushScaleTask(1.05, false);
                }

                this.templates.push({
                    defId: cardId,
                    hasDet,
                    task100,
                    task095,
                    task105
                });
            }

            this.numTasks = tasksList.length;
            if (this.numTasks === 0) return false;

            // 2. Pack flat typed arrays for GPU upload
            // Task struct = 12 x 4 bytes = 48 bytes
            const tasksData = new ArrayBuffer(this.numTasks * 48);
            const tasksI32 = new Int32Array(tasksData);
            const tasksU32 = new Uint32Array(tasksData);
            const tasksF32 = new Float32Array(tasksData);
            for (let i = 0; i < this.numTasks; i++) {
                const t = tasksList[i];
                const b = i * 12;
                tasksI32[b + 0] = t.cw;
                tasksI32[b + 1] = t.ch;
                tasksI32[b + 2] = t.minCY;
                tasksI32[b + 3] = t.maxCY;
                tasksI32[b + 4] = t.baseX1;
                tasksU32[b + 5] = t.cCount;
                tasksU32[b + 6] = t.coordOffset;
                tasksU32[b + 7] = t.valOffset;
                tasksF32[b + 8] = t.invStdR;
                tasksF32[b + 9] = t.invStdD;
                tasksU32[b + 10] = 0;
                tasksU32[b + 11] = 0;
            }

            const allCoords = new Uint32Array(totalCoords);
            let cOff = 0;
            for (const ch of coordChunks) { allCoords.set(ch, cOff); cOff += ch.length; }

            const allVals = new Float32Array(totalVals * 2);
            let vOff = 0;
            for (const ch of valChunks) { allVals.set(ch, vOff); vOff += ch.length; }

            // 3. Create GPU buffers
            const makeStorageBuf = (typedArr) => {
                const buf = device.createBuffer({
                    size: Math.max(16, (typedArr.byteLength + 3) & ~3),
                    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
                });
                device.queue.writeBuffer(buf, 0, typedArr);
                return buf;
            };

            this.tasksBuf = makeStorageBuf(new Uint8Array(tasksData));
            this.ptCoordsBuf = makeStorageBuf(allCoords);
            this.ptValsBuf = makeStorageBuf(allVals);

            const imgsBytes = this.maxCards * 120 * 168 * 2 * 4;
            this.imgsBuf = device.createBuffer({
                size: imgsBytes,
                usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
            });

            // Output: 8 x 4 bytes = 32 bytes per (card, task)
            const outBytes = this.maxCards * this.numTasks * 32;
            this.outBuf = device.createBuffer({
                size: outBytes,
                usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
            });
            this.readbackBuf = device.createBuffer({
                size: outBytes,
                usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
            });

            // 4. Compile WGSL compute shader
            const shaderModule = device.createShaderModule({ code: WebGPUCoarseMatcher.WGSL_SOURCE });
            const info = await shaderModule.getCompilationInfo();
            const errors = info.messages.filter(m => m.type === 'error');
            if (errors.length > 0) {
                console.warn('[WebGPUCoarse] WGSL compile errors:', errors);
                return false;
            }

            this.pipeline = await device.createComputePipelineAsync({
                layout: 'auto',
                compute: { module: shaderModule, entryPoint: 'main' }
            });

            this.bindGroup = device.createBindGroup({
                layout: this.pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.tasksBuf } },
                    { binding: 1, resource: { buffer: this.ptCoordsBuf } },
                    { binding: 2, resource: { buffer: this.ptValsBuf } },
                    { binding: 3, resource: { buffer: this.imgsBuf } },
                    { binding: 4, resource: { buffer: this.outBuf } }
                ]
            });

            this.isReady = true;
            const kb = ((tasksData.byteLength + allCoords.byteLength + allVals.byteLength) / 1024).toFixed(0);
            console.log(`[WebGPUCoarse] Ready (${this.templates.length} templates, ${this.numTasks} scale tasks, ${kb} KB GPU buffers) in ${(performance.now() - t0).toFixed(1)}ms`);
            return true;
        } catch (err) {
            console.warn('[WebGPUCoarse] Init failed, using WASM fallback:', err);
            this.isReady = false;
            return false;
        }
    }

    /**
     * Runs Stage 1 coarse search for all 12 cards in a single GPU compute dispatch.
     * @param {Array<{ data: Uint8ClampedArray, width: number, height: number }>} cardImages
     * @returns {Promise<Array<{ rawCoarseScores: Array, detCoarseScores: Array }>|null>}
     */
    async searchDeckCoarse(cardImages) {
        if (!this.isReady || !this.device || !cardImages || cardImages.length === 0 || cardImages.length > this.maxCards) {
            return null;
        }
        if (this._busy) return null;
        this._busy = true;

        try {
            const t0 = performance.now();
            const numCards = cardImages.length;
            const cW = 240, cH = 336, dW = 120, dH = 168;
            const packedImgs = new Float32Array(numCards * dW * dH * 2);
            const rawCardGray = new Float32Array(cW * cH);
            const detCardGray = new Float32Array(cW * cH);

            for (let c = 0; c < numCards; c++) {
                const cImg = cardImages[c].data;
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

                const baseCardOff = c * dW * dH * 2;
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
                        const dstIdx = baseCardOff + ((dstRow + x) << 1);
                        packedImgs[dstIdx] = rVal;
                        packedImgs[dstIdx + 1] = dVal;
                    }
                }
            }

            const outBytes = numCards * this.numTasks * 32;
            this.device.queue.writeBuffer(this.imgsBuf, 0, packedImgs);

            const encoder = this.device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(this.pipeline);
            pass.setBindGroup(0, this.bindGroup);
            pass.dispatchWorkgroups(this.numTasks, numCards, 1);
            pass.end();
            encoder.copyBufferToBuffer(this.outBuf, 0, this.readbackBuf, 0, outBytes);
            this.device.queue.submit([encoder.finish()]);

            await this.readbackBuf.mapAsync(GPUMapMode.READ, 0, outBytes);
            const copy = this.readbackBuf.getMappedRange(0, outBytes).slice(0);
            this.readbackBuf.unmap();

            const outF32 = new Float32Array(copy);
            const outI32 = new Int32Array(copy);

            const perCardResults = new Array(numCards);
            for (let c = 0; c < numCards; c++) {
                const rawCoarseScores = [];
                const detCoarseScores = [];
                const cardTaskBase = c * this.numTasks;

                for (let i = 0; i < this.templates.length; i++) {
                    const t = this.templates[i];
                    const b100 = (cardTaskBase + t.task100) * 8;

                    let rScore = outF32[b100 + 0];
                    let rCX = outI32[b100 + 1];
                    let rCY = outI32[b100 + 2];
                    let rScaled = false;
                    let rScale = 1.0;

                    let dScore = outF32[b100 + 4];
                    let dCX = outI32[b100 + 5];
                    let dCY = outI32[b100 + 6];
                    let dScaled = false;
                    let dScale = 1.0;

                    if (t.task095 >= 0) {
                        const b095 = (cardTaskBase + t.task095) * 8;
                        if (rScore < 0.45) {
                            const s095R = outF32[b095 + 0];
                            if (s095R > rScore) {
                                rScore = s095R; rCX = outI32[b095 + 1]; rCY = outI32[b095 + 2];
                                rScaled = true; rScale = 0.95;
                            }
                        }
                        if (t.hasDet && dScore < 0.40) {
                            const s095D = outF32[b095 + 4];
                            if (s095D > dScore) {
                                dScore = s095D; dCX = outI32[b095 + 5]; dCY = outI32[b095 + 6];
                                dScaled = true; dScale = 0.95;
                            }
                        }
                    }

                    if (t.task105 >= 0 && rScore < 0.45) {
                        const b105 = (cardTaskBase + t.task105) * 8;
                        const s105R = outF32[b105 + 0];
                        if (s105R > rScore) {
                            rScore = s105R; rCX = outI32[b105 + 1]; rCY = outI32[b105 + 2];
                            rScaled = true; rScale = 1.05;
                        }
                    }

                    rawCoarseScores.push({
                        defId: t.defId, coarseZNCC: rScore, bestCX: rCX, bestCY: rCY,
                        scaledCoarse: rScaled, coarseScale: rScale
                    });
                    if (t.hasDet) {
                        detCoarseScores.push({
                            defId: t.defId, coarseZNCC: dScore, bestCX: dCX, bestCY: dCY,
                            scaledCoarse: dScaled, coarseScale: dScale
                        });
                    }
                }

                perCardResults[c] = { rawCoarseScores, detCoarseScores };
            }

            console.log(`[WebGPUCoarse] Stage 1 coarse search for ${numCards} cards finished in ${(performance.now() - t0).toFixed(1)}ms`);
            return perCardResults;
        } catch (err) {
            console.warn('[WebGPUCoarse] Dispatch failed, falling back to WASM:', err);
            return null;
        } finally {
            this._busy = false;
        }
    }
}

WebGPUCoarseMatcher.WGSL_SOURCE = /* wgsl */`
struct Task {
    cw: i32,
    ch: i32,
    minCY: i32,
    maxCY: i32,
    baseX1: i32,
    cCount: u32,
    coordOffset: u32,
    valOffset: u32,
    invStdR: f32,
    invStdD: f32,
    pad0: u32,
    pad1: u32,
};

struct OutResult {
    bestR: f32,
    bestCXR: i32,
    bestCYR: i32,
    pad0: i32,
    bestD: f32,
    bestCXD: i32,
    bestCYD: i32,
    pad1: i32,
};

@group(0) @binding(0) var<storage, read> tasks: array<Task>;
@group(0) @binding(1) var<storage, read> ptCoords: array<u32>;
@group(0) @binding(2) var<storage, read> ptVals: array<vec2<f32>>;
@group(0) @binding(3) var<storage, read> imgs: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read_write> results: array<OutResult>;

const DW: i32 = 120;
const DH: i32 = 168;
const IMG_PIXELS: u32 = 20160u;

var<workgroup> shBestR: array<f32, 64>;
var<workgroup> shCXR: array<i32, 64>;
var<workgroup> shCYR: array<i32, 64>;
var<workgroup> shBestD: array<f32, 64>;
var<workgroup> shCXD: array<i32, 64>;
var<workgroup> shCYD: array<i32, 64>;

fn evalDualAt(t: Task, imgBase: u32, cx: i32, cy: i32) -> vec2<f32> {
    let cCount = t.cCount;
    let invCount = 1.0 / f32(cCount);
    let minOverlap = f32(cCount) * 0.78;

    if (cy >= 0 && cy + t.ch < DH && cx >= 0 && cx + t.cw < DW) {
        var sum = vec2<f32>(0.0, 0.0);
        var sumSq = vec2<f32>(0.0, 0.0);
        var dotRaw = vec2<f32>(0.0, 0.0);
        let baseIdx = cy * DW + cx;

        for (var p: u32 = 0u; p < cCount; p = p + 1u) {
            let packed = ptCoords[t.coordOffset + p];
            let px = i32(packed & 0xFFFFu);
            let py = i32(packed >> 16u);
            let v = imgs[imgBase + u32(baseIdx + py * DW + px)];
            let tv = ptVals[t.valOffset + p];
            sum = sum + v;
            sumSq = sumSq + v * v;
            dotRaw = dotRaw + tv * v;
        }

        var zR: f32 = -1.0;
        if (dotRaw.x > 0.0 && t.invStdR > 0.0) {
            let iStdR = sumSq.x - (sum.x * sum.x) * invCount;
            if (iStdR >= 25.0) {
                zR = (dotRaw.x * t.invStdR) / sqrt(iStdR);
            }
        }
        var zD: f32 = -1.0;
        if (dotRaw.y > 0.0 && t.invStdD > 0.0) {
            let iStdD = sumSq.y - (sum.y * sum.y) * invCount;
            if (iStdD >= 25.0) {
                zD = (dotRaw.y * t.invStdD) / sqrt(iStdD);
            }
        }
        return vec2<f32>(zR, zD);
    } else {
        var sum = vec2<f32>(0.0, 0.0);
        var sumSq = vec2<f32>(0.0, 0.0);
        var dotRaw = vec2<f32>(0.0, 0.0);
        var sumTpl = vec2<f32>(0.0, 0.0);
        var sumTplSq = vec2<f32>(0.0, 0.0);
        var overlap: f32 = 0.0;

        for (var p: u32 = 0u; p < cCount; p = p + 1u) {
            let packed = ptCoords[t.coordOffset + p];
            let px = cx + i32(packed & 0xFFFFu);
            let py = cy + i32(packed >> 16u);
            if (px >= 0 && px < DW && py >= 0 && py < DH) {
                let v = imgs[imgBase + u32(py * DW + px)];
                let tv = ptVals[t.valOffset + p];
                sum = sum + v;
                sumSq = sumSq + v * v;
                dotRaw = dotRaw + tv * v;
                sumTpl = sumTpl + tv;
                sumTplSq = sumTplSq + tv * tv;
                overlap = overlap + 1.0;
            }
        }

        if (overlap < minOverlap) {
            return vec2<f32>(-1.0, -1.0);
        }
        let invOv = 1.0 / overlap;
        var zR: f32 = -1.0;
        let dotR = dotRaw.x - (sum.x * invOv) * sumTpl.x;
        if (dotR > 0.0 && t.invStdR > 0.0) {
            let iStdR = sumSq.x - (sum.x * sum.x) * invOv;
            let tVarR = sumTplSq.x - (sumTpl.x * sumTpl.x) * invOv;
            if (iStdR >= 25.0 && tVarR >= 25.0) {
                zR = dotR / sqrt(tVarR * iStdR);
            }
        }
        var zD: f32 = -1.0;
        if (t.invStdD > 0.0) {
            let dotD = dotRaw.y - (sum.y * invOv) * sumTpl.y;
            if (dotD > 0.0) {
                let iStdD = sumSq.y - (sum.y * sum.y) * invOv;
                let tVarD = sumTplSq.y - (sumTpl.y * sumTpl.y) * invOv;
                if (iStdD >= 25.0 && tVarD >= 25.0) {
                    zD = dotD / sqrt(tVarD * iStdD);
                }
            }
        }
        return vec2<f32>(zR, zD);
    }
}

@compute @workgroup_size(64)
fn main(
    @builtin(workgroup_id) wgId: vec3<u32>,
    @builtin(local_invocation_id) localId: vec3<u32>
) {
    let taskIdx = wgId.x;
    let cardIdx = wgId.y;
    let lid = localId.x;
    let t = tasks[taskIdx];
    let imgBase = cardIdx * IMG_PIXELS;

    let nY = max(0, ((t.maxCY - t.minCY) / 2) + 1);
    let nX = 9;
    let totalPos = u32(nY * nX);

    var bestR: f32 = -1.0;
    var bestCXR: i32 = t.baseX1;
    var bestCYR: i32 = t.minCY;

    var bestD: f32 = -1.0;
    var bestCXD: i32 = t.baseX1;
    var bestCYD: i32 = t.minCY;

    // Pass 1: Stride-2 grid distributed across all 64 threads in the workgroup
    for (var pos: u32 = lid; pos < totalPos; pos = pos + 64u) {
        let yi = i32(pos) / nX;
        let xi = i32(pos) - yi * nX;
        let cy = t.minCY + yi * 2;
        let cx = (t.baseX1 - 8) + xi * 2;
        let scores = evalDualAt(t, imgBase, cx, cy);
        if (scores.x > bestR) {
            bestR = scores.x;
            bestCXR = cx;
            bestCYR = cy;
        }
        if (scores.y > bestD) {
            bestD = scores.y;
            bestCXD = cx;
            bestCYD = cy;
        }
    }

    shBestR[lid] = bestR;
    shCXR[lid] = bestCXR;
    shCYR[lid] = bestCYR;
    shBestD[lid] = bestD;
    shCXD[lid] = bestCXD;
    shCYD[lid] = bestCYD;
    workgroupBarrier();

    // Parallel tree reduction across 64 threads
    for (var step: u32 = 32u; step > 0u; step = step >> 1u) {
        if (lid < step) {
            if (shBestR[lid + step] > shBestR[lid]) {
                shBestR[lid] = shBestR[lid + step];
                shCXR[lid] = shCXR[lid + step];
                shCYR[lid] = shCYR[lid + step];
            }
            if (shBestD[lid + step] > shBestD[lid]) {
                shBestD[lid] = shBestD[lid + step];
                shCXD[lid] = shCXD[lid + step];
                shCYD[lid] = shCYD[lid + step];
            }
        }
        workgroupBarrier();
    }

    // Pass 2: 1px local 8-neighbor refinement in parallel (threads 0..8 for Raw, 9..17 for Det)
    let anchorR = shBestR[0];
    let anchorCXR = shCXR[0];
    let anchorCYR = shCYR[0];
    let anchorD = shBestD[0];
    let anchorCXD = shCXD[0];
    let anchorCYD = shCYD[0];

    var refR: f32 = -1.0;
    var refCXR: i32 = anchorCXR;
    var refCYR: i32 = anchorCYR;
    if (lid < 9u && lid != 4u && anchorR > 0.20) {
        let dcy = i32(lid / 3u) - 1;
        let dcx = i32(lid % 3u) - 1;
        let cy = anchorCYR + dcy;
        let cx = anchorCXR + dcx;
        if (cy >= t.minCY && cy <= t.maxCY && cx >= t.baseX1 - 8 && cx <= t.baseX1 + 8) {
            let sc = evalDualAt(t, imgBase, cx, cy);
            refR = sc.x;
            refCXR = cx;
            refCYR = cy;
        }
    }

    var refD: f32 = -1.0;
    var refCXD: i32 = anchorCXD;
    var refCYD: i32 = anchorCYD;
    if (lid >= 9u && lid < 18u && lid != 13u && t.invStdD > 0.0 && anchorD > 0.20) {
        let k = lid - 9u;
        let dcy = i32(k / 3u) - 1;
        let dcx = i32(k % 3u) - 1;
        let cy = anchorCYD + dcy;
        let cx = anchorCXD + dcx;
        if (cy >= t.minCY && cy <= t.maxCY && cx >= t.baseX1 - 8 && cx <= t.baseX1 + 8) {
            let sc = evalDualAt(t, imgBase, cx, cy);
            refD = sc.y;
            refCXD = cx;
            refCYD = cy;
        }
    }

    if (lid < 9u) {
        shBestR[lid] = select(refR, anchorR, lid == 4u);
        shCXR[lid] = refCXR;
        shCYR[lid] = refCYR;
    }
    if (lid >= 9u && lid < 18u) {
        let k = lid - 9u;
        shBestD[k] = select(refD, anchorD, k == 4u);
        shCXD[k] = refCXD;
        shCYD[k] = refCYD;
    }
    workgroupBarrier();

    if (lid == 0u) {
        var finalR = shBestR[4];
        var finalCXR = shCXR[4];
        var finalCYR = shCYR[4];
        for (var i: u32 = 0u; i < 9u; i = i + 1u) {
            if (shBestR[i] > finalR) {
                finalR = shBestR[i];
                finalCXR = shCXR[i];
                finalCYR = shCYR[i];
            }
        }

        var finalD = shBestD[4];
        var finalCXD = shCXD[4];
        var finalCYD = shCYD[4];
        for (var i: u32 = 0u; i < 9u; i = i + 1u) {
            if (shBestD[i] > finalD) {
                finalD = shBestD[i];
                finalCXD = shCXD[i];
                finalCYD = shCYD[i];
            }
        }

        let outIdx = cardIdx * arrayLength(&tasks) + taskIdx;
        results[outIdx] = OutResult(finalR, finalCXR, finalCYR, 0, finalD, finalCXD, finalCYD, 0);
    }
}
`;

if (typeof window !== 'undefined') {
    window.WebGPUCoarseMatcher = WebGPUCoarseMatcher;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { WebGPUCoarseMatcher };
}
