const { parentPort } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const { LayoutDetector } = require('../src/layout_detector.js');
const { LogoMatcher } = require('../src/logo_matcher.js');

const rawTemplates = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/cards_templates.json'), 'utf8'));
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
const templates = {};
for (const [id, tpl] of Object.entries(rawTemplates)) {
    if (!NON_COLLECTIBLE_TOKENS.has(id)) {
        templates[id] = tpl;
    }
}

const wasmBinary = fs.readFileSync(path.join(__dirname, '../src/wasm/matcher.wasm'));
const matcher = new LogoMatcher(templates, wasmBinary);

function loadRgba(filePath) {
    const tmpBmp = path.join(__dirname, 'samples', 'tmp_swp_' + Math.random().toString(36).slice(2) + '.bmp');
    try {
        execSync(`sips -s format bmp "${filePath}" --out "${tmpBmp}" >/dev/null 2>&1`);
        const buf = fs.readFileSync(tmpBmp);
        fs.unlinkSync(tmpBmp);

        const offset = buf.readUInt32LE(10);
        const W = buf.readInt32LE(18);
        const rawH = buf.readInt32LE(22);
        const H = Math.abs(rawH);
        const bitCount = buf.readUInt16LE(28);
        const bpp = Math.floor(bitCount / 8);
        const rowSize = Math.floor((bitCount * W + 31) / 32) * 4;

        const data = new Uint8ClampedArray(W * H * 4);
        for (let y = 0; y < H; y++) {
            const srcY = rawH > 0 ? (H - 1 - y) : y;
            for (let x = 0; x < W; x++) {
                const idx = offset + srcY * rowSize + x * bpp;
                const dIdx = (y * W + x) * 4;
                data[dIdx] = buf[idx + 2];     // R
                data[dIdx + 1] = buf[idx + 1]; // G
                data[dIdx + 2] = buf[idx];     // B
                data[dIdx + 3] = 255;
            }
        }
        return { width: W, height: H, data };
    } catch (e) {
        if (fs.existsSync(tmpBmp)) fs.unlinkSync(tmpBmp);
        throw e;
    }
}

function makeCardCanvas(sourceCanvas, bounds) {
    const cardData = new Uint8ClampedArray(240 * 336 * 4);
    const W = sourceCanvas.width, H = sourceCanvas.height, sData = sourceCanvas.data;
    for (let cy = 0; cy < 336; cy++) {
        const srcY = bounds.y + (cy / 336) * bounds.height;
        const y0 = Math.max(0, Math.min(H - 1, Math.floor(srcY)));
        const y1 = Math.max(0, Math.min(H - 1, y0 + 1));
        const wy = Math.max(0, Math.min(1, srcY - y0));
        const wy0 = 1 - wy;

        for (let cx = 0; cx < 240; cx++) {
            const srcX = bounds.x + (cx / 240) * bounds.width;
            const x0 = Math.max(0, Math.min(W - 1, Math.floor(srcX)));
            const x1 = Math.max(0, Math.min(W - 1, x0 + 1));
            const wx = Math.max(0, Math.min(1, srcX - x0));
            const wx0 = 1 - wx;

            const i00 = (y0 * W + x0) * 4;
            const i01 = (y0 * W + x1) * 4;
            const i10 = (y1 * W + x0) * 4;
            const i11 = (y1 * W + x1) * 4;

            const dIdx = (cy * 240 + cx) * 4;
            for (let c = 0; c < 3; c++) {
                const val = (sData[i00 + c] * wx0 + sData[i01 + c] * wx) * wy0 +
                            (sData[i10 + c] * wx0 + sData[i11 + c] * wx) * wy;
                cardData[dIdx + c] = Math.round(val);
            }
            cardData[dIdx + 3] = 255;
        }
    }
    return {
        width: 240, height: 336,
        getContext: () => ({
            getImageData: () => ({ data: cardData })
        })
    };
}

parentPort.on('message', (filename) => {
    const t0 = Date.now();
    try {
        const imgPath = path.join(__dirname, 'samples', filename);
        const img = loadRgba(imgPath);
        const slice = LayoutDetector.detectOptimalLattice(img);

        if (!slice || !slice.cards || slice.cards.length < 12) {
            parentPort.postMessage({
                file: filename,
                error: 'Grid detection failed',
                elapsed: Date.now() - t0,
                cards: []
            });
            return;
        }

        const slotPools = [];
        for (let i = 0; i < 12; i++) {
            const cardCanvas = slice.cards[i].canvas || makeCardCanvas(img, slice.cards[i].bounds);
            const ranked = matcher.matchCard(cardCanvas);
            slotPools.push(ranked.slice(0, 20));
        }

        // Bipartite Assignment with Robust Monotonic Cost Constraint (LNDS)
        const anchors = [];
        for (let i = 0; i < 12; i++) {
            const top = slotPools[i]?.[0];
            if (top && top.score >= 0.65 && top.card && top.card.cost > 0) {
                anchors.push({ slot: i, cost: top.card.cost, weight: top.score });
            }
        }
        const dpW = anchors.map(a => a.weight);
        const dpP = new Array(anchors.length).fill(-1);
        for (let i = 0; i < anchors.length; i++) {
            for (let j = 0; j < i; j++) {
                if (anchors[j].cost <= anchors[i].cost && dpW[j] + anchors[i].weight > dpW[i]) {
                    dpW[i] = dpW[j] + anchors[i].weight;
                    dpP[i] = j;
                }
            }
        }
        let bestEnd = -1;
        for (let i = 0; i < anchors.length; i++) {
            if (bestEnd === -1 || dpW[i] > dpW[bestEnd]) bestEnd = i;
        }
        const minCost = new Array(12).fill(0);
        const maxCost = new Array(12).fill(10);
        for (let k = bestEnd; k !== -1; k = dpP[k]) {
            const a = anchors[k];
            for (let j = a.slot; j < 12; j++) {
                if (a.cost > minCost[j]) minCost[j] = a.cost;
            }
            for (let j = 0; j <= a.slot; j++) {
                if (a.cost < maxCost[j]) maxCost[j] = a.cost;
            }
        }

        const assigned = new Array(12).fill(null);
        const usedDefIds = new Set();
        const allCandidates = [];

        for (let i = 0; i < 12; i++) {
            for (const cand of slotPools[i]) {
                const defId = cand.card.cardDefId;
                let costPenalty = 0;
                if (cand.card.cost < minCost[i] && cand.card.cost > 0) {
                    costPenalty = (minCost[i] - cand.card.cost) * 0.08;
                } else if (cand.card.cost > maxCost[i]) {
                    costPenalty = (cand.card.cost - maxCost[i]) * 0.08;
                }
                const adjScore = Math.max(0, cand.score - costPenalty);
                allCandidates.push({ slot: i, defId, name: cand.card.name, score: adjScore, rawScore: cand.score });
            }
        }
        allCandidates.sort((a, b) => b.score - a.score);

        for (const c of allCandidates) {
            if (assigned[c.slot] === null && !usedDefIds.has(c.defId)) {
                assigned[c.slot] = c;
                usedDefIds.add(c.defId);
            }
        }

        for (let i = 0; i < 12; i++) {
            if (assigned[i] === null) {
                const fallback = slotPools[i]?.[0];
                assigned[i] = {
                    slot: i,
                    defId: fallback?.card?.cardDefId || 'Unknown',
                    name: fallback?.card?.name || 'Unknown',
                    score: fallback?.score || 0,
                    rawScore: fallback?.score || 0
                };
            }
        }

        const cardsResult = assigned.map((a, i) => ({
            slot: i + 1,
            defId: a.defId,
            name: a.name,
            score: Math.round(a.rawScore * 100)
        }));

        const avgScore = Math.round(cardsResult.reduce((s, c) => s + c.score, 0) / 12);
        const minScore = Math.min(...cardsResult.map(c => c.score));
        const lowConfCount = cardsResult.filter(c => c.score < 50).length;

        parentPort.postMessage({
            file: filename,
            layout: slice.layout,
            dimensions: `${img.width}x${img.height}`,
            avgScore,
            minScore,
            lowConfCount,
            elapsed: Date.now() - t0,
            cards: cardsResult
        });
    } catch (err) {
        parentPort.postMessage({
            file: filename,
            error: err.message,
            elapsed: Date.now() - t0,
            cards: []
        });
    }
});
