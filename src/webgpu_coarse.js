/**
 * Marvel Snap WebGPU Stage 1 (Coarse) + Stage 2 (Fine) ZNCC Accelerator
 *
 * Runs the exact same dual-channel (Raw + Row-Detrended) coarse grid search,
 * full-resolution fine refinement (scale 1.0 + 4 aspect-tolerance scales),
 * and dual-channel geometric mean scoring as src/wasm/matcher.ts + src/logo_matcher.js,
 * using 100%-coalesced 64-thread workgroup reductions across the GPU.
 *
 * Rare low-confidence slots (< 40%) automatically fall back to WASM Stage 3 Rescue.
 * Browsers without WebGPU fall back cleanly to the existing WASM SIMD workers.
 */

class WebGPUCoarseMatcher {
    constructor() {
        this.device = null;
        this.coarsePipeline = null;
        this.fineS1P1Pipe = null;
        this.fineS1P2Pipe = null;
        this.fineS1RedPipe = null;
        this.fineAutoP1Pipe = null;
        this.fineAutoP2Pipe = null;
        this.fineEvalDualPipe = null;
        this.isReady = false;

        this.templates = [];
        this.numTasks = 0;

        // Stage 1 GPU buffers
        this.tasksBuf = null;
        this.ptCoordsBuf = null;
        this.ptValsBuf = null;
        this.imgsBuf = null;
        this.outBuf = null;
        this.readbackBuf = null;
        this.coarseBindGroup = null;

        // Stage 2 GPU buffers
        this.fineTplMetaBuf = null;
        this.fineCoordsBuf = null;
        this.fineValsBuf = null;
        this.fineImgsBuf = null;
        this.fineCandsBuf = null;
        this.s1P1Buf = null;
        this.s1P2Buf = null;
        this.s1OutBuf = null;
        this.autoP1Buf = null;
        this.autoP2Buf = null;
        this.fineFinalOutBuf = null;
        this.fineReadbackBuf = null;
        this.fineCandsCap = 0;

        this.maxCards = 12;
        this._busy = false;
    }

    static isSupported() {
        return (typeof navigator !== 'undefined') && !!navigator.gpu;
    }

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
                console.warn('[WebGPU] Device lost, falling back to WASM:', info.message);
                this.isReady = false;
            });

            const WIDE_LOGO_MIN_WIDTH = 150;
            const dW = 120;
            const dH = 168;

            const tasksList = [];
            const coordChunks = [];
            const valChunks = [];
            let totalCoords = 0;
            let totalVals = 0;

            const fineMetaList = [];
            const fineCoordChunks = [];
            const fineValChunks = [];
            let totalFinePts = 0;

            const MAX_FINE = 32768;
            const tmpX = new Int16Array(MAX_FINE);
            const tmpY = new Int16Array(MAX_FINE);
            const tmpRaw = new Float32Array(MAX_FINE);
            const tmpDet = new Float32Array(MAX_FINE);
            const rowSum = new Float32Array(512);
            const rowCnt = new Int32Array(512);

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

                // --- Coarse 2x2 box downsample ---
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
                        cw: scw, ch: sch, minCY, maxCY, baseX1,
                        cCount: subCount, coordOffset, valOffset,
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

                // --- Full-resolution Fine point cloud ---
                let sIdx = 0;
                let sRawSum = 0;
                for (let y = 0; y < sh; y++) {
                    const rowOff = y * sw;
                    for (let x = 0; x < sw; x++) {
                        const idx = rowOff + x;
                        if ((maskBuf[idx >> 3] >> (idx & 7)) & 1) {
                            const val = sGray[idx];
                            if (y >= sh - 8 && val <= -115) continue;
                            tmpX[sIdx] = x;
                            tmpY[sIdx] = y;
                            tmpRaw[sIdx] = val;
                            sRawSum += val;
                            sIdx++;
                        }
                    }
                }

                let finePtOffset = totalFinePts;
                let finePtCount = 0;
                let sStd = 0, sInvStd = 0, sSumTpl = 0, sDetStd = 0, sDetInvStd = 0;
                if (sIdx >= 10) {
                    const finalMean = sRawSum / sIdx;
                    let finalStdSq = 0;
                    for (let y = 0; y < sh; y++) { rowSum[y] = 0; rowCnt[y] = 0; }
                    for (let i = 0; i < sIdx; i++) {
                        const v = tmpRaw[i] - finalMean;
                        tmpRaw[i] = v;
                        finalStdSq += v * v;
                        sSumTpl += v;
                        const y = tmpY[i];
                        rowSum[y] += v;
                        rowCnt[y]++;
                    }
                    sStd = Math.sqrt(finalStdSq);
                    sInvStd = sStd > 1e-3 ? (1.0 / sStd) : 0;

                    let sDetSum = 0;
                    for (let i = 0; i < sIdx; i++) {
                        const y = tmpY[i];
                        const rm = rowCnt[y] > 2 ? (rowSum[y] / rowCnt[y]) : 0;
                        const dv = tmpRaw[i] - rm;
                        tmpDet[i] = dv;
                        sDetSum += dv;
                    }
                    const sDetMean = sDetSum / sIdx;
                    let sDetStdSq = 0;
                    for (let i = 0; i < sIdx; i++) {
                        const dv = tmpDet[i] - sDetMean;
                        tmpDet[i] = dv;
                        sDetStdSq += dv * dv;
                    }
                    sDetStd = Math.sqrt(sDetStdSq);
                    sDetInvStd = sDetStd > 1e-3 ? (1.0 / sDetStd) : 0;

                    const fCoords = new Uint32Array(sIdx);
                    const fVals = new Float32Array(sIdx * 2);
                    for (let i = 0; i < sIdx; i++) {
                        fCoords[i] = (tmpX[i] & 0xFFFF) | ((tmpY[i] & 0xFFFF) << 16);
                        fVals[i << 1] = tmpRaw[i];
                        fVals[(i << 1) + 1] = tmpDet[i];
                    }
                    fineCoordChunks.push(fCoords);
                    fineValChunks.push(fVals);
                    finePtCount = sIdx;
                    totalFinePts += sIdx;
                }

                const tplIdx = this.templates.length;
                fineMetaList.push({
                    sw, sh, ptOffset: finePtOffset, ptCount: finePtCount,
                    sInvStd, sSumTpl, sDetInvStd, sStd, sDetStd
                });

                this.templates.push({
                    defId: cardId,
                    name: entry.name || cardId,
                    cost: entry.cost !== undefined ? entry.cost : 0,
                    power: entry.power !== undefined ? entry.power : 0,
                    tplIdx, sw, sh, hasDet, task100, task095, task105
                });
            }

            this.numTasks = tasksList.length;
            if (this.numTasks === 0) return false;

            const makeStorageBuf = (typedArr) => {
                const buf = device.createBuffer({
                    size: Math.max(16, (typedArr.byteLength + 3) & ~3),
                    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
                });
                device.queue.writeBuffer(buf, 0, typedArr);
                return buf;
            };

            // Stage 1 GPU buffers
            const tasksData = new ArrayBuffer(this.numTasks * 48);
            const tasksI32 = new Int32Array(tasksData);
            const tasksU32 = new Uint32Array(tasksData);
            const tasksF32 = new Float32Array(tasksData);
            for (let i = 0; i < this.numTasks; i++) {
                const t = tasksList[i];
                const b = i * 12;
                tasksI32[b + 0] = t.cw; tasksI32[b + 1] = t.ch;
                tasksI32[b + 2] = t.minCY; tasksI32[b + 3] = t.maxCY;
                tasksI32[b + 4] = t.baseX1; tasksU32[b + 5] = t.cCount;
                tasksU32[b + 6] = t.coordOffset; tasksU32[b + 7] = t.valOffset;
                tasksF32[b + 8] = t.invStdR; tasksF32[b + 9] = t.invStdD;
            }
            const allCoords = new Uint32Array(totalCoords);
            let cOff = 0;
            for (const ch of coordChunks) { allCoords.set(ch, cOff); cOff += ch.length; }
            const allVals = new Float32Array(totalVals * 2);
            let vOff = 0;
            for (const ch of valChunks) { allVals.set(ch, vOff); vOff += ch.length; }

            this.tasksBuf = makeStorageBuf(new Uint8Array(tasksData));
            this.ptCoordsBuf = makeStorageBuf(allCoords);
            this.ptValsBuf = makeStorageBuf(allVals);
            this.imgsBuf = device.createBuffer({ size: this.maxCards * 120 * 168 * 2 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            const outBytes = this.maxCards * this.numTasks * 32;
            this.outBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            this.readbackBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });

            // Stage 2 GPU buffers
            const fineMetaData = new ArrayBuffer(fineMetaList.length * 48);
            const fmI32 = new Int32Array(fineMetaData);
            const fmU32 = new Uint32Array(fineMetaData);
            const fmF32 = new Float32Array(fineMetaData);
            for (let i = 0; i < fineMetaList.length; i++) {
                const m = fineMetaList[i];
                const b = i * 12;
                fmI32[b + 0] = m.sw; fmI32[b + 1] = m.sh;
                fmU32[b + 2] = m.ptOffset; fmU32[b + 3] = m.ptCount;
                fmF32[b + 4] = m.sInvStd; fmF32[b + 5] = m.sSumTpl;
                fmF32[b + 6] = m.sDetInvStd; fmF32[b + 7] = m.sStd;
                fmF32[b + 8] = m.sDetStd;
            }
            const allFineCoords = new Uint32Array(totalFinePts);
            let fcOff = 0;
            for (const ch of fineCoordChunks) { allFineCoords.set(ch, fcOff); fcOff += ch.length; }
            const allFineVals = new Float32Array(totalFinePts * 2);
            let fvOff = 0;
            for (const ch of fineValChunks) { allFineVals.set(ch, fvOff); fvOff += ch.length; }

            this.fineTplMetaBuf = makeStorageBuf(new Uint8Array(fineMetaData));
            this.fineCoordsBuf = makeStorageBuf(allFineCoords);
            this.fineValsBuf = makeStorageBuf(allFineVals);
            this.fineImgsBuf = device.createBuffer({ size: this.maxCards * 240 * 336 * 2 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

            // Compile shaders
            const coarseMod = device.createShaderModule({ code: WebGPUCoarseMatcher.WGSL_COARSE });
            const fineMod = device.createShaderModule({ code: WebGPUCoarseMatcher.WGSL_FINE });
            const [cInfo, fInfo] = await Promise.all([coarseMod.getCompilationInfo(), fineMod.getCompilationInfo()]);
            const cErrs = cInfo.messages.filter(m => m.type === 'error');
            const fErrs = fInfo.messages.filter(m => m.type === 'error');
            if (cErrs.length > 0 || fErrs.length > 0) {
                console.warn('[WebGPU] WGSL compile errors:', { cErrs, fErrs });
                return false;
            }

            const [cPipe, s1p1, s1p2, s1red, ap1, ap2, evalPipe] = await Promise.all([
                device.createComputePipelineAsync({ layout: 'auto', compute: { module: coarseMod, entryPoint: 'main' } }),
                device.createComputePipelineAsync({ layout: 'auto', compute: { module: fineMod, entryPoint: 'fineS1P1Main' } }),
                device.createComputePipelineAsync({ layout: 'auto', compute: { module: fineMod, entryPoint: 'fineS1P2Main' } }),
                device.createComputePipelineAsync({ layout: 'auto', compute: { module: fineMod, entryPoint: 'fineS1ReduceMain' } }),
                device.createComputePipelineAsync({ layout: 'auto', compute: { module: fineMod, entryPoint: 'fineAutoP1Main' } }),
                device.createComputePipelineAsync({ layout: 'auto', compute: { module: fineMod, entryPoint: 'fineAutoP2Main' } }),
                device.createComputePipelineAsync({ layout: 'auto', compute: { module: fineMod, entryPoint: 'fineEvalDualMain' } })
            ]);

            this.coarsePipeline = cPipe;
            this.fineS1P1Pipe = s1p1;
            this.fineS1P2Pipe = s1p2;
            this.fineS1RedPipe = s1red;
            this.fineAutoP1Pipe = ap1;
            this.fineAutoP2Pipe = ap2;
            this.fineEvalDualPipe = evalPipe;

            this.coarseBindGroup = device.createBindGroup({
                layout: this.coarsePipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.tasksBuf } },
                    { binding: 1, resource: { buffer: this.ptCoordsBuf } },
                    { binding: 2, resource: { buffer: this.ptValsBuf } },
                    { binding: 3, resource: { buffer: this.imgsBuf } },
                    { binding: 4, resource: { buffer: this.outBuf } }
                ]
            });

            this.isReady = true;
            const totalMB = ((tasksData.byteLength + allCoords.byteLength + allVals.byteLength +
                fineMetaData.byteLength + allFineCoords.byteLength + allFineVals.byteLength) / (1024 * 1024)).toFixed(1);
            console.log(`[WebGPU] Coalesced Stage 1+2 Ready (${this.templates.length} templates, ${totalMB} MB shared GPU buffers) in ${(performance.now() - t0).toFixed(1)}ms`);
            return true;
        } catch (err) {
            console.warn('[WebGPU] Init failed, using WASM fallback:', err);
            this.isReady = false;
            return false;
        }
    }

    _ensureFineCandBuffers(numCands) {
        if (numCands <= this.fineCandsCap && this.fineCandsBuf) return;
        const cap = Math.max(numCands, 2560);
        for (const b of [this.fineCandsBuf, this.s1P1Buf, this.s1P2Buf, this.s1OutBuf, this.autoP1Buf, this.autoP2Buf, this.fineFinalOutBuf, this.fineReadbackBuf]) {
            if (b) b.destroy();
        }
        const d = this.device;
        this.fineCandsBuf = d.createBuffer({ size: cap * 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        this.s1P1Buf = d.createBuffer({ size: cap * 35 * 4, usage: GPUBufferUsage.STORAGE });
        this.s1P2Buf = d.createBuffer({ size: cap * 9 * 16, usage: GPUBufferUsage.STORAGE });
        this.s1OutBuf = d.createBuffer({ size: cap * 16, usage: GPUBufferUsage.STORAGE });
        this.autoP1Buf = d.createBuffer({ size: cap * 4 * 25 * 4, usage: GPUBufferUsage.STORAGE });
        this.autoP2Buf = d.createBuffer({ size: cap * 4 * 9 * 16, usage: GPUBufferUsage.STORAGE });
        this.fineFinalOutBuf = d.createBuffer({ size: cap * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        this.fineReadbackBuf = d.createBuffer({ size: cap * 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        this.fineCandsCap = cap;
    }

    async matchDeckFull(cardImages) {
        if (!this.isReady || !this.device || !cardImages || cardImages.length === 0 || cardImages.length > this.maxCards) {
            return null;
        }
        if (this._busy) return null;
        this._busy = true;

        try {
            const t0 = performance.now();
            const numCards = cardImages.length;
            const cW = 240, cH = 336, dW = 120, dH = 168;
            const packedDown = new Float32Array(numCards * dW * dH * 2);
            const packedFine = new Float32Array(numCards * cW * cH * 2);

            for (let c = 0; c < numCards; c++) {
                const cImg = cardImages[c].data;
                const fineBase = c * cW * cH * 2;
                for (let y = 0; y < cH; y++) {
                    const rowOff = y * cW;
                    let rSum = 0;
                    for (let x = 0; x < cW; x++) {
                        const idx = (rowOff + x) << 2;
                        const lum = 0.299 * cImg[idx] + 0.587 * cImg[idx + 1] + 0.114 * cImg[idx + 2];
                        packedFine[fineBase + ((rowOff + x) << 1)] = lum;
                        if (x >= 12 && x < cW - 12) rSum += lum;
                    }
                    const rMean = rSum / (cW - 24);
                    for (let x = 0; x < cW; x++) {
                        const pOff = fineBase + ((rowOff + x) << 1);
                        packedFine[pOff + 1] = packedFine[pOff] - rMean;
                    }
                }

                const downBase = c * dW * dH * 2;
                for (let y = 0; y < dH; y++) {
                    const y0 = y * 2;
                    const y1 = Math.min(cH - 1, y0 + 1);
                    const dstRow = y * dW;
                    for (let x = 0; x < dW; x++) {
                        const x0 = x * 2;
                        const x1 = Math.min(cW - 1, x0 + 1);
                        const i00 = fineBase + ((y0 * cW + x0) << 1);
                        const i01 = fineBase + ((y0 * cW + x1) << 1);
                        const i10 = fineBase + ((y1 * cW + x0) << 1);
                        const i11 = fineBase + ((y1 * cW + x1) << 1);
                        const dstIdx = downBase + ((dstRow + x) << 1);
                        packedDown[dstIdx] = (packedFine[i00] + packedFine[i01] + packedFine[i10] + packedFine[i11]) * 0.25;
                        packedDown[dstIdx + 1] = (packedFine[i00 + 1] + packedFine[i01 + 1] + packedFine[i10 + 1] + packedFine[i11 + 1]) * 0.25;
                    }
                }
            }

            // --- STAGE 1: Coarse GPU dispatch ---
            const outBytes = numCards * this.numTasks * 32;
            this.device.queue.writeBuffer(this.imgsBuf, 0, packedDown);
            this.device.queue.writeBuffer(this.fineImgsBuf, 0, packedFine);

            let encoder = this.device.createCommandEncoder();
            let pass = encoder.beginComputePass();
            pass.setPipeline(this.coarsePipeline);
            pass.setBindGroup(0, this.coarseBindGroup);
            pass.dispatchWorkgroups(this.numTasks, numCards, 1);
            pass.end();
            encoder.copyBufferToBuffer(this.outBuf, 0, this.readbackBuf, 0, outBytes);
            this.device.queue.submit([encoder.finish()]);

            await this.readbackBuf.mapAsync(GPUMapMode.READ, 0, outBytes);
            const coarseCopy = this.readbackBuf.getMappedRange(0, outBytes).slice(0);
            this.readbackBuf.unmap();
            const tStage1 = performance.now();

            const outF32 = new Float32Array(coarseCopy);
            const outI32 = new Int32Array(coarseCopy);

            const perCardCoarse = new Array(numCards);
            const flatCands = [];

            for (let c = 0; c < numCards; c++) {
                const rawCoarseScores = [];
                const detCoarseScores = [];
                const cardTaskBase = c * this.numTasks;

                for (let i = 0; i < this.templates.length; i++) {
                    const t = this.templates[i];
                    const b100 = (cardTaskBase + t.task100) * 8;

                    let rScore = outF32[b100 + 0], rCX = outI32[b100 + 1], rCY = outI32[b100 + 2], rScaled = false, rScale = 1.0;
                    let dScore = outF32[b100 + 4], dCX = outI32[b100 + 5], dCY = outI32[b100 + 6], dScaled = false, dScale = 1.0;

                    if (t.task095 >= 0) {
                        const b095 = (cardTaskBase + t.task095) * 8;
                        if (rScore < 0.45 && outF32[b095 + 0] > rScore) {
                            rScore = outF32[b095 + 0]; rCX = outI32[b095 + 1]; rCY = outI32[b095 + 2]; rScaled = true; rScale = 0.95;
                        }
                        if (t.hasDet && dScore < 0.40 && outF32[b095 + 4] > dScore) {
                            dScore = outF32[b095 + 4]; dCX = outI32[b095 + 5]; dCY = outI32[b095 + 6]; dScaled = true; dScale = 0.95;
                        }
                    }
                    if (t.task105 >= 0 && rScore < 0.45) {
                        const b105 = (cardTaskBase + t.task105) * 8;
                        if (outF32[b105 + 0] > rScore) {
                            rScore = outF32[b105 + 0]; rCX = outI32[b105 + 1]; rCY = outI32[b105 + 2]; rScaled = true; rScale = 1.05;
                        }
                    }

                    rawCoarseScores.push({ defId: t.defId, tpl: t, coarseZNCC: rScore, bestCX: rCX, bestCY: rCY, scaledCoarse: rScaled, coarseScale: rScale });
                    if (t.hasDet) {
                        detCoarseScores.push({ defId: t.defId, tpl: t, coarseZNCC: dScore, bestCX: dCX, bestCY: dCY, scaledCoarse: dScaled, coarseScale: dScale });
                    }
                }

                rawCoarseScores.sort((a, b) => b.coarseZNCC - a.coarseZNCC);
                detCoarseScores.sort((a, b) => b.coarseZNCC - a.coarseZNCC);
                perCardCoarse[c] = { rawCoarseScores, detCoarseScores };

                const topRaw = rawCoarseScores.slice(0, 120);
                const topDet = detCoarseScores.slice(0, 80);
                const rawByDef = new Map();
                const cardCands = [];
                for (const item of topRaw) { rawByDef.set(item.defId, item); cardCands.push({ ...item, isDet: false }); }
                for (const item of topDet) {
                    const existing = rawByDef.get(item.defId);
                    if (!existing || Math.abs(existing.bestCX - item.bestCX) > 3 || Math.abs(existing.bestCY - item.bestCY) > 3 || existing.coarseScale !== item.coarseScale) {
                        cardCands.push({ ...item, isDet: true });
                    }
                }
                for (let k = 0; k < cardCands.length; k++) {
                    const item = cardCands[k];
                    const rankInChannel = item.isDet ? (k - topRaw.length) : k;
                    flatCands.push({ cardIdx: c, ...item, rankInChannel });
                }
            }

            // --- STAGE 2: 100%-Coalesced 64-thread GPU Fine Refinement ---
            const numCands = flatCands.length;
            this._ensureFineCandBuffers(numCands);

            const candsBufData = new ArrayBuffer(numCands * 48);
            const cU32 = new Uint32Array(candsBufData);
            const cI32 = new Int32Array(candsBufData);
            const cF32 = new Float32Array(candsBufData);
            for (let i = 0; i < numCands; i++) {
                const fc = flatCands[i];
                const b = i * 12;
                const fineBaseX = fc.bestCX * 2;
                const fineBaseY = fc.bestCY * 2;
                cU32[b + 0] = fc.cardIdx;
                cU32[b + 1] = fc.tpl.tplIdx;
                cI32[b + 2] = fineBaseX;
                cI32[b + 3] = fineBaseY;
                cI32[b + 4] = fineBaseX + Math.round(fc.tpl.sw * (fc.coarseScale - 1.0) * 0.5);
                cI32[b + 5] = fineBaseY + Math.round(fc.tpl.sh * (fc.coarseScale - 1.0) * 0.5);
                cF32[b + 6] = fc.coarseScale;
                cF32[b + 7] = fc.coarseZNCC;
                cU32[b + 8] = fc.isDet ? 1 : 0;
                cI32[b + 9] = fc.rankInChannel;
                cU32[b + 10] = fc.scaledCoarse ? 1 : 0;
                cU32[b + 11] = numCands;
            }
            this.device.queue.writeBuffer(this.fineCandsBuf, 0, new Uint8Array(candsBufData));

            const d = this.device;
            const bgS1P1 = d.createBindGroup({
                layout: this.fineS1P1Pipe.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.fineTplMetaBuf } },
                    { binding: 1, resource: { buffer: this.fineCoordsBuf } },
                    { binding: 2, resource: { buffer: this.fineValsBuf } },
                    { binding: 3, resource: { buffer: this.fineImgsBuf } },
                    { binding: 4, resource: { buffer: this.fineCandsBuf } },
                    { binding: 5, resource: { buffer: this.s1P1Buf } }
                ]
            });
            const bgS1P2 = d.createBindGroup({
                layout: this.fineS1P2Pipe.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.fineTplMetaBuf } },
                    { binding: 1, resource: { buffer: this.fineCoordsBuf } },
                    { binding: 2, resource: { buffer: this.fineValsBuf } },
                    { binding: 3, resource: { buffer: this.fineImgsBuf } },
                    { binding: 4, resource: { buffer: this.fineCandsBuf } },
                    { binding: 5, resource: { buffer: this.s1P1Buf } },
                    { binding: 6, resource: { buffer: this.s1P2Buf } }
                ]
            });
            const bgS1Red = d.createBindGroup({
                layout: this.fineS1RedPipe.getBindGroupLayout(0),
                entries: [
                    { binding: 4, resource: { buffer: this.fineCandsBuf } },
                    { binding: 6, resource: { buffer: this.s1P2Buf } },
                    { binding: 7, resource: { buffer: this.s1OutBuf } }
                ]
            });
            const bgAutoP1 = d.createBindGroup({
                layout: this.fineAutoP1Pipe.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.fineTplMetaBuf } },
                    { binding: 1, resource: { buffer: this.fineCoordsBuf } },
                    { binding: 2, resource: { buffer: this.fineValsBuf } },
                    { binding: 3, resource: { buffer: this.fineImgsBuf } },
                    { binding: 4, resource: { buffer: this.fineCandsBuf } },
                    { binding: 7, resource: { buffer: this.s1OutBuf } },
                    { binding: 8, resource: { buffer: this.autoP1Buf } }
                ]
            });
            const bgAutoP2 = d.createBindGroup({
                layout: this.fineAutoP2Pipe.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.fineTplMetaBuf } },
                    { binding: 1, resource: { buffer: this.fineCoordsBuf } },
                    { binding: 2, resource: { buffer: this.fineValsBuf } },
                    { binding: 3, resource: { buffer: this.fineImgsBuf } },
                    { binding: 4, resource: { buffer: this.fineCandsBuf } },
                    { binding: 7, resource: { buffer: this.s1OutBuf } },
                    { binding: 8, resource: { buffer: this.autoP1Buf } },
                    { binding: 9, resource: { buffer: this.autoP2Buf } }
                ]
            });
            const bgEval = d.createBindGroup({
                layout: this.fineEvalDualPipe.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.fineTplMetaBuf } },
                    { binding: 1, resource: { buffer: this.fineCoordsBuf } },
                    { binding: 2, resource: { buffer: this.fineValsBuf } },
                    { binding: 3, resource: { buffer: this.fineImgsBuf } },
                    { binding: 4, resource: { buffer: this.fineCandsBuf } },
                    { binding: 7, resource: { buffer: this.s1OutBuf } },
                    { binding: 9, resource: { buffer: this.autoP2Buf } },
                    { binding: 10, resource: { buffer: this.fineFinalOutBuf } }
                ]
            });

            const fineOutBytes = numCands * 32;
            encoder = d.createCommandEncoder();
            pass = encoder.beginComputePass();

            pass.setPipeline(this.fineS1P1Pipe);
            pass.setBindGroup(0, bgS1P1);
            pass.dispatchWorkgroups(numCands, 35, 1);

            pass.setPipeline(this.fineS1P2Pipe);
            pass.setBindGroup(0, bgS1P2);
            pass.dispatchWorkgroups(numCands, 9, 1);

            pass.setPipeline(this.fineS1RedPipe);
            pass.setBindGroup(0, bgS1Red);
            pass.dispatchWorkgroups(Math.ceil(numCands / 64), 1, 1);

            pass.setPipeline(this.fineAutoP1Pipe);
            pass.setBindGroup(0, bgAutoP1);
            pass.dispatchWorkgroups(numCands, 25, 4);

            pass.setPipeline(this.fineAutoP2Pipe);
            pass.setBindGroup(0, bgAutoP2);
            pass.dispatchWorkgroups(numCands, 9, 4);

            pass.setPipeline(this.fineEvalDualPipe);
            pass.setBindGroup(0, bgEval);
            pass.dispatchWorkgroups(numCands, 1, 1);

            pass.end();
            encoder.copyBufferToBuffer(this.fineFinalOutBuf, 0, this.fineReadbackBuf, 0, fineOutBytes);
            d.queue.submit([encoder.finish()]);

            await this.fineReadbackBuf.mapAsync(GPUMapMode.READ, 0, fineOutBytes);
            const fineCopy = this.fineReadbackBuf.getMappedRange(0, fineOutBytes).slice(0);
            this.fineReadbackBuf.unmap();

            const fOutF32 = new Float32Array(fineCopy);
            const fOutI32 = new Int32Array(fineCopy);

            const perCardMaps = Array.from({ length: numCards }, () => new Map());
            for (let i = 0; i < numCands; i++) {
                const fc = flatCands[i];
                const b = i * 8;
                const finalScore = fOutF32[b + 0];
                const m = perCardMaps[fc.cardIdx];
                const prev = m.get(fc.defId);
                if (!prev || finalScore > prev.score) {
                    m.set(fc.defId, {
                        card: { cardDefId: fc.tpl.defId, name: fc.tpl.name, cost: fc.tpl.cost, power: fc.tpl.power },
                        score: finalScore,
                        rawZNCC: fOutF32[b + 1],
                        detZNCC: fOutF32[b + 2],
                        bestScale: fOutF32[b + 3],
                        coarseScore: fc.coarseZNCC,
                        x: fOutI32[b + 4],
                        y: fOutI32[b + 5]
                    });
                }
            }

            const results = new Array(numCards);
            for (let c = 0; c < numCards; c++) {
                const ranked = Array.from(perCardMaps[c].values());
                ranked.sort((a, b) => b.score - a.score);
                const needsRescue = (ranked.length === 0 || ranked[0].score < 0.40);
                let coarse = null;
                if (needsRescue) {
                    coarse = {
                        rawCoarseScores: perCardCoarse[c].rawCoarseScores.map(({ tpl, ...rest }) => rest),
                        detCoarseScores: perCardCoarse[c].detCoarseScores.map(({ tpl, ...rest }) => rest)
                    };
                }
                results[c] = { ranked, needsRescue, coarse };
            }

            const tEnd = performance.now();
            console.log(`[WebGPU] Coalesced Stage 1+2 for ${numCards} cards finished in ${(tEnd - t0).toFixed(1)}ms (Stage 1: ${(tStage1 - t0).toFixed(1)}ms, Stage 2: ${(tEnd - tStage1).toFixed(1)}ms)`);
            return results;
        } catch (err) {
            console.warn('[WebGPU] Full dispatch failed, falling back to WASM:', err);
            return null;
        } finally {
            this._busy = false;
        }
    }
}

WebGPUCoarseMatcher.WGSL_COARSE = /* wgsl */`
struct Task {
    cw: i32, ch: i32, minCY: i32, maxCY: i32, baseX1: i32,
    cCount: u32, coordOffset: u32, valOffset: u32,
    invStdR: f32, invStdD: f32, pad0: u32, pad1: u32,
};
struct OutResult {
    bestR: f32, bestCXR: i32, bestCYR: i32, pad0: i32,
    bestD: f32, bestCXD: i32, bestCYD: i32, pad1: i32,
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
            sum = sum + v; sumSq = sumSq + v * v; dotRaw = dotRaw + tv * v;
        }
        var zR: f32 = -1.0;
        if (dotRaw.x > 0.0 && t.invStdR > 0.0) {
            let iStdR = sumSq.x - (sum.x * sum.x) * invCount;
            if (iStdR >= 25.0) { zR = (dotRaw.x * t.invStdR) / sqrt(iStdR); }
        }
        var zD: f32 = -1.0;
        if (dotRaw.y > 0.0 && t.invStdD > 0.0) {
            let iStdD = sumSq.y - (sum.y * sum.y) * invCount;
            if (iStdD >= 25.0) { zD = (dotRaw.y * t.invStdD) / sqrt(iStdD); }
        }
        return vec2<f32>(zR, zD);
    } else {
        var sum = vec2<f32>(0.0, 0.0); var sumSq = vec2<f32>(0.0, 0.0); var dotRaw = vec2<f32>(0.0, 0.0);
        var sumTpl = vec2<f32>(0.0, 0.0); var sumTplSq = vec2<f32>(0.0, 0.0); var overlap: f32 = 0.0;
        for (var p: u32 = 0u; p < cCount; p = p + 1u) {
            let packed = ptCoords[t.coordOffset + p];
            let px = cx + i32(packed & 0xFFFFu);
            let py = cy + i32(packed >> 16u);
            if (px >= 0 && px < DW && py >= 0 && py < DH) {
                let v = imgs[imgBase + u32(py * DW + px)];
                let tv = ptVals[t.valOffset + p];
                sum = sum + v; sumSq = sumSq + v * v; dotRaw = dotRaw + tv * v;
                sumTpl = sumTpl + tv; sumTplSq = sumTplSq + tv * tv; overlap = overlap + 1.0;
            }
        }
        if (overlap < minOverlap) { return vec2<f32>(-1.0, -1.0); }
        let invOv = 1.0 / overlap;
        var zR: f32 = -1.0;
        let dotR = dotRaw.x - (sum.x * invOv) * sumTpl.x;
        if (dotR > 0.0 && t.invStdR > 0.0) {
            let iStdR = sumSq.x - (sum.x * sum.x) * invOv;
            let tVarR = sumTplSq.x - (sumTpl.x * sumTpl.x) * invOv;
            if (iStdR >= 25.0 && tVarR >= 25.0) { zR = dotR / sqrt(tVarR * iStdR); }
        }
        var zD: f32 = -1.0;
        if (t.invStdD > 0.0) {
            let dotD = dotRaw.y - (sum.y * invOv) * sumTpl.y;
            if (dotD > 0.0) {
                let iStdD = sumSq.y - (sum.y * sum.y) * invOv;
                let tVarD = sumTplSq.y - (sumTpl.y * sumTpl.y) * invOv;
                if (iStdD >= 25.0 && tVarD >= 25.0) { zD = dotD / sqrt(tVarD * iStdD); }
            }
        }
        return vec2<f32>(zR, zD);
    }
}

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wgId: vec3<u32>, @builtin(local_invocation_id) localId: vec3<u32>) {
    let taskIdx = wgId.x; let cardIdx = wgId.y; let lid = localId.x;
    let t = tasks[taskIdx]; let imgBase = cardIdx * IMG_PIXELS;
    let nY = max(0, ((t.maxCY - t.minCY) / 2) + 1);
    let nX = 9; let totalPos = u32(nY * nX);

    var bestR: f32 = -1.0; var bestCXR: i32 = t.baseX1; var bestCYR: i32 = t.minCY;
    var bestD: f32 = -1.0; var bestCXD: i32 = t.baseX1; var bestCYD: i32 = t.minCY;

    for (var pos: u32 = lid; pos < totalPos; pos = pos + 64u) {
        let yi = i32(pos) / nX; let xi = i32(pos) - yi * nX;
        let cy = t.minCY + yi * 2; let cx = (t.baseX1 - 8) + xi * 2;
        let scores = evalDualAt(t, imgBase, cx, cy);
        if (scores.x > bestR) { bestR = scores.x; bestCXR = cx; bestCYR = cy; }
        if (scores.y > bestD) { bestD = scores.y; bestCXD = cx; bestCYD = cy; }
    }

    shBestR[lid] = bestR; shCXR[lid] = bestCXR; shCYR[lid] = bestCYR;
    shBestD[lid] = bestD; shCXD[lid] = bestCXD; shCYD[lid] = bestCYD;
    workgroupBarrier();

    for (var step: u32 = 32u; step > 0u; step = step >> 1u) {
        if (lid < step) {
            if (shBestR[lid + step] > shBestR[lid]) { shBestR[lid] = shBestR[lid + step]; shCXR[lid] = shCXR[lid + step]; shCYR[lid] = shCYR[lid + step]; }
            if (shBestD[lid + step] > shBestD[lid]) { shBestD[lid] = shBestD[lid + step]; shCXD[lid] = shCXD[lid + step]; shCYD[lid] = shCYD[lid + step]; }
        }
        workgroupBarrier();
    }

    let anchorR = shBestR[0]; let anchorCXR = shCXR[0]; let anchorCYR = shCYR[0];
    let anchorD = shBestD[0]; let anchorCXD = shCXD[0]; let anchorCYD = shCYD[0];

    var refR: f32 = -1.0; var refCXR: i32 = anchorCXR; var refCYR: i32 = anchorCYR;
    if (lid < 9u && lid != 4u && anchorR > 0.20) {
        let cy = anchorCYR + i32(lid / 3u) - 1; let cx = anchorCXR + i32(lid % 3u) - 1;
        if (cy >= t.minCY && cy <= t.maxCY && cx >= t.baseX1 - 8 && cx <= t.baseX1 + 8) {
            refR = evalDualAt(t, imgBase, cx, cy).x; refCXR = cx; refCYR = cy;
        }
    }
    var refD: f32 = -1.0; var refCXD: i32 = anchorCXD; var refCYD: i32 = anchorCYD;
    if (lid >= 9u && lid < 18u && lid != 13u && t.invStdD > 0.0 && anchorD > 0.20) {
        let k = lid - 9u;
        let cy = anchorCYD + i32(k / 3u) - 1; let cx = anchorCXD + i32(k % 3u) - 1;
        if (cy >= t.minCY && cy <= t.maxCY && cx >= t.baseX1 - 8 && cx <= t.baseX1 + 8) {
            refD = evalDualAt(t, imgBase, cx, cy).y; refCXD = cx; refCYD = cy;
        }
    }
    if (lid < 9u) { shBestR[lid] = select(refR, anchorR, lid == 4u); shCXR[lid] = refCXR; shCYR[lid] = refCYR; }
    if (lid >= 9u && lid < 18u) { let k = lid - 9u; shBestD[k] = select(refD, anchorD, k == 4u); shCXD[k] = refCXD; shCYD[k] = refCYD; }
    workgroupBarrier();

    if (lid == 0u) {
        var finalR = shBestR[4]; var finalCXR = shCXR[4]; var finalCYR = shCYR[4];
        for (var i: u32 = 0u; i < 9u; i = i + 1u) { if (shBestR[i] > finalR) { finalR = shBestR[i]; finalCXR = shCXR[i]; finalCYR = shCYR[i]; } }
        var finalD = shBestD[4]; var finalCXD = shCXD[4]; var finalCYD = shCYD[4];
        for (var i: u32 = 0u; i < 9u; i = i + 1u) { if (shBestD[i] > finalD) { finalD = shBestD[i]; finalCXD = shCXD[i]; finalCYD = shCYD[i]; } }
        results[cardIdx * arrayLength(&tasks) + taskIdx] = OutResult(finalR, finalCXR, finalCYR, 0, finalD, finalCXD, finalCYD, 0);
    }
}
`;

WebGPUCoarseMatcher.WGSL_FINE = /* wgsl */`
struct FineTplMeta {
    sw: i32, sh: i32, ptOffset: u32, ptCount: u32,
    sInvStd: f32, sSumTpl: f32, sDetInvStd: f32, sStd: f32, sDetStd: f32,
    pad0: u32, pad1: u32, pad2: u32,
};
struct FineCand {
    cardIdx: u32, tplIdx: u32,
    fineBaseX: i32, fineBaseY: i32, fineBaseX1: i32, fineBaseY1: i32,
    coarseScale: f32, coarseZNCC: f32, isDet: u32, rankInChannel: i32, scaledCoarse: u32, numCands: u32,
};
struct ScaleOut {
    score: f32, x: i32, y: i32, pad: i32,
};
struct FinalOut {
    finalScore: f32, zRaw: f32, zDet: f32, bestScale: f32, bestX: i32, bestY: i32, pad0: i32, pad1: i32,
};

@group(0) @binding(0) var<storage, read> tplMeta: array<FineTplMeta>;
@group(0) @binding(1) var<storage, read> fineCoords: array<u32>;
@group(0) @binding(2) var<storage, read> fineVals: array<vec2<f32>>;
@group(0) @binding(3) var<storage, read> fineImgs: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read> cands: array<FineCand>;
@group(0) @binding(5) var<storage, read_write> s1P1: array<f32>;
@group(0) @binding(6) var<storage, read_write> s1P2: array<ScaleOut>;
@group(0) @binding(7) var<storage, read_write> s1Out: array<ScaleOut>;
@group(0) @binding(8) var<storage, read_write> autoP1: array<f32>;
@group(0) @binding(9) var<storage, read_write> autoP2: array<ScaleOut>;
@group(0) @binding(10) var<storage, read_write> finalOut: array<FinalOut>;

const CW: i32 = 240;
const CH: i32 = 336;
const FINE_IMG_PIXELS: u32 = 80640u;
const MAX_BASELINE_Y: i32 = 350;

var<workgroup> redA: array<vec4<f32>, 64>; // sum, sumSq, dotRaw, sumTpl (or R0 in evalDual)
var<workgroup> redB: array<vec4<f32>, 64>; // sumTplSq, overlap, 0, 0 (or D0 in evalDual)
var<workgroup> redC: array<vec3<f32>, 64>; // T2 in evalDual

fn jsRound(x: f32) -> i32 {
    return i32(floor(x + 0.5));
}

// 64-thread coalesced Scale 1.0 ZNCC evaluation at a single (cx, cy) — uniform control flow for workgroupBarrier
fn coopFine1At(valid: bool, m: FineTplMeta, imgBase: u32, cx: i32, cy: i32, isDet: bool, lid: u32) -> f32 {
    let sCount = m.ptCount;
    let unclipped = (cy >= 0 && cy + m.sh < CH && cx >= 0 && cx + m.sw < CW);
    var sum: f32 = 0.0; var sumSq: f32 = 0.0; var dotRaw: f32 = 0.0;
    var sumTpl: f32 = 0.0; var sumTplSq: f32 = 0.0; var overlap: f32 = 0.0;

    if (valid) {
        if (unclipped) {
            let baseIdx = cy * CW + cx;
            for (var p: u32 = lid; p < sCount; p = p + 64u) {
                let packed = fineCoords[m.ptOffset + p];
                let px = i32(packed & 0xFFFFu);
                let py = i32(packed >> 16u);
                let imgV = fineImgs[imgBase + u32(baseIdx + py * CW + px)];
                let tplV = fineVals[m.ptOffset + p];
                let v = select(imgV.x, imgV.y, isDet);
                let t = select(tplV.x, tplV.y, isDet);
                sum = sum + v; sumSq = sumSq + v * v; dotRaw = dotRaw + t * v;
            }
        } else {
            for (var p: u32 = lid; p < sCount; p = p + 64u) {
                let packed = fineCoords[m.ptOffset + p];
                let px = cx + i32(packed & 0xFFFFu);
                let py = cy + i32(packed >> 16u);
                if (px >= 0 && px < CW && py >= 0 && py < CH) {
                    let imgV = fineImgs[imgBase + u32(py * CW + px)];
                    let tplV = fineVals[m.ptOffset + p];
                    let v = select(imgV.x, imgV.y, isDet);
                    let t = select(tplV.x, tplV.y, isDet);
                    sum = sum + v; sumSq = sumSq + v * v; dotRaw = dotRaw + t * v;
                    sumTpl = sumTpl + t; sumTplSq = sumTplSq + t * t; overlap = overlap + 1.0;
                }
            }
        }
    }

    redA[lid] = vec4<f32>(sum, sumSq, dotRaw, sumTpl);
    redB[lid] = vec4<f32>(sumTplSq, overlap, 0.0, 0.0);
    workgroupBarrier();

    for (var step: u32 = 32u; step > 0u; step = step >> 1u) {
        if (lid < step) {
            redA[lid] = redA[lid] + redA[lid + step];
            redB[lid] = redB[lid] + redB[lid + step];
        }
        workgroupBarrier();
    }

    if (lid != 0u || !valid) { return -1.0; }
    let a = redA[0]; let b = redB[0];
    if (unclipped) {
        let invCount = 1.0 / f32(sCount);
        let sSumTpl = select(m.sSumTpl, 0.0, isDet);
        let sInvStd = select(m.sInvStd, m.sDetInvStd, isDet);
        let dot = a.z - (a.x * invCount) * sSumTpl;
        if (dot <= 0.0 || sInvStd <= 0.0) { return -1.0; }
        let iStd = a.y - (a.x * a.x) * invCount;
        if (iStd < 50.0) { return -1.0; }
        return (dot * sInvStd) / sqrt(iStd);
    } else {
        if (b.y < f32(sCount) * 0.78) { return -1.0; }
        let invOv = 1.0 / b.y;
        let dot = a.z - (a.x * invOv) * a.w;
        if (dot <= 0.0) { return -1.0; }
        let iStd = a.y - (a.x * a.x) * invOv;
        if (iStd < 50.0) { return -1.0; }
        let tVar = b.x - (a.w * a.w) * invOv;
        if (tVar < 50.0) { return -1.0; }
        return dot / sqrt(tVar * iStd);
    }
}

// 64-thread coalesced scaled ZNCC evaluation at a single (cx, cy) — uniform control flow for workgroupBarrier
fn coopFineScaledAt(valid: bool, m: FineTplMeta, imgBase: u32, cx: i32, cy: i32, scale: f32, pStep: u32, minOv: f32, isDet: bool, lid: u32) -> f32 {
    let sCount = m.ptCount;
    var sum: f32 = 0.0; var sumSq: f32 = 0.0; var dotRaw: f32 = 0.0;
    var sumTpl: f32 = 0.0; var sumTplSq: f32 = 0.0; var overlap: f32 = 0.0;

    if (valid) {
        let stride = 64u * pStep;
        for (var p: u32 = lid * pStep; p < sCount; p = p + stride) {
            let packed = fineCoords[m.ptOffset + p];
            let px = cx + jsRound(f32(packed & 0xFFFFu) * scale);
            let py = cy + jsRound(f32(packed >> 16u) * scale);
            if (px >= 0 && px < CW && py >= 0 && py < CH) {
                let imgV = fineImgs[imgBase + u32(py * CW + px)];
                let tplV = fineVals[m.ptOffset + p];
                let v = select(imgV.x, imgV.y, isDet);
                let t = select(tplV.x, tplV.y, isDet);
                sum = sum + v; sumSq = sumSq + v * v; dotRaw = dotRaw + t * v;
                sumTpl = sumTpl + t; sumTplSq = sumTplSq + t * t; overlap = overlap + 1.0;
            }
        }
    }

    redA[lid] = vec4<f32>(sum, sumSq, dotRaw, sumTpl);
    redB[lid] = vec4<f32>(sumTplSq, overlap, 0.0, 0.0);
    workgroupBarrier();

    for (var step: u32 = 32u; step > 0u; step = step >> 1u) {
        if (lid < step) {
            redA[lid] = redA[lid] + redA[lid + step];
            redB[lid] = redB[lid] + redB[lid + step];
        }
        workgroupBarrier();
    }

    if (lid != 0u || !valid) { return -1.0; }
    let a = redA[0]; let b = redB[0];
    if (b.y < minOv) { return -1.0; }
    let invOv = 1.0 / b.y;
    let dot = a.z - (a.x * invOv) * a.w;
    if (dot <= 0.0) { return -1.0; }
    let iStd = a.y - (a.x * a.x) * invOv;
    if (iStd < 50.0) { return -1.0; }
    let tVar = b.x - (a.w * a.w) * invOv;
    if (tVar < 50.0) { return -1.0; }
    return dot / sqrt(tVar * iStd);
}

// Dispatch (numCands, 35, 1)
@compute @workgroup_size(64)
fn fineS1P1Main(@builtin(workgroup_id) wgId: vec3<u32>, @builtin(local_invocation_id) localId: vec3<u32>) {
    let cid = wgId.x; let posIdx = wgId.y; let lid = localId.x;
    let cand = cands[cid]; let m = tplMeta[cand.tplIdx];
    let yi = i32(posIdx / 7u); let xi = i32(posIdx % 7u);
    let cy = cand.fineBaseY1 - 4 + yi * 2;
    let cx = cand.fineBaseX1 - 6 + xi * 2;

    let valid = (m.ptCount >= 10u && cy + m.sh <= MAX_BASELINE_Y);
    let sc = coopFine1At(valid, m, cand.cardIdx * FINE_IMG_PIXELS, cx, cy, cand.isDet != 0u, lid);
    if (lid == 0u) { s1P1[cid * 35u + posIdx] = sc; }
}

// Dispatch (numCands, 9, 1)
@compute @workgroup_size(64)
fn fineS1P2Main(@builtin(workgroup_id) wgId: vec3<u32>, @builtin(local_invocation_id) localId: vec3<u32>) {
    let cid = wgId.x; let nIdx = wgId.y; let lid = localId.x;
    let cand = cands[cid]; let m = tplMeta[cand.tplIdx];

    var bestS: f32 = -1.0; var bestPos: u32 = 17u;
    let baseOff = cid * 35u;
    for (var i: u32 = 0u; i < 35u; i = i + 1u) {
        let v = s1P1[baseOff + i];
        if (v > bestS) { bestS = v; bestPos = i; }
    }
    let anchorY = cand.fineBaseY1 - 4 + i32(bestPos / 7u) * 2;
    let anchorX = cand.fineBaseX1 - 6 + i32(bestPos % 7u) * 2;
    let rcy = anchorY + i32(nIdx / 3u) - 1;
    let rcx = anchorX + i32(nIdx % 3u) - 1;

    let valid = (nIdx != 4u && bestS > 0.08 && m.ptCount >= 10u &&
                 rcy >= cand.fineBaseY1 - 4 && rcy <= cand.fineBaseY1 + 4 && rcy + m.sh <= MAX_BASELINE_Y &&
                 rcx >= cand.fineBaseX1 - 6 && rcx <= cand.fineBaseX1 + 6);
    let sc = coopFine1At(valid, m, cand.cardIdx * FINE_IMG_PIXELS, rcx, rcy, cand.isDet != 0u, lid);
    if (lid == 0u) {
        if (nIdx == 4u) {
            s1P2[cid * 9u + 4u] = ScaleOut(bestS, anchorX, anchorY, 0);
        } else {
            s1P2[cid * 9u + nIdx] = ScaleOut(sc, rcx, rcy, 0);
        }
    }
}

// Dispatch (ceil(numCands/64), 1, 1)
@compute @workgroup_size(64)
fn fineS1ReduceMain(@builtin(global_invocation_id) gid: vec3<u32>) {
    let cid = gid.x;
    if (cid >= arrayLength(&cands)) { return; }
    let base = cid * 9u;
    var best = s1P2[base + 4u];
    for (var i: u32 = 0u; i < 9u; i = i + 1u) {
        let v = s1P2[base + i];
        if (v.score > best.score) { best = v; }
    }
    s1Out[cid] = best;
}

// Dispatch (numCands, 25, 4)
@compute @workgroup_size(64)
fn fineAutoP1Main(@builtin(workgroup_id) wgId: vec3<u32>, @builtin(local_invocation_id) localId: vec3<u32>) {
    let cid = wgId.x; let posIdx = wgId.y; let scaleIdx = wgId.z; let lid = localId.x;
    let cand = cands[cid]; let m = tplMeta[cand.tplIdx];
    let outIdx = (cid * 4u + scaleIdx) * 25u + posIdx;

    let base100 = s1Out[cid].score;
    let needsScale = (m.sw >= 150) && (base100 < 0.72) && (
        (cand.rankInChannel < 45 && (cand.coarseZNCC >= 0.24 || base100 >= 0.12)) ||
        (cand.rankInChannel < 90 && cand.scaledCoarse != 0u)
    );

    var scales = array<f32, 4>(0.90, 0.95, 1.03, 1.06);
    let scale = scales[scaleIdx];
    let scaledW = jsRound(f32(m.sw) * scale);
    let scaledH = jsRound(f32(m.sh) * scale);
    let adjBaseX = cand.fineBaseX + jsRound((f32(m.sw) * cand.coarseScale - f32(scaledW)) * 0.5);
    let adjBaseY = cand.fineBaseY + jsRound((f32(m.sh) * cand.coarseScale - f32(scaledH)) * 0.5);

    let yi = i32(posIdx / 5u); let xi = i32(posIdx % 5u);
    let cy = adjBaseY - 4 + yi * 2;
    let cx = adjBaseX - 4 + xi * 2;
    let valid = needsScale && (adjBaseY - 5 + scaledH <= MAX_BASELINE_Y) && (cy + scaledH <= MAX_BASELINE_Y);
    let sc = coopFineScaledAt(valid, m, cand.cardIdx * FINE_IMG_PIXELS, cx, cy, scale, 2u, f32(m.ptCount >> 1u) * 0.78, cand.isDet != 0u, lid);
    if (lid == 0u) { autoP1[outIdx] = sc; }
}

// Dispatch (numCands, 9, 4)
@compute @workgroup_size(64)
fn fineAutoP2Main(@builtin(workgroup_id) wgId: vec3<u32>, @builtin(local_invocation_id) localId: vec3<u32>) {
    let cid = wgId.x; let nIdx = wgId.y; let scaleIdx = wgId.z; let lid = localId.x;
    let cand = cands[cid]; let m = tplMeta[cand.tplIdx];
    let slotIdx = cid * 4u + scaleIdx;
    let outIdx = slotIdx * 9u + nIdx;

    let base100 = s1Out[cid].score;
    let needsScale = (m.sw >= 150) && (base100 < 0.72) && (
        (cand.rankInChannel < 45 && (cand.coarseZNCC >= 0.24 || base100 >= 0.12)) ||
        (cand.rankInChannel < 90 && cand.scaledCoarse != 0u)
    );

    var bestS: f32 = -1.0; var bestPos: u32 = 12u;
    if (needsScale) {
        let p1Base = slotIdx * 25u;
        for (var i: u32 = 0u; i < 25u; i = i + 1u) {
            let v = autoP1[p1Base + i];
            if (v > bestS) { bestS = v; bestPos = i; }
        }
    }

    var scales = array<f32, 4>(0.90, 0.95, 1.03, 1.06);
    let scale = scales[scaleIdx];
    let scaledW = jsRound(f32(m.sw) * scale);
    let scaledH = jsRound(f32(m.sh) * scale);
    let adjBaseX = cand.fineBaseX + jsRound((f32(m.sw) * cand.coarseScale - f32(scaledW)) * 0.5);
    let adjBaseY = cand.fineBaseY + jsRound((f32(m.sh) * cand.coarseScale - f32(scaledH)) * 0.5);

    let anchorY = adjBaseY - 4 + i32(bestPos / 5u) * 2;
    let anchorX = adjBaseX - 4 + i32(bestPos % 5u) * 2;
    let rcy = anchorY + i32(nIdx / 3u) - 1;
    let rcx = anchorX + i32(nIdx % 3u) - 1;

    let valid = needsScale && (bestS > 0.08) &&
                (rcy >= adjBaseY - 5 && rcy <= adjBaseY + 5 && rcy + scaledH <= MAX_BASELINE_Y && rcx >= adjBaseX - 5 && rcx <= adjBaseX + 5);
    let sc = coopFineScaledAt(valid, m, cand.cardIdx * FINE_IMG_PIXELS, rcx, rcy, scale, 1u, f32(m.ptCount) * 0.78, cand.isDet != 0u, lid);
    if (lid == 0u) { autoP2[outIdx] = ScaleOut(sc, rcx, rcy, 0); }
}

// Dispatch (numCands, 1, 1)
@compute @workgroup_size(64)
fn fineEvalDualMain(@builtin(workgroup_id) wgId: vec3<u32>, @builtin(local_invocation_id) localId: vec3<u32>) {
    let cid = wgId.x; let lid = localId.x;
    let cand = cands[cid]; let m = tplMeta[cand.tplIdx];
    let imgBase = cand.cardIdx * FINE_IMG_PIXELS;

    let base100 = s1Out[cid];
    var bestS = base100.score; var bestX = base100.x; var bestY = base100.y; var bestScale: f32 = 1.0;

    var scales = array<f32, 4>(0.90, 0.95, 1.03, 1.06);
    for (var si: u32 = 0u; si < 4u; si = si + 1u) {
        let p2Base = (cid * 4u + si) * 9u;
        var sBest = autoP2[p2Base];
        for (var k: u32 = 1u; k < 9u; k = k + 1u) {
            let v = autoP2[p2Base + k];
            if (v.score > sBest.score) { sBest = v; }
        }
        if (sBest.score > bestS && (sBest.score - base100.score >= 0.035)) {
            bestS = sBest.score; bestX = sBest.x; bestY = sBest.y; bestScale = scales[si];
        }
    }

    let sCount = m.ptCount;
    var sR: f32 = 0.0; var sR2: f32 = 0.0; var dR: f32 = 0.0; var tR: f32 = 0.0; var tR2: f32 = 0.0;
    var sD: f32 = 0.0; var sD2: f32 = 0.0; var dD: f32 = 0.0; var tD: f32 = 0.0; var tD2: f32 = 0.0;
    var n: f32 = 0.0;

    if (bestScale == 1.0) {
        for (var p: u32 = lid; p < sCount; p = p + 64u) {
            let packed = fineCoords[m.ptOffset + p];
            let px = bestX + i32(packed & 0xFFFFu);
            let py = bestY + i32(packed >> 16u);
            if (px >= 0 && px < CW && py >= 0 && py < CH) {
                let imgV = fineImgs[imgBase + u32(py * CW + px)];
                let tplV = fineVals[m.ptOffset + p];
                sR = sR + imgV.x; sR2 = sR2 + imgV.x * imgV.x; dR = dR + tplV.x * imgV.x; tR = tR + tplV.x; tR2 = tR2 + tplV.x * tplV.x;
                sD = sD + imgV.y; sD2 = sD2 + imgV.y * imgV.y; dD = dD + tplV.y * imgV.y; tD = tD + tplV.y; tD2 = tD2 + tplV.y * tplV.y;
                n = n + 1.0;
            }
        }
    } else {
        for (var p: u32 = lid; p < sCount; p = p + 64u) {
            let packed = fineCoords[m.ptOffset + p];
            let px = bestX + jsRound(f32(packed & 0xFFFFu) * bestScale);
            let py = bestY + jsRound(f32(packed >> 16u) * bestScale);
            if (px >= 0 && px < CW && py >= 0 && py < CH) {
                let imgV = fineImgs[imgBase + u32(py * CW + px)];
                let tplV = fineVals[m.ptOffset + p];
                sR = sR + imgV.x; sR2 = sR2 + imgV.x * imgV.x; dR = dR + tplV.x * imgV.x; tR = tR + tplV.x; tR2 = tR2 + tplV.x * tplV.x;
                sD = sD + imgV.y; sD2 = sD2 + imgV.y * imgV.y; dD = dD + tplV.y * imgV.y; tD = tD + tplV.y; tD2 = tD2 + tplV.y * tplV.y;
                n = n + 1.0;
            }
        }
    }

    redA[lid] = vec4<f32>(sR, sR2, dR, tR);
    redB[lid] = vec4<f32>(sD, sD2, dD, tD);
    redC[lid] = vec3<f32>(tR2, tD2, n);
    workgroupBarrier();

    for (var step: u32 = 32u; step > 0u; step = step >> 1u) {
        if (lid < step) {
            redA[lid] = redA[lid] + redA[lid + step];
            redB[lid] = redB[lid] + redB[lid + step];
            redC[lid] = redC[lid] + redC[lid + step];
        }
        workgroupBarrier();
    }

    if (lid == 0u) {
        let r0 = redA[0]; let d0 = redB[0]; let t2 = redC[0];
        let ov = t2.z;
        var zRaw: f32 = 0.0; var zDet: f32 = 0.0;
        if (ov >= f32(sCount) * 0.72) {
            let invOv = 1.0 / ov;
            let numR = r0.z - (r0.x * invOv) * r0.w;
            let varIR = r0.y - (r0.x * r0.x) * invOv;
            let varTR = t2.x - (r0.w * r0.w) * invOv;
            if (numR > 0.0 && varIR > 50.0 && varTR > 50.0) { zRaw = numR / sqrt(varIR * varTR); }
            let numD = d0.z - (d0.x * invOv) * d0.w;
            let varID = d0.y - (d0.x * d0.x) * invOv;
            let varTD = t2.y - (d0.w * d0.w) * invOv;
            if (numD > 0.0 && varID > 50.0 && varTD > 50.0) { zDet = numD / sqrt(varID * varTD); }
        }
        let dualZNCC = sqrt(max(0.0, zRaw) * max(0.0, zDet));
        let actualBaseline = bestY + jsRound(f32(m.sh) * bestScale);
        var penalty: f32 = 0.0;
        if (actualBaseline < 250) { penalty = penalty + f32(250 - actualBaseline) * 0.010; }
        else if (actualBaseline > 345) { penalty = penalty + f32(actualBaseline - 345) * 0.010; }
        let expBaseX = jsRound((f32(CW) - f32(m.sw) * bestScale) * 0.5);
        let dx = abs(bestX - expBaseX);
        if (dx > 18) { penalty = penalty + f32(dx - 18) * 0.005; }
        finalOut[cid] = FinalOut(max(0.0, dualZNCC - penalty), zRaw, zDet, bestScale, bestX, bestY, 0, 0);
    }
}
`;

if (typeof window !== 'undefined') {
    window.WebGPUCoarseMatcher = WebGPUCoarseMatcher;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { WebGPUCoarseMatcher };
}
