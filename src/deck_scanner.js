/**
 * Marvel Snap Production Deck Scanner
 *
 * Pipeline:
 * 1. LayoutDetector: badge-span lattice geometry slicing (6x2, 4x3, 3x4)
 * 2. WebGPUMatcher (Stage 1+2 on GPU) with WASM SIMD Web Worker fallback + Stage 3 Rescue
 * 3. Global 1-to-1 Uniqueness Assignment with monotonic Cost anchors (LNDS)
 * 4. Official Base64 Marvel Snap Deck Code Generation
 */

const DECK_SOLVER_CONFIG = {
    // Cards scoring >= 65% act as trusted Cost anchors for monotonic (1->6) deck-order bounds
    COST_ANCHOR_MIN_SCORE: 0.65,
    // Score penalty per point of Energy Cost outside the anchor-derived [minCost, maxCost] envelope
    COST_VIOLATION_PENALTY: 0.08,
    MAX_CARD_COST: 10,
};

const _getScannerTemplateUtils = () => {
    if (typeof TemplateUtils !== 'undefined') return TemplateUtils;
    if (typeof window !== 'undefined' && window.TemplateUtils) return window.TemplateUtils;
    if (typeof require !== 'undefined') {
        try { return require('./template_utils.js'); } catch (_) {}
    }
    return null;
};

const _SCANNER_EXCLUDE_TOKENS = (_getScannerTemplateUtils() && _getScannerTemplateUtils().NON_COLLECTIBLE_TOKENS) || new Set();

const getDeckEncoder = () => {
    if (typeof DeckEncoder !== 'undefined') return DeckEncoder;
    if (typeof window !== 'undefined' && window.DeckEncoder) return window.DeckEncoder;
    if (typeof require !== 'undefined') {
        try { return require('./deck_encoder.js').DeckEncoder; } catch (_) {}
    }
    return null;
};

const getLayoutDetector = () => {
    if (typeof LayoutDetector !== 'undefined') return LayoutDetector;
    if (typeof window !== 'undefined' && window.LayoutDetector) return window.LayoutDetector;
    if (typeof require !== 'undefined') {
        try { return require('./layout_detector.js').LayoutDetector; } catch (_) {}
    }
    return null;
};

class DeckScanner {
    constructor(cardsDatabase, logoMatcher, templatesData = null, wasmBinary = null) {
        this.cardsDatabase = cardsDatabase || [];
        this.cardsMap = new Map();
        for (const card of this.cardsDatabase) {
            if (card && card.cardDefId) {
                this.cardsMap.set(card.cardDefId, card);
                this.cardsMap.set(card.cardDefId.toLowerCase(), card);
            }
        }
        this.logoMatcher = logoMatcher || null;
        this.templatesData = templatesData || null;
        this.wasmBinary = wasmBinary || null;
        this.workers = [];
        this.workerReady = false;
        this.workersReadyPromise = null;
        this.webgpuMatcher = null;
        this.currentScanId = 0;
        this.isScanning = false;

        if (typeof window !== "undefined" && typeof Worker !== "undefined" && templatesData) {
            this.workersReadyPromise = this.initWorkers(templatesData);
        }
    }

    async initWorkers(templatesData) {
        try {
            const isBuffer = (templatesData instanceof ArrayBuffer);
            let filteredTemplates = null;
            if (!isBuffer) {
                filteredTemplates = {};
                for (const [id, tpl] of Object.entries(templatesData)) {
                    if (!_SCANNER_EXCLUDE_TOKENS.has(id)) filteredTemplates[id] = tpl;
                }
            }

            // Try WebGPU Stage 1+2 first: when available, skip eager WASM worker pool (~125-185 MB saved on startup)
            if (typeof WebGPUMatcher !== 'undefined' && WebGPUMatcher.isSupported()) {
                const gpuMatcher = new WebGPUMatcher();
                let gpuTemplates = filteredTemplates;
                if (!gpuTemplates && isBuffer) {
                    const raw = JSON.parse(new TextDecoder().decode(templatesData));
                    gpuTemplates = {};
                    for (const [id, tpl] of Object.entries(raw)) {
                        if (!_SCANNER_EXCLUDE_TOKENS.has(id)) gpuTemplates[id] = tpl;
                    }
                }
                const ok = await gpuMatcher.init(gpuTemplates);
                if (ok) {
                    this.webgpuMatcher = gpuMatcher;
                    console.log('[DeckScanner] WebGPU Stage 1+2 active (WASM worker deferred until needed for Stage 3 Rescue)');
                    return;
                }
            }

            // WebGPU unavailable — initialize full WASM SIMD worker pool
            await this._spawnWasmWorkers(templatesData, filteredTemplates);
        } catch (err) {
            console.warn("[DeckScanner] Engine init failed, falling back to main thread:", err);
            this.workers = [];
            this.workerReady = false;
            if (!this.logoMatcher && this.templatesData && typeof LogoMatcher !== "undefined") {
                const parsed = (this.templatesData instanceof ArrayBuffer)
                    ? JSON.parse(new TextDecoder().decode(this.templatesData))
                    : this.templatesData;
                this.logoMatcher = new LogoMatcher(parsed, this.wasmBinary);
            }
        }
    }

    async _spawnWasmWorkers(templatesData, filteredTemplates = null, forcedCount = null) {
        if (this.workerReady && this.workers.length > 0) return;
        const isBuffer = (templatesData instanceof ArrayBuffer);
        const isMobile = (typeof navigator !== "undefined") && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
        const concurrency = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 4;
        const numWorkers = forcedCount || (isMobile ? Math.min(4, Math.max(2, concurrency)) : Math.min(6, Math.max(2, concurrency)));
        const ver = (_getScannerTemplateUtils() && _getScannerTemplateUtils().ASSET_VERSION) || '92';

        let wasmBinary = this.wasmBinary;
        if (!wasmBinary) {
            try {
                const wasmUrl = (typeof window !== "undefined" && window.location)
                    ? new URL(`src/wasm/matcher.wasm?v=${ver}`, window.location.href).href
                    : `src/wasm/matcher.wasm?v=${ver}`;
                const wasmRes = await fetch(wasmUrl);
                if (wasmRes.ok) {
                    wasmBinary = await wasmRes.arrayBuffer();
                    this.wasmBinary = wasmBinary;
                }
            } catch (err) {
                console.warn("[DeckScanner] Could not pre-fetch matcher.wasm:", err);
            }
        }

        this.workers = [];
        this.workerInitPromises = [];
        const workerUrl = (typeof window !== "undefined" && window.location)
            ? new URL(`src/scanner_worker.js?v=${ver}`, window.location.href).href
            : `src/scanner_worker.js?v=${ver}`;
        const excludeTokens = Array.from(_SCANNER_EXCLUDE_TOKENS);

        for (let i = 0; i < numWorkers; i++) {
            const w = new Worker(workerUrl);
            const p = new Promise((resolve, reject) => {
                const initHandler = (e) => {
                    if (e.data && e.data.type === 'INIT_DONE') {
                        w.removeEventListener('message', initHandler);
                        w.removeEventListener('error', errHandler);
                        resolve();
                    }
                };
                const errHandler = (err) => {
                    w.removeEventListener('message', initHandler);
                    w.removeEventListener('error', errHandler);
                    reject(err);
                };
                w.addEventListener('message', initHandler);
                w.addEventListener('error', errHandler);
            });
            this.workerInitPromises.push(p);
            if (isBuffer) {
                const tplCopy = templatesData.slice(0);
                const wasmCopy = wasmBinary ? wasmBinary.slice(0) : null;
                const transfers = wasmCopy ? [tplCopy, wasmCopy] : [tplCopy];
                w.postMessage({ type: "INIT", templatesBuffer: tplCopy, wasmBinary: wasmCopy, excludeTokens }, transfers);
            } else {
                const filtered = filteredTemplates || templatesData;
                w.postMessage({ type: "INIT", templates: filtered, wasmBinary });
            }
            this.workers.push(w);
        }
        await Promise.all(this.workerInitPromises);
        this.workerReady = true;
        console.log(`[DeckScanner] Initialized ${numWorkers} WASM Web Worker(s) (concurrency: ${concurrency})`);
    }

    resetWorkers() {
        if (this.workers && this.workers.length > 0) {
            for (const w of this.workers) {
                try { w.terminate(); } catch (_) {}
            }
        }
        this.workers = [];
        this.workerReady = false;
        if (this.templatesData) {
            this.workersReadyPromise = this.initWorkers(this.templatesData);
        }
    }

    setCardsData(cardsDatabase, logoMatcher, templatesData = null) {
        this.cardsDatabase = cardsDatabase || [];
        if (logoMatcher) this.logoMatcher = logoMatcher;
        if (templatesData && !this.workerReady) {
            this.templatesData = templatesData;
            this.workersReadyPromise = this.initWorkers(templatesData);
        }
    }

    setLogoMatcher(logoMatcher) {
        this.logoMatcher = logoMatcher;
    }

    async scanDeck(imageSource, onProgress = null) {
        // If a scan was already running, cancel it cleanly by resetting the worker pool
        if (this.isScanning) {
            this.resetWorkers();
        }
        this.isScanning = true;
        const scanId = ++this.currentScanId;

        try {
            return await this._executeScan(imageSource, scanId, onProgress);
        } finally {
            if (this.currentScanId === scanId) {
                this.isScanning = false;
            }
        }
    }

    async _executeScan(imageSource, scanId, onProgress = null) {
        let sourceCanvas;
        if (imageSource && typeof imageSource.getContext === "function" && imageSource.width && imageSource.height) {
            sourceCanvas = imageSource;
        } else if (imageSource && imageSource.data && imageSource.width && imageSource.height) {
            sourceCanvas = imageSource;
        } else {
            sourceCanvas = document.createElement("canvas");
            sourceCanvas.width = imageSource.naturalWidth || imageSource.width;
            sourceCanvas.height = imageSource.naturalHeight || imageSource.height;
            const ctx = sourceCanvas.getContext("2d");
            ctx.drawImage(imageSource, 0, 0);
        }

        // Stage 1: Mathematical Grid Slicing
        const detector = getLayoutDetector();
        const sliceResult = detector ? detector.sliceDeck(sourceCanvas) : LayoutDetector.sliceDeck(sourceCanvas);
        const cardPatches = sliceResult.cards;

        // Stage 2: Prepare card canvases for all 12 slots
        const slotResults = cardPatches.map((patch, idx) => ({
            slotIndex: idx,
            patch,
            cardCanvas: patch.canvas
        }));

        // Ensure workers (including initial WASM fetch) are initialized before scanning
        if (this.workersReadyPromise) {
            await this.workersReadyPromise;
        } else if (this.workerInitPromises && this.workerInitPromises.length > 0) {
            await Promise.all(this.workerInitPromises);
        }

        // Stage 3: Score candidates for each slot (Parallel via Workers or Sequential Fallback)
        let slotCandidatePools = [];
        const cardDurations = [];

        const resolveCard = (candCard) => {
            if (!candCard) return candCard;
            const defId = candCard.cardDefId || candCard.name;
            const dbCard = this.cardsMap.get(defId) || this.cardsMap.get((defId || '').toLowerCase());
            if (dbCard) {
                return {
                    ...candCard,
                    cardDefId: dbCard.cardDefId,
                    name: dbCard.name,
                    cost: dbCard.cost,
                    power: dbCard.power,
                    description: dbCard.description
                };
            }
            return candCard;
        };

        const hasGpu = !!(this.webgpuMatcher && this.webgpuMatcher.isReady);
        if (typeof this.externalBatchMatcher === 'function') {
            const externalPools = await this.externalBatchMatcher(slotResults);
            if (Array.isArray(externalPools) && externalPools.length === slotResults.length) {
                slotCandidatePools = externalPools.map(pool => (pool || []).map(c => ({
                    ...c,
                    card: resolveCard(c.card)
                })));
            }
        }

        if (slotCandidatePools.length > 0) {
            // Completed via externalBatchMatcher (e.g. Vercel serverless fan-out)
        } else if (hasGpu || (this.workerReady && this.workers.length > 0)) {
            slotCandidatePools = new Array(slotResults.length);
            let completedCount = 0;
            const tStage3 = (typeof performance !== 'undefined') ? performance.now() : Date.now();

            const slotImageDatas = slotResults.map(s => {
                const ctx = s.cardCanvas.getContext("2d");
                return ctx.getImageData(0, 0, s.cardCanvas.width, s.cardCanvas.height);
            });

            // Fast path: run full Stage 1 + Stage 2 on GPU for all 12 cards; only rare <40% slots run WASM Stage 3 Rescue
            let gpuFullResults = null;
            if (hasGpu) {
                gpuFullResults = await this.webgpuMatcher.matchDeckFull(slotImageDatas);
            }

            const workerQueue = [];
            if (gpuFullResults) {
                for (let idx = 0; idx < slotResults.length; idx++) {
                    const res = gpuFullResults[idx];
                    if (res && !res.needsRescue) {
                        slotCandidatePools[idx] = (res.ranked || []).slice(0, 20).map(c => ({
                            ...c,
                            card: resolveCard(c.card)
                        }));
                        completedCount++;
                        if (typeof onProgress === "function") {
                            onProgress(completedCount, slotResults.length);
                        }
                    } else {
                        workerQueue.push({ idx, precomputedCoarse: res ? res.coarse : null });
                    }
                }
            } else {
                for (let idx = 0; idx < slotResults.length; idx++) {
                    workerQueue.push({ idx, precomputedCoarse: null });
                }
            }

            if (workerQueue.length > 0) {
                // Lazily spawn 1 worker for rare Stage 3 Rescue (or full pool if GPU dispatch failed)
                if (!this.workerReady || this.workers.length === 0) {
                    await this._spawnWasmWorkers(this.templatesData, null, gpuFullResults ? 1 : null);
                }
                let nextQueuePos = 0;
                console.log(`[DeckScanner] Dispatching ${workerQueue.length} card(s) to ${this.workers.length} WASM worker(s) (${gpuFullResults ? 'Stage 3 Rescue' : 'WASM fallback'})...`);

                const runWorker = (worker, workerId) => {
                    return new Promise((resolveWorker, rejectWorker) => {
                        const processNext = () => {
                            if (nextQueuePos >= workerQueue.length) {
                                resolveWorker();
                                return;
                            }
                            const job = workerQueue[nextQueuePos++];
                            const idx = job.idx;
                            const slot = slotResults[idx];
                            const imgData = slotImageDatas[idx].data;

                            const handler = (e) => {
                                const res = e.data;
                                if (res.type === "CARD_MATCHED" && res.scanId === scanId && res.slotIndex === idx) {
                                    worker.removeEventListener("message", handler);
                                    slotCandidatePools[idx] = (res.candidates || []).map(c => ({
                                        ...c,
                                        card: resolveCard(c.card)
                                    }));
                                    cardDurations.push(res.durationMs || 0);
                                    completedCount++;
                                    console.log(`[DeckScanner] Card #${idx + 1} (${slotCandidatePools[idx][0]?.card?.name || '?'}) matched in ${(res.durationMs || 0).toFixed(0)}ms by Worker #${workerId} (${completedCount}/${slotResults.length} done)`);
                                    if (typeof onProgress === "function") {
                                        onProgress(completedCount, slotResults.length);
                                    }
                                    processNext();
                                } else if (res.type === "CARD_MATCH_ERROR" && res.scanId === scanId && res.slotIndex === idx) {
                                    worker.removeEventListener("message", handler);
                                    rejectWorker(new Error(res.error));
                                }
                            };
                            worker.addEventListener("message", handler);
                            worker.postMessage({
                                type: "MATCH_CARD",
                                scanId,
                                slotIndex: idx,
                                imgData,
                                width: slot.cardCanvas.width,
                                height: slot.cardCanvas.height,
                                precomputedCoarse: job.precomputedCoarse
                            }, [imgData.buffer]);
                        };
                        processNext();
                    });
                };

                await Promise.all(this.workers.map((w, i) => runWorker(w, i)));
            }

            const stage3Elapsed = (typeof performance !== 'undefined') ? (performance.now() - tStage3) : (Date.now() - tStage3);
            console.log(`[DeckScanner] Matching complete in ${stage3Elapsed.toFixed(0)}ms (WebGPU: ${gpuFullResults ? (slotResults.length - workerQueue.length) : 0}/${slotResults.length} cards, WASM: ${workerQueue.length})`);
        } else {
            console.warn(`⚠️ [DeckScanner] Falling back to sequential main thread matching (workerReady: ${this.workerReady}, workers: ${this.workers.length})`);
            const tSeq = (typeof performance !== 'undefined') ? performance.now() : Date.now();
            for (let i = 0; i < slotResults.length; i++) {
                if (typeof onProgress === "function") {
                    onProgress(i + 1, slotResults.length);
                }
                // Yield execution to the browser event loop so UI repaints and clicks remain fluid
                await new Promise(resolve => setTimeout(resolve, 20));

                const { cardCanvas } = slotResults[i];
                let candidates = [];

                if (this.logoMatcher && this.logoMatcher.isReady) {
                    const ranked = this.logoMatcher.matchCard(cardCanvas);
                    candidates = ranked.slice(0, 20);
                } else {
                    candidates = this.cardsDatabase.slice(0, 12).map(c => ({
                        card: c,
                        score: 0.5
                    }));
                }

                slotCandidatePools.push(candidates.map(c => ({
                    ...c,
                    card: resolveCard(c.card)
                })));
            }
            console.log(`[DeckScanner] Sequential matching finished in ${((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tSeq).toFixed(0)}ms`);
        }

        // Stage 4: Greedy Maximum Weight Bipartite Assignment with Robust Monotonic Cost Constraint
        // Compute longest non-decreasing subsequence (LNDS) of high-confidence anchors so a single
        // rogue false positive can never poison the monotonic cost envelope of the remaining slots.
        const anchors = [];
        for (let i = 0; i < slotResults.length; i++) {
            const top = slotCandidatePools[i]?.[0];
            if (top && top.score >= DECK_SOLVER_CONFIG.COST_ANCHOR_MIN_SCORE && top.card && top.card.cost > 0) {
                anchors.push({ slot: i, cost: top.card.cost, weight: top.score });
            }
        }
        const dpWeight = anchors.map(a => a.weight);
        const dpPrev = new Array(anchors.length).fill(-1);
        for (let i = 0; i < anchors.length; i++) {
            for (let j = 0; j < i; j++) {
                if (anchors[j].cost <= anchors[i].cost && dpWeight[j] + anchors[i].weight > dpWeight[i]) {
                    dpWeight[i] = dpWeight[j] + anchors[i].weight;
                    dpPrev[i] = j;
                }
            }
        }
        let bestEnd = -1;
        for (let i = 0; i < anchors.length; i++) {
            if (bestEnd === -1 || dpWeight[i] > dpWeight[bestEnd]) bestEnd = i;
        }
        const validAnchors = [];
        for (let k = bestEnd; k !== -1; k = dpPrev[k]) {
            validAnchors.push(anchors[k]);
        }
        validAnchors.reverse();

        const minCost = new Array(slotResults.length).fill(0);
        const maxCost = new Array(slotResults.length).fill(DECK_SOLVER_CONFIG.MAX_CARD_COST);
        for (const a of validAnchors) {
            for (let j = a.slot; j < slotResults.length; j++) {
                if (a.cost > minCost[j]) minCost[j] = a.cost;
            }
            for (let j = 0; j <= a.slot; j++) {
                if (a.cost < maxCost[j]) maxCost[j] = a.cost;
            }
        }

        const assignedCards = new Array(slotResults.length).fill(null);
        const assignedConf = new Array(slotResults.length).fill(0);
        const usedCardDefIds = new Set();

        // Flatten all (slot, candidate, score) pairs and apply monotonic cost penalty
        const allPairs = [];
        for (let sIdx = 0; sIdx < slotResults.length; sIdx++) {
            for (const cand of slotCandidatePools[sIdx]) {
                let adjustedScore = cand.score;
                if (cand.card && cand.card.cost > 0) {
                    const c = cand.card.cost;
                    const costViol = Math.max(0, minCost[sIdx] - c, c - maxCost[sIdx]);
                    if (costViol > 0) {
                        adjustedScore -= costViol * DECK_SOLVER_CONFIG.COST_VIOLATION_PENALTY;
                    }
                }
                allPairs.push({
                    slotIndex: sIdx,
                    card: cand.card,
                    score: Math.max(0, adjustedScore),
                    rawScore: cand.score,
                    rawZNCC: cand.rawZNCC
                });
            }
        }
        allPairs.sort((a, b) => b.score - a.score);

        // Assign top non-conflicting pairs (Strict 1-to-1 uniqueness: exactly 1 copy per card)
        for (const pair of allPairs) {
            if (assignedCards[pair.slotIndex] === null && !usedCardDefIds.has(pair.card.cardDefId)) {
                assignedCards[pair.slotIndex] = pair.card;
                assignedConf[pair.slotIndex] = Math.min(1.0, pair.score);
                usedCardDefIds.add(pair.card.cardDefId);
            }
        }

        // Fallback for any unassigned slots
        for (let sIdx = 0; sIdx < slotResults.length; sIdx++) {
            if (assignedCards[sIdx] === null) {
                for (const cand of slotCandidatePools[sIdx]) {
                    if (!usedCardDefIds.has(cand.card.cardDefId)) {
                        assignedCards[sIdx] = cand.card;
                        assignedConf[sIdx] = Math.min(1.0, cand.score);
                        usedCardDefIds.add(cand.card.cardDefId);
                        break;
                    }
                }
            }
        }

        // Stage 5: Assemble Final Detected Deck
        const detectedSlots = [];
        for (let i = 0; i < slotResults.length; i++) {
            const { patch, cardCanvas, costRes, powerRes } = slotResults[i];
            const selectedCard = assignedCards[i];

            detectedSlots.push({
                slotIndex: i,
                patch,
                cardCanvas,
                detectedCost: selectedCard ? selectedCard.cost : (costRes && costRes.digit !== null ? costRes.digit : null),
                detectedPower: selectedCard ? selectedCard.power : (powerRes && powerRes.digit !== null ? powerRes.digit : null),
                selectedCard,
                matchConfidence: assignedConf[i] || 0.5,
                candidateMatches: slotCandidatePools[i]
            });
        }

        // Stage 6: Official Marvel Snap Base64 Deck Code
        const encoder = getDeckEncoder();
        const cardDefIds = detectedSlots.map(s => s.selectedCard ? s.selectedCard.cardDefId : "Unknown");
        const deckCode = encoder ? encoder.encodeDeck(cardDefIds, "Scanned Deck") : "";
        const avgConf = detectedSlots.reduce((acc, s) => acc + (s.matchConfidence || 0), 0) / Math.max(1, detectedSlots.length);

        const avgCardTimeMs = cardDurations.length ? (cardDurations.reduce((a, b) => a + b, 0) / cardDurations.length) : 0;

        return {
            layout: sliceResult.layout,
            cards: detectedSlots,
            deckCode,
            confidence: avgConf,
            bounds: sliceResult.deckBounds || sliceResult.bounds,
            deckBounds: sliceResult.deckBounds,
            workerCount: (this.workerReady && this.workers.length > 0) ? this.workers.length : 1,
            isParallel: (this.workerReady && this.workers.length > 0),
            avgCardTimeMs
        };
    }
}

if (typeof window !== "undefined") {
    window.DeckScanner = DeckScanner;
}
if (typeof module !== "undefined" && module.exports) {
    module.exports = { DeckScanner };
}
