const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { NON_COLLECTIBLE_TOKENS } = require('../src/template_utils.js');
const { LogoMatcher } = require('../src/logo_matcher.js');

let cachedMatcher = null;

/**
 * Loads and caches the WASM LogoMatcher + filtered templates at module scope
 * so warm Vercel containers reuse them across requests without re-parsing JSON.
 */
function getCachedMatcher() {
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

/**
 * Derives the shared internal auth token used between api/discord.js and api/scan-batch.js.
 */
function getInternalToken() {
    const key = process.env.DISCORD_PUBLIC_KEY || '';
    return crypto.createHash('sha256').update('snaplens-batch:' + key).digest('hex');
}

module.exports = { getCachedMatcher, getInternalToken };
