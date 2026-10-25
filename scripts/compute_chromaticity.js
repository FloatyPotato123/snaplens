const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

console.log('--- Computing Official Logo Chromaticity for All Cards ---');

const dbPath = path.join(__dirname, '../data/cards_database.json');
const tplPath = path.join(__dirname, '../data/cards_templates.json');
const cards = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
const tpls = JSON.parse(fs.readFileSync(tplPath, 'utf8'));

let processed = 0;
let colorCount = 0;

for (const card of cards) {
    const defId = card.cardDefId;
    const webpPath = path.join(__dirname, `../assets/official_cards/${defId}.webp`);
    if (!fs.existsSync(webpPath)) continue;

    const tmpBmp = path.join(__dirname, `../assets/temp_chrom_${process.pid}.bmp`);
    try {
        execSync(`sips -s format bmp "${webpPath}" --out "${tmpBmp}" 2>/dev/null`);
        const bmp = fs.readFileSync(tmpBmp);
        fs.unlinkSync(tmpBmp);

        const W = bmp.readInt32LE(18), H = Math.abs(bmp.readInt32LE(22));
        const bpp = bmp.readUInt16LE(28);
        const rowSize = Math.floor((bpp * W + 31) / 32) * 4;
        const offset = bmp.readUInt32LE(10);

        // Logo region at the bottom: y in [750, 980] in 1024x1024
        let rSum = 0, gSum = 0, bSum = 0, satCount = 0;
        for (let y = 750; y < 980; y += 2) {
            const actualY = H - 1 - y;
            for (let x = 160; x < 870; x += 2) {
                const idx = offset + actualY * rowSize + x * 4;
                const a = bmp[idx + 3];
                if (a > 100) {
                    const b = bmp[idx], g = bmp[idx + 1], r = bmp[idx + 2];
                    const max = Math.max(r, g, b), min = Math.min(r, g, b);
                    if (max - min > 35) { // Saturated color pixel
                        rSum += r; gSum += g; bSum += b;
                        satCount++;
                    }
                }
            }
        }

        if (tpls[defId]) {
            if (satCount > 50) {
                const tot = rSum + gSum + bSum + 1e-5;
                tpls[defId].chrom = [
                    Math.round((rSum / tot) * 1000) / 1000,
                    Math.round((gSum / tot) * 1000) / 1000,
                    Math.round((bSum / tot) * 1000) / 1000
                ];
                colorCount++;
            } else {
                tpls[defId].chrom = [0.333, 0.333, 0.333];
            }
            processed++;
        }
    } catch (_) {
        if (fs.existsSync(tmpBmp)) fs.unlinkSync(tmpBmp);
    }
}

console.log(`Computed chromaticity for ${processed} cards (${colorCount} color cards, ${processed - colorCount} neutral/white)`);
console.log('Hawkeye chrom:', tpls['Hawkeye']?.chrom);
console.log('Yellowjacket chrom:', tpls['Yellowjacket']?.chrom);
console.log('IronMan chrom:', tpls['IronMan']?.chrom);

fs.writeFileSync(tplPath, JSON.stringify(tpls));
console.log('Updated data/cards_templates.json with chromaticity vectors.');
