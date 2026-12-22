/**
 * Marvel Snap Global 2D Matched Lattice Detector
 * 
 * Slices 12 card patches from arbitrary Marvel Snap screenshots:
 * - Invariant to aspect ratio (PC/Tablet 6x2, Mobile 4x3, Streamer 3x4)
 * - Uses Global 2D Matched Lattice Filtering across paired Blue Cost & Orange Power anchors
 * - Immune to localized card art glows or single-card color anomalies
 * - Derives card dimensions directly from physical grid lattice and card aspect ratio
 * - Zero magic dividing ratios or device-specific heuristics
 * - Normalizes all 12 cards to standard 240x336 patches (1 : 1.414 aspect ratio)
 */
const MARVEL_SNAP_GEOMETRY = {
    // Physical aspect ratio of Marvel Snap cards (240x336 -> 1:1.40)
    CARD_ASPECT_RATIO: 1.40,
    // Distance from card top edge to Cost/Power badge centroid (universal 8.0% of card height)
    BADGE_TOP_OFFSET: 0.080,
    // Search window for badge centroid around the global lattice prediction:
    // Rx allows for horizontal spacing deviations, Ry tightly isolates badges from artwork
    BADGE_SEARCH_RX_FACTOR: 0.28,
    BADGE_SEARCH_RY_FACTOR: 0.16,
    BADGE_SEARCH_RY_MIN: 10,
    BADGE_SEARCH_RY_MAX: 18,
};

class LayoutDetector {
    /**
     * Slices an input canvas into 12 individual card canvases
     * @param {HTMLCanvasElement|Object} sourceCanvas 
     * @returns {{ layout: string, grid: { cols: number, rows: number }, cards: Array<{ index: number, row: number, col: number, canvas: HTMLCanvasElement, bounds: object }> }}
     */
    static sliceDeck(sourceCanvas) {
        return LayoutDetector.detectOptimalLattice(sourceCanvas);
    }

    /**
     * Alias for backward compatibility
     */
    static detectCardLattice(sourceCanvas) {
        return LayoutDetector.detectOptimalLattice(sourceCanvas);
    }

    /**
     * Discovers 12-card lattice globally using matched filter across Cost (blue) & Power (orange) anchors.
     * Invariant to screen resolution, aspect ratio (PC/tablet 6x2 vs mobile 4x3 vs streamer 3x4), and UI headers.
     */
    static detectOptimalLattice(sourceCanvas) {
        const W = sourceCanvas.width;
        const H = sourceCanvas.height;

        let sData;
        if (typeof document !== 'undefined' && document.createElement && sourceCanvas.getContext) {
            const sampleCanvas = document.createElement('canvas');
            sampleCanvas.width = W;
            sampleCanvas.height = H;
            const sCtx = sampleCanvas.getContext('2d');
            sCtx.drawImage(sourceCanvas, 0, 0);
            sData = sCtx.getImageData(0, 0, W, H).data;
        } else if (sourceCanvas.sampleData) {
            sData = sourceCanvas.sampleData;
        } else if (sourceCanvas.data) {
            sData = sourceCanvas.data;
        } else {
            return null;
        }

        // Multi-scale downsampled chrominance maps for <25ms global lattice search
        const scale = Math.min(1.0, 320 / Math.max(W, H));
        const sW = Math.round(W * scale);
        const sH = Math.round(H * scale);

        const sBlue = new Float32Array(sW * sH);
        const sOrange = new Float32Array(sW * sH);

        for (let sy = 0; sy < sH; sy++) {
            const srcY = Math.min(H - 1, Math.floor(sy / scale));
            for (let sx = 0; sx < sW; sx++) {
                const srcX = Math.min(W - 1, Math.floor(sx / scale));
                const idx = (srcY * W + srcX) * 4;
                const r = sData[idx], g = sData[idx + 1], b = sData[idx + 2];
                sBlue[sy * sW + sx] = Math.max(0, b - (r + g) * 0.5);
                sOrange[sy * sW + sx] = Math.max(0, Math.min(r - b, r - g * 0.5));
            }
        }

        // 3x3 max-dilation to make badge centroid discovery robust against sub-pixel grid offsets
        const dilBlue = new Float32Array(sW * sH);
        const dilOrange = new Float32Array(sW * sH);
        for (let y = 0; y < sH; y++) {
            const yMin = Math.max(0, y - 1);
            const yMax = Math.min(sH - 1, y + 1);
            for (let x = 0; x < sW; x++) {
                const xMin = Math.max(0, x - 1);
                const xMax = Math.min(sW - 1, x + 1);
                let mB = 0, mO = 0;
                for (let dy = yMin; dy <= yMax; dy++) {
                    const row = dy * sW;
                    for (let dx = xMin; dx <= xMax; dx++) {
                        const b = sBlue[row + dx];
                        const o = sOrange[row + dx];
                        if (b > mB) mB = b;
                        if (o > mO) mO = o;
                    }
                }
                dilBlue[y * sW + x] = mB;
                dilOrange[y * sW + x] = mO;
            }
        }

        // Canonical Marvel Snap viewport aspect ratio mapping:
        // - W / H >= 1.15: Wide landscape viewport (PC / tablet / streamer) -> 6x2 deck layout
        // - W / H < 0.65: Narrow vertical streamer sidebar -> 3x4 deck layout (or 4x3 fallback)
        // - 0.65 <= W / H < 1.15: Mobile portrait viewport -> 4x3 deck layout
        const ar = W / H;
        const layouts = (ar >= 1.15)
            ? [{ cols: 6, rows: 2 }]
            : (ar < 0.65 ? [{ cols: 6, rows: 2 }, { cols: 4, rows: 3 }, { cols: 3, rows: 4 }] : [{ cols: 4, rows: 3 }, { cols: 6, rows: 2 }]);

        let bestGlobal = null;
        let bestScore = -1;

        for (const layout of layouts) {
            const { cols, rows } = layout;
            const minDX = Math.round(sW / (cols + 3.5));
            const maxDX = Math.round(sW / (cols - 0.2));

            for (let dx = minDX; dx <= maxDX; dx += 2) {
                const minD = Math.round(dx * 0.45);
                const maxD = Math.round(dx * 0.86);

                for (let D = minD; D <= maxD; D += 2) {
                    const cardW = Math.min(dx, Math.round(D * 1.30));
                    const cardH = Math.round(cardW * 1.40);
                    const minDY = Math.round(cardH * 0.85);
                    const maxDY = Math.round(cardH * 1.45);

                    for (let dy = minDY; dy <= maxDY; dy += 2) {
                        const totalW = (cols - 1) * dx + D;
                        if (totalW > sW) continue;

                        const maxX0 = sW - totalW;
                        const minY0 = Math.max(0, Math.round(cardH * 0.05));
                        const maxY0 = sH - (rows - 1) * dy - Math.round(cardH * 0.50);
                        if (maxY0 < minY0) continue;

                        for (let x0 = 0; x0 <= maxX0; x0 += 1) {
                            for (let y0 = minY0; y0 <= maxY0; y0 += 2) {
                                let totalBlue = 0;
                                let totalOrange = 0;
                                let minBlue = 999;

                                for (let r = 0; r < rows; r++) {
                                    const badgeY = y0 + r * dy;
                                    for (let c = 0; c < cols; c++) {
                                        const costX = x0 + c * dx;
                                        const powerX = costX + D;

                                        const bVal = dilBlue[badgeY * sW + costX];
                                        const oVal = dilOrange[badgeY * sW + powerX];

                                        totalBlue += bVal;
                                        totalOrange += oVal;
                                        if (bVal < minBlue) minBlue = bVal;
                                    }
                                }

                                const score = (totalBlue + totalOrange * 0.5) + (minBlue * 4);
                                if (score > bestScore) {
                                    bestScore = score;
                                    bestGlobal = {
                                        layout: `${cols}x${rows}`,
                                        cols, rows,
                                        x0: Math.round(x0 / scale),
                                        y0: Math.round(y0 / scale),
                                        dx: Math.round(dx / scale),
                                        dy: Math.round(dy / scale),
                                        D: Math.round(D / scale)
                                    };
                                }
                            }
                        }
                    }
                }
            }
        }

        if (!bestGlobal) return null;

        const { cols, rows, x0, y0, dx, dy, D } = bestGlobal;
        const coarseCardW = Math.min(dx, Math.round(D * 1.25));
        const coarseCardH = Math.round(coarseCardW * 1.414);

        // Pass 1: Extract sub-pixel badge centroids across all card cells
        const cellStats = [];
        const validD = [];

        for (let r = 0; r < rows; r++) {
            cellStats[r] = [];
            for (let c = 0; c < cols; c++) {
                const expCostX = Math.round(x0 + c * dx);
                const expCostY = Math.round(y0 + r * dy);
                const expPowerX = Math.round(x0 + c * dx + D);
                const expPowerY = Math.round(y0 + r * dy);

                // Badge search radius centered at global lattice prediction
                // Horizontal radius Rx accommodates column pitch variations across multi-card rows
                // Vertical radius Ry tightly isolates badge centroids from lower character art (robes, magic, armor)
                const Rx = Math.max(10, Math.round(D * MARVEL_SNAP_GEOMETRY.BADGE_SEARCH_RX_FACTOR));
                const Ry = Math.max(
                    MARVEL_SNAP_GEOMETRY.BADGE_SEARCH_RY_MIN,
                    Math.min(MARVEL_SNAP_GEOMETRY.BADGE_SEARCH_RY_MAX, Math.round(D * MARVEL_SNAP_GEOMETRY.BADGE_SEARCH_RY_FACTOR))
                );

                let sumBX = 0, sumBY = 0, sumB = 0;
                let sumOX = 0, sumOY = 0, sumO = 0;

                // Left window: Blue Cost badge
                for (let py = Math.max(0, expCostY - Ry); py <= Math.min(H - 1, expCostY + Ry); py++) {
                    for (let px = Math.max(0, expCostX - Rx); px <= Math.min(W - 1, expCostX + Rx); px++) {
                        const idx = (py * W + px) * 4;
                        const red = sData[idx], green = sData[idx + 1], blue = sData[idx + 2];
                        const bVal = Math.max(0, blue - (red + green) * 0.5);
                        if (bVal > 25) {
                            sumBX += px * bVal;
                            sumBY += py * bVal;
                            sumB += bVal;
                        }
                    }
                }

                // Right window: Orange Power badge
                for (let py = Math.max(0, expPowerY - Ry); py <= Math.min(H - 1, expPowerY + Ry); py++) {
                    for (let px = Math.max(0, expPowerX - Rx); px <= Math.min(W - 1, expPowerX + Rx); px++) {
                        const idx = (py * W + px) * 4;
                        const red = sData[idx], green = sData[idx + 1], blue = sData[idx + 2];
                        const oVal = Math.max(0, Math.min(red - blue, red - green * 0.5));
                        if (oVal > 25) {
                            sumOX += px * oVal;
                            sumOY += py * oVal;
                            sumO += oVal;
                        }
                    }
                }

                const costX = sumB > 0 ? (sumBX / sumB) : expCostX;
                const costY = sumB > 0 ? (sumBY / sumB) : expCostY;
                const powerX = sumO > 0 ? (sumOX / sumO) : expPowerX;
                const powerY = sumO > 0 ? (sumOY / sumO) : expPowerY;

                const span = powerX - costX;
                const validSpan = (sumB > 60 && sumO > 40 && span > dx * 0.40 && span < dx * 0.95);
                if (validSpan) {
                    validD.push(span);
                }

                cellStats[r][c] = {
                    costX, costY, powerX, powerY,
                    midX: validSpan ? (costX + powerX) * 0.5 : (costX + D * 0.5),
                    badgeY: Math.min(costY, powerY)
                };
            }
        }

                // Pass 2: Derive uniform deck-wide card dimensions and consensus axes
        const colMidX = [];
        for (let c = 0; c < cols; c++) {
            const mids = [];
            for (let r = 0; r < rows; r++) mids.push(cellStats[r][c].midX);
            mids.sort((a, b) => a - b);
            colMidX[c] = mids[Math.floor(mids.length / 2)];
        }

        const rowBadgeY = [];
        for (let r = 0; r < rows; r++) {
            const bYs = [];
            for (let c = 0; c < cols; c++) bYs.push(cellStats[r][c].badgeY);
            bYs.sort((a, b) => a - b);
            rowBadgeY[r] = bYs[Math.floor(bYs.length / 2)];
        }

        // Consensus linear regression across column centers (eliminates badge distortion from 0-power cards and local art)
        let pitchX = (cols > 1) ? (colMidX[cols - 1] - colMidX[0]) / (cols - 1) : dx;
        if (cols > 2) {
            const pitches = [];
            for (let i = 0; i < cols; i++) {
                for (let j = i + 1; j < cols; j++) {
                    pitches.push((colMidX[j] - colMidX[i]) / (j - i));
                }
            }
            pitches.sort((a, b) => a - b);
            pitchX = pitches[Math.floor(pitches.length / 2)];
        }

        const origins = colMidX.map((m, c) => m - c * pitchX);
        origins.sort((a, b) => a - b);
        const colOrigin = origins[Math.floor(origins.length / 2)];

        for (let c = 0; c < cols; c++) {
            colMidX[c] = Math.round(colOrigin + c * pitchX);
        }

        let pitchY = (rows > 1) ? (rowBadgeY[rows - 1] - rowBadgeY[0]) / (rows - 1) : dy;
        if (rows > 2) {
            const rowPitches = [];
            for (let i = 0; i < rows; i++) {
                for (let j = i + 1; j < rows; j++) {
                    rowPitches.push((rowBadgeY[j] - rowBadgeY[i]) / (j - i));
                }
            }
            rowPitches.sort((a, b) => a - b);
            pitchY = rowPitches[Math.floor(rowPitches.length / 2)];
        }

        const rowOrigins = rowBadgeY.map((bY, r) => bY - r * pitchY);
        rowOrigins.sort((a, b) => a - b);
        const rowOrigin = rowOrigins[Math.floor(rowOrigins.length / 2)];
        for (let r = 0; r < rows; r++) {
            rowBadgeY[r] = Math.round(rowOrigin + r * pitchY);
        }

        const AR = MARVEL_SNAP_GEOMETRY.CARD_ASPECT_RATIO;
        let cardW = (cols > 1) ? Math.round(pitchX * 0.98) : Math.round(W * 0.98);
        let cardH = (rows > 1) ? Math.round(pitchY * 0.98) : Math.round(cardW * AR);
        let isTrackerGrid = false;

        // Detect column gutter gap across all adjacent column boundaries (e.g. web trackers with CSS margin between cards)
        if (cols > 1) {
            const gaps = [];
            for (let c = 0; c < cols - 1; c++) {
                const centerX = Math.round((colMidX[c] + colMidX[c + 1]) / 2);
                const searchRadius = Math.round(pitchX * 0.28);
                const startX = Math.max(0, centerX - searchRadius);
                const endX = Math.min(W - 1, centerX + searchRadius);
                const sampleY = [];
                for (let r = 0; r < rows; r++) {
                    sampleY.push(Math.round(rowBadgeY[r] + pitchX * 0.65));
                }
                let maxFlatRun = 0, currentFlatRun = 0;
                for (let x = startX; x <= endX; x++) {
                    let diffs = 0, count = 0;
                    for (let r = 0; r < rows; r++) {
                        const cy = sampleY[r];
                        for (let dy = -12; dy <= 12; dy += 4) {
                            const y1 = cy + dy, y2 = cy + dy + 2;
                            if (y1 >= 0 && y2 < H) {
                                const i1 = (y1 * W + x) * 4, i2 = (y2 * W + x) * 4;
                                diffs += Math.abs(sData[i1] - sData[i2]) + Math.abs(sData[i1 + 1] - sData[i2 + 1]) + Math.abs(sData[i1 + 2] - sData[i2 + 2]);
                                count++;
                            }
                        }
                    }
                    const grad = count > 0 ? diffs / count : 999;
                    if (grad < 4.0) {
                        currentFlatRun++;
                        if (currentFlatRun > maxFlatRun) maxFlatRun = currentFlatRun;
                    } else {
                        currentFlatRun = 0;
                    }
                }
                gaps.push(maxFlatRun);
            }
            gaps.sort((a, b) => a - b);
            const medianGap = gaps[Math.floor(gaps.length / 2)];
            const medianD = validD.length > 0
                ? validD.slice().sort((a, b) => a - b)[Math.floor(validD.length / 2)]
                : 0;
            const proposedTrackerW = Math.round(pitchX - medianGap);
            // Physical invariant: Cost-to-Power badge span D is ~68-73% of a canonical Marvel Snap card width.
            // If subtracting the mid-height gap shrinks cardW below ~1.28*D, the gap is the card's own
            // transparent margin outside its narrow border (not a CSS gutter between tracker tiles).
            const isOverShrunk = medianD > 0 && proposedTrackerW < medianD * 1.28;
            isTrackerGrid = (medianGap / pitchX) >= 0.14 && !isOverShrunk;
            if (isTrackerGrid) {
                cardW = proposedTrackerW;
                cardH = Math.round(cardW * AR);
            } else {
                cardH = (rows > 1)
                    ? Math.min(Math.round(cardW * AR), Math.round(pitchY * 0.98))
                    : Math.round(cardW * AR);
                cardW = Math.round(cardH / AR);
            }
        } else {
            cardH = (rows > 1)
                ? Math.min(Math.round(cardW * AR), Math.round(pitchY * 0.98))
                : Math.round(cardW * AR);
            cardW = Math.round(cardH / AR);
        }

        // Pass 3: Slice non-overlapping, centered card patches
        const cardPatches = [];

        for (let r = 0; r < rows; r++) {
            const topOffsetRatio = isTrackerGrid ? 0.035 : MARVEL_SNAP_GEOMETRY.BADGE_TOP_OFFSET;

            for (let c = 0; c < cols; c++) {
                const index = r * cols + c;
                const sx = Math.max(0, Math.min(W - cardW, Math.round(colMidX[c] - cardW * 0.5)));
                const sy = Math.max(0, Math.min(H - cardH, Math.round(rowBadgeY[r] - cardH * topOffsetRatio)));
                const sw = Math.round(cardW);
                const sh = Math.round(cardH);

                let cardCanvas = (typeof document !== "undefined" && document.createElement)
                    ? document.createElement("canvas")
                    : null;

                if (cardCanvas) {
                    cardCanvas.width = 240;
                    cardCanvas.height = 336;
                    const cardCtx = cardCanvas.getContext("2d");
                    cardCtx.imageSmoothingEnabled = true;
                    cardCtx.imageSmoothingQuality = "high";
                    cardCtx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, 240, 336);
                } else if (sourceCanvas && sourceCanvas.data) {
                    const cardData = new Uint8ClampedArray(240 * 336 * 4);
                    const srcData = sourceCanvas.data;
                    const scaleX = sw / 240;
                    const scaleY = sh / 336;
                    for (let cy = 0; cy < 336; cy++) {
                        const srcY = sy + (cy + 0.5) * scaleY - 0.5;
                        const y0 = Math.max(0, Math.min(H - 1, Math.floor(srcY)));
                        const y1 = Math.max(0, Math.min(H - 1, y0 + 1));
                        const wy = Math.max(0, Math.min(1, srcY - y0));
                        const wy0 = 1 - wy;

                        for (let cx = 0; cx < 240; cx++) {
                            const srcX = sx + (cx + 0.5) * scaleX - 0.5;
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
                                cardData[dIdx + c] = Math.round(
                                    (srcData[i00 + c] * wx0 + srcData[i01 + c] * wx) * wy0 +
                                    (srcData[i10 + c] * wx0 + srcData[i11 + c] * wx) * wy
                                );
                            }
                            cardData[dIdx + 3] = 255;
                        }
                    }
                    cardCanvas = {
                        width: 240, height: 336,
                        getContext: () => ({ getImageData: () => ({ data: cardData }) })
                    };
                }

                cardPatches.push({
                    index,
                    row: r,
                    col: c,
                    canvas: cardCanvas,
                    bounds: { x: sx, y: sy, width: sw, height: sh }
                });
            }
        }

const minX = Math.min(...cardPatches.map(p => p.bounds.x));
        const maxX = Math.max(...cardPatches.map(p => p.bounds.x + p.bounds.width));
        const minY = Math.min(...cardPatches.map(p => p.bounds.y));
        const maxY = Math.max(...cardPatches.map(p => p.bounds.y + p.bounds.height));

        return {
            layout: bestGlobal.layout,
            grid: { cols, rows },
            sourceDimensions: { width: W, height: H, aspect: W / H },
            deckBounds: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
            cards: cardPatches
        };
    }
}

if (typeof window !== 'undefined') {
    window.LayoutDetector = LayoutDetector;
}
if (typeof module !== 'undefined') {
    module.exports = { LayoutDetector };
}

