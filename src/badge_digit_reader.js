/**
 * Lightweight Cost & Power Badge Digit Reader for Marvel Snap 240x336 Card Crops.
 *
 * Used strictly as a fast-path pre-filter for WASM CPU matching:
 *   1. Locates the colored Cost (blue) and Power (orange) badge rings in the top corners.
 *   2. Extracts high-contrast neutral-white digit blobs inside each badge (excluding adjacent card frames).
 *   3. Classifies each glyph via 12x18 Zero-Mean Normalized Cross-Correlation (ZNCC) against
 *      condensed italic digit prototypes (0-9).
 *
 * Any uncertain or outdated (pre-OTA) read safely falls back to broader template matching in LogoMatcher.
 */
(function (root) {
    'use strict';

    const PROTO_W = 12;
    const PROTO_H = 18;
    const PROTO_LEN = PROTO_W * PROTO_H;

    // 12x18 bold italic digit prototypes (rendered from standard Arial Bold, -12° shear)
    const RAW_DIGIT_BITMAPS = {
        0: [
            '.....#####..',
            '....#######.',
            '...########.',
            '...###..###.',
            '..###...###.',
            '..###...###.',
            '.####...###.',
            '.###....###.',
            '.###....###.',
            '.###....###.',
            '.###...####.',
            '####...###..',
            '####...###..',
            '####..####..',
            '####..###...',
            '.########...',
            '.#######....',
            '..#####.....',
        ],
        1: [
            '.....######.',
            '..#########.',
            '.#########..',
            '.###.#####..',
            '.....#####..',
            '.....####...',
            '....#####...',
            '....#####...',
            '....####....',
            '....####....',
            '...#####....',
            '...#####....',
            '...####.....',
            '..#####.....',
            '..#####.....',
            '..####......',
            '.#####......',
            '.#####......',
        ],
        2: [
            '......####..',
            '....#######.',
            '....#######.',
            '...###..###.',
            '...###...##.',
            '...##....##.',
            '........###.',
            '........##..',
            '.......###..',
            '......###...',
            '.....###....',
            '....###.....',
            '...###......',
            '..###.......',
            '..#######...',
            '.#########..',
            '.########...',
            '#########...',
        ],
        3: [
            '.....#####..',
            '....#######.',
            '...########.',
            '...###..###.',
            '...##...###.',
            '........###.',
            '.......###..',
            '.....####...',
            '.....#####..',
            '.......###..',
            '.......####.',
            '........###.',
            '..#....###..',
            '####...###..',
            '####..####..',
            '.########...',
            '.#######....',
            '..#####.....',
        ],
        4: [
            '.........###',
            '........####',
            '........###.',
            '.......####.',
            '......#####.',
            '.....######.',
            '.....######.',
            '....###.##..',
            '...###.###..',
            '..###..###..',
            '..##...###..',
            '.##########.',
            '.##########.',
            '.##########.',
            '......####..',
            '......###...',
            '......###...',
            '......###...',
        ],
        5: [
            '....########',
            '....########',
            '....########',
            '...########.',
            '...###......',
            '...###......',
            '...######...',
            '..########..',
            '..########..',
            '..###..####.',
            '..##...####.',
            '........##..',
            '..#....###..',
            '.###...###..',
            '.###..####..',
            '.########...',
            '.#######....',
            '..#####.....',
        ],
        6: [
            '.....#####..',
            '....#######.',
            '...########.',
            '...###..###.',
            '..###...###.',
            '..###.......',
            '.####.......',
            '.########...',
            '.#########..',
            '.#########..',
            '.###...###..',
            '####...###..',
            '####...###..',
            '####...###..',
            '.###..###...',
            '.########...',
            '.#######....',
            '..#####.....',
        ],
        7: [
            '..##########',
            '.###########',
            '.##########.',
            '.##########.',
            '.......###..',
            '......###...',
            '.....###....',
            '.....###....',
            '....###.....',
            '....##......',
            '...###......',
            '...##.......',
            '..###.......',
            '..###.......',
            '.###........',
            '.###........',
            '.###........',
            '###.........',
        ],
        8: [
            '.....#####..',
            '....#######.',
            '...########.',
            '...###..####',
            '..###....##.',
            '..###...###.',
            '..###...###.',
            '...#######..',
            '...######...',
            '..########..',
            '.####..###..',
            '.###....##..',
            '.###...###..',
            '###....###..',
            '####...###..',
            '.########...',
            '.#######....',
            '..#####.....',
        ],
        9: [
            '.....#####..',
            '....######..',
            '...########.',
            '..####..###.',
            '..###...###.',
            '..###...###.',
            '..###...###.',
            '..###..####.',
            '..#########.',
            '..#########.',
            '...########.',
            '.......###..',
            '.......###..',
            '.##....###..',
            '.###..###...',
            '.########...',
            '.#######....',
            '..####......',
        ],
    };

    // Pre-normalize a 12x18 Float32Array to zero-mean, unit-L2-norm
    function normalizeProto(vec) {
        let sum = 0;
        for (let i = 0; i < PROTO_LEN; i++) sum += vec[i];
        const mean = sum / PROTO_LEN;
        let sq = 0;
        for (let i = 0; i < PROTO_LEN; i++) {
            vec[i] -= mean;
            sq += vec[i] * vec[i];
        }
        const invNorm = sq > 0 ? 1 / Math.sqrt(sq) : 0;
        for (let i = 0; i < PROTO_LEN; i++) vec[i] *= invNorm;
        return vec;
    }

    // Build both italic (-12° native) and upright (0° un-sheared) normalized 12x18 prototypes
    // so both in-game slanted badges and web-tracker upright badges match cleanly.
    const DIGIT_PROTOS = [];
    const UPRIGHT_PROTOS = [];
    for (let d = 0; d <= 9; d++) {
        const rows = RAW_DIGIT_BITMAPS[d];
        const raw = new Float32Array(PROTO_LEN);
        for (let r = 0; r < PROTO_H; r++) {
            const row = rows[r];
            for (let c = 0; c < PROTO_W; c++) {
                raw[r * PROTO_W + c] = row.charCodeAt(c) === 35 ? 1.0 : 0.0;
            }
        }
        DIGIT_PROTOS.push(normalizeProto(new Float32Array(raw)));

        // Un-shear horizontally (+12° -> tan(12°) ≈ 0.2125) and re-fit tight bounding box to 12x18
        const shear = 0.2125;
        const pts = [];
        let uMinX = 1e9, uMaxX = -1e9, uMinY = 1e9, uMaxY = -1e9;
        for (let r = 0; r < PROTO_H; r++) {
            const dy = (PROTO_H - 1) * 0.5 - r;
            for (let c = 0; c < PROTO_W; c++) {
                if (raw[r * PROTO_W + c] > 0.5) {
                    const ux = c - dy * shear;
                    pts.push(ux, r);
                    if (ux < uMinX) uMinX = ux;
                    if (ux > uMaxX) uMaxX = ux;
                    if (r < uMinY) uMinY = r;
                    if (r > uMaxY) uMaxY = r;
                }
            }
        }
        const upright = new Float32Array(PROTO_LEN);
        const uW = Math.max(1e-3, uMaxX - uMinX);
        const uH = Math.max(1e-3, uMaxY - uMinY);
        for (let r = 0; r < PROTO_H; r++) {
            const sy = uMinY + ((r + 0.5) / PROTO_H) * uH;
            const dy = (PROTO_H - 1) * 0.5 - sy;
            const r0 = Math.max(0, Math.min(PROTO_H - 1, Math.floor(sy)));
            const r1 = Math.min(PROTO_H - 1, r0 + 1);
            const fy = sy - r0;
            for (let c = 0; c < PROTO_W; c++) {
                const ux = uMinX + ((c + 0.5) / PROTO_W) * uW;
                const sx = ux + dy * shear;
                if (sx < 0 || sx > PROTO_W - 1) continue;
                const c0 = Math.floor(sx);
                const c1 = Math.min(PROTO_W - 1, c0 + 1);
                const fx = sx - c0;
                const v =
                    (1 - fy) * ((1 - fx) * raw[r0 * PROTO_W + c0] + fx * raw[r0 * PROTO_W + c1]) +
                    fy * ((1 - fx) * raw[r1 * PROTO_W + c0] + fx * raw[r1 * PROTO_W + c1]);
                upright[r * PROTO_W + c] = v;
            }
        }
        UPRIGHT_PROTOS.push(normalizeProto(upright));
    }

    const BADGE_CONFIG = {
        COST_ROI: { x0: 4, y0: 2, x1: 68, y1: 56 },
        POWER_ROI: { x0: 172, y0: 2, x1: 236, y1: 56 },
        CHROMA_MIN: 28,
        BOX_HALF_W: 28,
        BOX_HALF_H: 24,
        WHITE_ADAPTIVE_RATIO: 0.76,
        WHITE_MIN_THRESH: 105,
        WHITE_MAX_THRESH: 205,
        WHITE_MAX_SPREAD: 85,
        MIN_DIGIT_H: 12,
        MAX_DIGIT_H: 38,
        MIN_DIGIT_W: 4,
        MAX_DIGIT_W: 30,
        MIN_DIGIT_AREA: 20,
        MIN_GLYPH_CONF: 0.45,
    };

    function findBadgeCenter(rgba, imgW, imgH, roi, isBlue) {
        const x0 = Math.max(0, roi.x0);
        const y0 = Math.max(0, roi.y0);
        const x1 = Math.min(imgW, roi.x1);
        const y1 = Math.min(imgH, roi.y1);
        let sumX = 0, sumY = 0, sumW = 0;

        for (let y = y0; y < y1; y++) {
            const rowOff = y * imgW;
            for (let x = x0; x < x1; x++) {
                const idx = (rowOff + x) << 2;
                const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
                const chroma = isBlue
                    ? b - (r + g) * 0.5
                    : Math.min(r - b, r - g * 0.5);
                if (chroma > BADGE_CONFIG.CHROMA_MIN) {
                    sumX += x * chroma;
                    sumY += y * chroma;
                    sumW += chroma;
                }
            }
        }
        if (sumW < 200) {
            return { cx: Math.round((x0 + x1) * 0.5), cy: Math.round((y0 + y1) * 0.5), found: false };
        }
        return { cx: Math.round(sumX / sumW), cy: Math.round(sumY / sumW), found: true };
    }

    function extractBlobs(rgba, imgW, imgH, cx, cy) {
        const bx0 = Math.max(0, cx - BADGE_CONFIG.BOX_HALF_W);
        const by0 = Math.max(0, cy - BADGE_CONFIG.BOX_HALF_H);
        const bx1 = Math.min(imgW, cx + BADGE_CONFIG.BOX_HALF_W);
        const by1 = Math.min(imgH, cy + BADGE_CONFIG.BOX_HALF_H);
        const bw = bx1 - bx0;
        const bh = by1 - by0;
        if (bw <= 4 || bh <= 4) return { mask: null, bw: 0, bh: 0, blobs: [] };

        // Compute adaptive white threshold from the brightest neutral pixels inside this badge
        // (handles both bright HD captures and dimmer/compressed JPEGs automatically)
        let peakMinC = 0;
        for (let y = 0; y < bh; y++) {
            const rowOff = (by0 + y) * imgW;
            for (let x = 0; x < bw; x++) {
                const idx = (rowOff + bx0 + x) << 2;
                const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
                const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
                const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
                if ((maxC - minC) <= BADGE_CONFIG.WHITE_MAX_SPREAD && minC > peakMinC) {
                    peakMinC = minC;
                }
            }
        }
        const whiteThresh = Math.max(
            BADGE_CONFIG.WHITE_MIN_THRESH,
            Math.min(BADGE_CONFIG.WHITE_MAX_THRESH, Math.round(peakMinC * BADGE_CONFIG.WHITE_ADAPTIVE_RATIO))
        );

        const mask = new Uint8Array(bw * bh);
        for (let y = 0; y < bh; y++) {
            const rowOff = (by0 + y) * imgW;
            for (let x = 0; x < bw; x++) {
                const idx = (rowOff + bx0 + x) << 2;
                const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
                const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
                const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
                if (minC >= whiteThresh && (maxC - minC) <= BADGE_CONFIG.WHITE_MAX_SPREAD) {
                    mask[y * bw + x] = 1;
                }
            }
        }

        const visited = new Uint8Array(bw * bh);
        const queue = new Int32Array(bw * bh);
        const blobs = [];

        for (let i = 0; i < bw * bh; i++) {
            if (!mask[i] || visited[i]) continue;
            let qHead = 0, qTail = 0;
            queue[qTail++] = i;
            visited[i] = 1;

            let minX = bw, maxX = 0, minY = bh, maxY = 0, area = 0;
            let touchesBorder = false;

            while (qHead < qTail) {
                const cur = queue[qHead++];
                const x = cur % bw;
                const y = (cur - x) / bw;
                area++;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
                if (x === 0 || x === bw - 1 || y === 0 || y === bh - 1) touchesBorder = true;

                if (x > 0 && mask[cur - 1] && !visited[cur - 1]) { visited[cur - 1] = 1; queue[qTail++] = cur - 1; }
                if (x + 1 < bw && mask[cur + 1] && !visited[cur + 1]) { visited[cur + 1] = 1; queue[qTail++] = cur + 1; }
                if (y > 0 && mask[cur - bw] && !visited[cur - bw]) { visited[cur - bw] = 1; queue[qTail++] = cur - bw; }
                if (y + 1 < bh && mask[cur + bw] && !visited[cur + bw]) { visited[cur + bw] = 1; queue[qTail++] = cur + bw; }
            }

            const w = maxX - minX + 1;
            const h = maxY - minY + 1;
            // Reject large border-touching artifacts (e.g. silver circular Skill card frames)
            if (touchesBorder && (h > BADGE_CONFIG.MAX_DIGIT_H || w > BADGE_CONFIG.MAX_DIGIT_W)) {
                continue;
            }
            blobs.push({ minX, maxX, minY, maxY, w, h, area, cy: (minY + maxY) * 0.5, cx: (minX + maxX) * 0.5 });
        }

        return { mask, bx0, by0, bw, bh, blobs };
    }

    const _sampleVec = new Float32Array(PROTO_LEN);

    function classifyDigitBlob(rgba, imgW, mask, bx0, by0, bw, blob) {
        // Sample continuous neutral-whiteness grayscale inside the blob bounding box so
        // anti-aliased interior holes (0, 4, 6, 8, 9) keep their contrast even on small crops.
        let sum = 0;
        let maskSum = 0;
        for (let r = 0; r < PROTO_H; r++) {
            const sy = blob.minY + Math.min(blob.h - 1, Math.floor(((r + 0.5) * blob.h) / PROTO_H));
            const imgRowOff = (by0 + sy) * imgW;
            const maskRowOff = sy * bw;
            for (let c = 0; c < PROTO_W; c++) {
                const sx = blob.minX + Math.min(blob.w - 1, Math.floor(((c + 0.5) * blob.w) / PROTO_W));
                const p = (imgRowOff + bx0 + sx) << 2;
                const rv = rgba[p], gv = rgba[p + 1], bv = rgba[p + 2];
                const minC = rv < gv ? (rv < bv ? rv : bv) : (gv < bv ? gv : bv);
                const maxC = rv > gv ? (rv > bv ? rv : bv) : (gv > bv ? gv : bv);
                const wVal = Math.max(0, minC - 0.5 * (maxC - minC));
                _sampleVec[r * PROTO_W + c] = wVal;
                sum += wVal;
                maskSum += mask[maskRowOff + sx];
            }
        }

        // Pure narrow vertical bar (e.g. straight sans-serif "1" with minimal serif)
        const aspect = blob.w / blob.h;
        const fill = maskSum / PROTO_LEN;
        if (aspect <= 0.44 && fill >= 0.55) {
            return { digit: 1, score: 0.85 };
        }

        const mean = sum / PROTO_LEN;
        let sq = 0;
        for (let i = 0; i < PROTO_LEN; i++) {
            _sampleVec[i] -= mean;
            sq += _sampleVec[i] * _sampleVec[i];
        }
        if (sq < 1e-6) return { digit: -1, score: 0 };
        const invNorm = 1 / Math.sqrt(sq);

        let bestDigit = -1;
        let bestScore = -1;
        for (let d = 0; d <= 9; d++) {
            const pItalic = DIGIT_PROTOS[d];
            const pUpright = UPRIGHT_PROTOS[d];
            let dotI = 0, dotU = 0;
            for (let i = 0; i < PROTO_LEN; i++) {
                const v = _sampleVec[i];
                dotI += v * pItalic[i];
                dotU += v * pUpright[i];
            }
            const score = (dotI > dotU ? dotI : dotU) * invNorm;
            if (score > bestScore) {
                bestScore = score;
                bestDigit = d;
            }
        }
        return { digit: bestDigit, score: bestScore };
    }

    function readBadgeNumber(rgba, imgW, imgH, roi, isBlue, allowMultiDigit) {
        const center = findBadgeCenter(rgba, imgW, imgH, roi, isBlue);
        if (!center.found) return { value: null, confidence: 0 };

        const { mask, bx0, by0, bw, bh, blobs } = extractBlobs(rgba, imgW, imgH, center.cx, center.cy);
        if (!mask || blobs.length === 0) return { value: null, confidence: 0 };

        const midX = bw * 0.5;
        const midY = bh * 0.5;
        const digitBlobs = blobs.filter(b =>
            b.h >= BADGE_CONFIG.MIN_DIGIT_H &&
            b.h <= BADGE_CONFIG.MAX_DIGIT_H &&
            b.w >= BADGE_CONFIG.MIN_DIGIT_W &&
            b.w <= BADGE_CONFIG.MAX_DIGIT_W &&
            b.area >= BADGE_CONFIG.MIN_DIGIT_AREA &&
            Math.abs(b.cy - midY) <= 12
        );
        if (digitBlobs.length === 0) return { value: null, confidence: 0 };

        // Filter out smaller rim specular glints (e.g. top-left white highlight on the blue Cost orb)
        const maxH = Math.max(...digitBlobs.map(b => b.h));
        const tallBlobs = digitBlobs.filter(b => b.h >= maxH * 0.72);
        let keptDigits;
        if (!allowMultiDigit) {
            // Cost is always a single digit: pick the tall blob closest to the badge center
            tallBlobs.sort((a, b) =>
                (Math.hypot(a.cx - midX, a.cy - midY) - Math.hypot(b.cx - midX, b.cy - midY))
            );
            keptDigits = [tallBlobs[0]];
        } else {
            // Power can be 1 or 2 digits: pick blobs aligned horizontally near the badge center
            tallBlobs.sort((a, b) =>
                (Math.hypot(a.cx - midX, a.cy - midY) - Math.hypot(b.cx - midX, b.cy - midY))
            );
            const primary = tallBlobs[0];
            keptDigits = tallBlobs
                .filter(b => Math.abs(b.cy - primary.cy) <= 5 && Math.abs(b.cx - midX) <= 18)
                .sort((a, b) => a.minX - b.minX)
                .slice(0, 2);
        }

        if (keptDigits.length === 0) return { value: null, confidence: 0 };

        // Detect optional minus sign to the left of the first digit (for negative Power cards like Hobgoblin)
        let isNegative = false;
        if (allowMultiDigit) {
            const first = keptDigits[0];
            isNegative = blobs.some(b =>
                b.maxX < first.minX + 2 &&
                b.w >= 4 && b.w <= 15 &&
                b.h >= 2 && b.h <= 9 &&
                (b.w / b.h) >= 1.3 &&
                Math.abs(b.cy - first.cy) <= 6
            );
        }

        let value = 0;
        let minConf = 1.0;
        for (const blob of keptDigits) {
            const { digit, score } = classifyDigitBlob(rgba, imgW, mask, bx0, by0, bw, blob);
            if (digit < 0 || score < BADGE_CONFIG.MIN_GLYPH_CONF) {
                return { value: null, confidence: score };
            }
            value = value * 10 + digit;
            if (score < minConf) minConf = score;
        }

        if (isNegative) value = -value;
        return { value, confidence: minConf };
    }

    /**
     * Reads the Energy Cost and Power integers from a normalized 240x336 card RGBA buffer.
     * Returns null for any stat that cannot be read with sufficient confidence.
     */
    function readCardStats(rgba, imgW, imgH) {
        const costRes = readBadgeNumber(rgba, imgW, imgH, BADGE_CONFIG.COST_ROI, true, false);
        const powerRes = readBadgeNumber(rgba, imgW, imgH, BADGE_CONFIG.POWER_ROI, false, true);
        return {
            cost: (costRes.value !== null && costRes.value >= 0 && costRes.value <= 12) ? costRes.value : null,
            costConf: costRes.confidence,
            power: (powerRes.value !== null && powerRes.value >= -20 && powerRes.value <= 30) ? powerRes.value : null,
            powerConf: powerRes.confidence,
        };
    }

    const BadgeDigitReader = { readCardStats };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { BadgeDigitReader };
    } else {
        root.BadgeDigitReader = BadgeDigitReader;
    }
})(typeof self !== 'undefined' ? self : this);
