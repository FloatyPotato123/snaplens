/**
 * Daily Automated Marvel Snap Card Ingestion Pipeline
 * 
 * Runs continuously via GitHub Actions / local cron to ingest newly released
 * or datamined cards into cards_database.json, fetch official high-res assets,
 * and precompute clean ZNCC logo templates.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execSync } = require('child_process');

const dbPath = path.join(__dirname, '../data/cards_database.json');
const tplPath = path.join(__dirname, '../data/cards_templates.json');
const assetsDir = path.join(__dirname, '../assets/official_cards');

if (!fs.existsSync(assetsDir)) {
    fs.mkdirSync(assetsDir, { recursive: true });
}

function fetchJson(url) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (MarvelSnapDeckScanner/2.0)' } }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                return resolve(null);
            }
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    resolve(null);
                }
            });
        }).on('error', () => resolve(null));
    });
}

function downloadFile(url, dest) {
    return new Promise((resolve) => {
        const file = fs.createWriteStream(dest);
        const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 10000 }, (res) => {
            if (res.statusCode === 200) {
                res.pipe(file);
                file.on('finish', () => {
                    file.close();
                    resolve(true);
                });
            } else {
                file.close();
                try { fs.unlinkSync(dest); } catch (_) {}
                resolve(false);
            }
        });
        req.on('error', () => {
            file.close();
            try { fs.unlinkSync(dest); } catch (_) {}
            resolve(false);
        });
        req.on('timeout', () => {
            req.destroy();
            file.close();
            try { fs.unlinkSync(dest); } catch (_) {}
            resolve(false);
        });
    });
}

function extractTemplateFromCard(webpPath, defId, name, cost, power) {
    const tmpBmp = path.join('/tmp', `ingest_${defId}_${Date.now()}.bmp`);
    try {
        execSync(`sips -s format bmp "${webpPath}" --out "${tmpBmp}" 2>/dev/null`);
        const bmp = fs.readFileSync(tmpBmp);
        try { fs.unlinkSync(tmpBmp); } catch (_) {}

        const W = bmp.readInt32LE(18), H = Math.abs(bmp.readInt32LE(22));
        const bpp = bmp.readUInt16LE(28);
        const rowSize = Math.floor((bpp * W + 31) / 32) * 4;
        const offset = bmp.readUInt32LE(10);
        const bytesPerPixel = bpp / 8;

        function getPix(x, y) {
            if (x < 0 || x >= W || y < 0 || y >= H) return [0, 0, 0, 0];
            const actualY = H - 1 - y;
            const idx = offset + actualY * rowSize + x * bytesPerPixel;
            return [bmp[idx+2], bmp[idx+1], bmp[idx], bytesPerPixel === 4 ? bmp[idx+3] : 255];
        }

        // Canonical card geometry in 1024x1024 official asset:
        // Card frame spans x in [150, 870], y in [20, 1000]
        const cardW = 720, cardH = 980;
        const cropX0 = Math.round(150 + 0.05 * cardW);
        const cropX1 = Math.round(150 + 0.95 * cardW);
        const cropY0 = Math.round(20 + 0.80 * cardH);
        const cropY1 = Math.round(20 + 0.98 * cardH);

        const rawW = cropX1 - cropX0 + 1;
        const rawH = cropY1 - cropY0 + 1;
        const targetW = 228;
        const scale = targetW / rawW;
        const targetH = Math.round(rawH * scale);

        const gray = new Float32Array(targetW * targetH);
        const mask = new Uint8Array(targetW * targetH);
        let sum = 0, count = 0;

        for (let dy = 0; dy < targetH; dy++) {
            const sy = cropY0 + dy / scale;
            for (let dx = 0; dx < targetW; dx++) {
                const sx = cropX0 + dx / scale;
                const x0 = Math.floor(sx), y0 = Math.floor(sy);
                const [r, g, b, a] = getPix(x0, y0);
                const dIdx = dy * targetW + dx;

                // Mask active title letter strokes: high contrast, colored fill, or dark outline
                const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                const isStroke = (a > 100 && (lum > 140 || lum < 45 || Math.max(r, g, b) - Math.min(r, g, b) > 30));

                if (isStroke) {
                    mask[dIdx] = 1;
                    gray[dIdx] = lum;
                    sum += lum;
                    count++;
                }
            }
        }

        if (count < 500) return null;

        const mean = sum / count;
        let std = 0;
        const sGray = new Int8Array(targetW * targetH);
        for (let i = 0; i < targetW * targetH; i++) {
            if (mask[i]) {
                const v = Math.max(-128, Math.min(127, Math.round(gray[i] - mean)));
                sGray[i] = v;
                std += v * v;
            }
        }
        std = Math.sqrt(std);

        const maskBytes = new Uint8Array(Math.ceil((targetW * targetH) / 8));
        for (let i = 0; i < targetW * targetH; i++) {
            if (mask[i]) maskBytes[i >> 3] |= (1 << (i & 7));
        }

        return {
            sw: targetW,
            sh: targetH,
            sCount: count,
            sStd: std,
            mask: Buffer.from(maskBytes).toString('base64'),
            gray: Buffer.from(sGray.buffer).toString('base64'),
            name: name || defId,
            cost: cost !== undefined ? cost : 0,
            power: power !== undefined ? power : 0
        };
    } catch (e) {
        return null;
    }
}

async function runIngestion() {
    console.log('================================================================================');
    console.log('🔄 MARVEL SNAP AUTOMATED DAILY CARD INGESTION PIPELINE');
    console.log('================================================================================\n');

    const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const tpls = JSON.parse(fs.readFileSync(tplPath, 'utf8'));
    const existingIds = new Set(db.map(c => c.cardDefId));

    console.log(`[Database] Current card count: ${db.length} cards, ${Object.keys(tpls).length} templates.`);
    console.log(`[Source] Querying Marvel Snap Zone API for newly released & datamined cards...`);

    const mszData = await fetchJson('https://marvelsnapzone.com/getinfo/?searchtype=cards&cachebypass=' + Date.now());
    let newCardsCount = 0;

    if (mszData && Array.isArray(mszData)) {
        for (const item of mszData) {
            const defId = item.carddefid || item.defid || item.id;
            if (!defId || existingIds.has(defId)) continue;
            if (defId.endsWith('Classic')) continue; // Skip fake duplicate entries

            const isCollectible = item.source !== 'Token' && item.obtainable !== false;
            const newCard = {
                cardDefId: defId,
                name: item.name || defId,
                cost: parseInt(item.cost, 10) || 0,
                power: parseInt(item.power, 10) || 0,
                ability: item.ability || item.description || '',
                obtainable: isCollectible
            };

            db.push(newCard);
            existingIds.add(defId);
            newCardsCount++;
            console.log(`✨ Discovered new card: ${newCard.name} (${defId}) - Cost: ${newCard.cost}, Power: ${newCard.power}`);

            // Download official webp asset
            const destWebp = path.join(assetsDir, `${defId}.webp`);
            const assetUrl = `https://static.marvelsnap.pro/cards/${defId}.webp`;
            const ok = await downloadFile(assetUrl, destWebp);

            if (ok) {
                console.log(`   Downloaded official artwork: ${destWebp}`);
                const tpl = extractTemplateFromCard(destWebp, defId, newCard.name, newCard.cost, newCard.power);
                if (tpl) {
                    tpls[defId] = tpl;
                    console.log(`   Generated clean template for ${defId}: sw=${tpl.sw}, sh=${tpl.sh}, points=${tpl.sCount}`);
                }
            }
        }
    }

    if (newCardsCount > 0) {
        fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
        fs.writeFileSync(tplPath, JSON.stringify(tpls));
        console.log(`\n🎉 Ingestion complete: successfully added ${newCardsCount} new cards to database and templates.`);
    } else {
        console.log(`\n✅ Database is already 100% up to date with the latest Marvel Snap card releases.`);
    }
}

if (require.main === module) {
    runIngestion().catch(console.error);
}

module.exports = { runIngestion, extractTemplateFromCard };
