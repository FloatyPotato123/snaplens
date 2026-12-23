const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { NON_COLLECTIBLE_TOKENS } = require('../src/template_utils.js');
const { LogoMatcher } = require('../src/logo_matcher.js');

let cachedMatcher = null;

function getMatcher() {
    if (cachedMatcher) return cachedMatcher;
    const rootDir = path.join(__dirname, '..');
    const rawTemplates = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/cards_templates.json'), 'utf8'));
    const wasmBinary = fs.readFileSync(path.join(rootDir, 'src/wasm/matcher.wasm'));

    const templates = {};
    for (const [id, tpl] of Object.entries(rawTemplates)) {
        if (!NON_COLLECTIBLE_TOKENS.has(id)) {
            templates[id] = tpl;
        }
    }

    cachedMatcher = new LogoMatcher(templates, wasmBinary);
    return cachedMatcher;
}

function expectedInternalToken() {
    const key = process.env.DISCORD_PUBLIC_KEY || '';
    return crypto.createHash('sha256').update('snaplens-batch:' + key).digest('hex');
}

function verifyInternalToken(headerVal) {
    if (!headerVal || !process.env.DISCORD_PUBLIC_KEY) return false;
    const expected = Buffer.from(expectedInternalToken(), 'utf8');
    const actual = Buffer.from(String(headerVal), 'utf8');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
}

function rgbBase64ToCanvas(rgbBase64, width, height) {
    const rgb = Buffer.from(rgbBase64, 'base64');
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
        rgba[j] = rgb[i];
        rgba[j + 1] = rgb[i + 1];
        rgba[j + 2] = rgb[i + 2];
        rgba[j + 3] = 255;
    }
    return {
        width,
        height,
        getContext: () => ({
            getImageData: () => ({ data: rgba, width, height })
        })
    };
}

module.exports = async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).send('Method Not Allowed');
    }
    if (!verifyInternalToken(req.headers['x-internal-token'])) {
        return res.status(401).send('Unauthorized');
    }

    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const cards = Array.isArray(body && body.cards) ? body.cards : [];
        if (cards.length === 0 || cards.length > 6) {
            return res.status(400).json({ error: 'Invalid batch size' });
        }

        const matcher = getMatcher();
        const results = cards.map((c) => {
            const canvas = rgbBase64ToCanvas(c.rgbBase64, c.width, c.height);
            const ranked = matcher.matchCard(canvas);
            return {
                idx: c.idx,
                candidates: ranked.slice(0, 20)
            };
        });

        return res.status(200).json({ results });
    } catch (err) {
        console.error('[scan-batch] Error:', err);
        return res.status(500).json({ error: err.message || 'Batch scan failed' });
    }
};
