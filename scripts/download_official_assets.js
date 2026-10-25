const fs = require('fs');
const path = require('path');
const https = require('https');

const dbPath = path.join(__dirname, '../data/cards_database.json');
const outDir = path.join(__dirname, '../assets/official_cards');

if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
}

const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));

// Slug normalization map for special names
function getSlugs(card) {
    const name = card.name || card.cardDefId;
    const defId = card.cardDefId;

    const baseSlug = name.toLowerCase()
        .replace(/['’]/g, '')
        .replace(/[^a-z0-9\s-]/g, '')
        .trim()
        .replace(/\s+/g, '-');

    const defSlug = defId.replace(/([A-Z])/g, '-$1').toLowerCase().replace(/^-/, '');

    const candidates = [baseSlug, defSlug];

    // Known variations in MarvelSnapZone naming
    if (defId === 'AntMan') candidates.push('ant-man');
    if (defId === 'SpiderMan') candidates.push('spider-man');
    if (defId === 'IronMan') candidates.push('iron-man');
    if (defId === 'MilesMorales') candidates.push('miles-morales', 'spider-man-miles-morales');
    if (defId === 'JaneFoster') candidates.push('jane-foster-mighty-thor', 'jane-foster');
    if (defId === 'TheCollector') candidates.push('the-collector', 'collector');
    if (defId === 'TheHood') candidates.push('the-hood', 'hood');
    if (defId === 'TheInfinaut') candidates.push('the-infinaut', 'infinaut');
    if (defId === 'SuperSkrull') candidates.push('super-skrull');
    if (defId === 'DoctorStrange') candidates.push('doctor-strange');
    if (defId === 'DoctorDoom') candidates.push('doctor-doom', 'dr-doom');
    if (defId === 'DoctorOctopus') candidates.push('doctor-octopus', 'dr-octopus');
    if (defId === 'MisterFantastic') candidates.push('mister-fantastic', 'mr-fantastic');
    if (defId === 'MisterNegative') candidates.push('mister-negative', 'mr-negative');
    if (defId === 'MrSinister') candidates.push('mister-sinister', 'mr-sinister');

    return [...new Set(candidates)];
}

function downloadFile(url, dest) {
    return new Promise((resolve) => {
        const file = fs.createWriteStream(dest);
        const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' } }, (res) => {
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
        req.setTimeout(8000, () => {
            req.destroy();
            file.close();
            try { fs.unlinkSync(dest); } catch (_) {}
            resolve(false);
        });
    });
}

async function run() {
    console.log(`Starting official asset download for ${db.length} cards...`);
    let downloaded = 0;
    let existing = 0;
    let failed = [];

    // Filter unique cards
    const uniqueCards = [];
    const seen = new Set();
    for (const card of db) {
        if (!card.cardDefId || seen.has(card.cardDefId)) continue;
        seen.add(card.cardDefId);
        uniqueCards.push(card);
    }

    const CONCURRENCY = 6;
    let idx = 0;

    async function worker() {
        while (idx < uniqueCards.length) {
            const card = uniqueCards[idx++];
            const dest = path.join(outDir, `${card.cardDefId}.webp`);

            if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) {
                existing++;
                continue;
            }

            const slugs = getSlugs(card);
            let success = false;
            for (const slug of slugs) {
                const url = `https://marvelsnapzone.com/wp-content/themes/blocksy-child/assets/media/cards/${slug}.webp`;
                success = await downloadFile(url, dest);
                if (success) break;
            }

            if (!success) {
                // Secondary fallback: snap.fan CDN
                const sfUrl = `https://game-assets.snap.fan/card_art_webp/${card.cardDefId}.webp`;
                success = await downloadFile(sfUrl, dest);
            }

            if (success) {
                downloaded++;
                if ((downloaded + existing) % 25 === 0) {
                    console.log(`Progress: ${downloaded + existing}/${uniqueCards.length} assets ready...`);
                }
            } else {
                failed.push(card.cardDefId);
            }
        }
    }

    const workers = [];
    for (let i = 0; i < CONCURRENCY; i++) {
        workers.push(worker());
    }
    await Promise.all(workers);

    console.log(`\n========================================`);
    console.log(`Finished! Ready: ${downloaded + existing}/${uniqueCards.length} (Newly downloaded: ${downloaded})`);
    if (failed.length > 0) {
        console.log(`Failed cards (${failed.length}):`, failed.join(', '));
        fs.writeFileSync(path.join(__dirname, 'assets/failed_downloads.json'), JSON.stringify(failed, null, 2));
    }
    console.log(`========================================`);
}

run().catch(console.error);
