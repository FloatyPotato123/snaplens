const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { waitUntil } = require('@vercel/functions');

const { NON_COLLECTIBLE_TOKENS } = require('../src/template_utils.js');
const { LogoMatcher } = require('../src/logo_matcher.js');
const { DeckScanner } = require('../src/deck_scanner.js');

const SNAPLENS_URL = 'https://floatypotato123.github.io/snaplens/';
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const EPHEMERAL_FLAG = 64;

let cachedCardsDb = null;
let cachedLocalMatcher = null;

function getCardsDb() {
    if (cachedCardsDb) return cachedCardsDb;
    const rootDir = path.join(__dirname, '..');
    cachedCardsDb = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/cards_database.json'), 'utf8'));
    return cachedCardsDb;
}

function getLocalMatcher() {
    if (cachedLocalMatcher) return cachedLocalMatcher;
    const rootDir = path.join(__dirname, '..');
    const rawTemplates = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/cards_templates.json'), 'utf8'));
    const wasmBinary = fs.readFileSync(path.join(rootDir, 'src/wasm/matcher.wasm'));

    const templates = {};
    for (const [id, tpl] of Object.entries(rawTemplates)) {
        if (!NON_COLLECTIBLE_TOKENS.has(id)) {
            templates[id] = tpl;
        }
    }

    cachedLocalMatcher = new LogoMatcher(templates, wasmBinary);
    return cachedLocalMatcher;
}

function getInternalToken() {
    const key = process.env.DISCORD_PUBLIC_KEY || '';
    return crypto.createHash('sha256').update('snaplens-batch:' + key).digest('hex');
}

function canvasToRgbBase64(cardCanvas) {
    const { data } = cardCanvas.getContext('2d').getImageData(0, 0, cardCanvas.width, cardCanvas.height);
    const rgb = Buffer.allocUnsafe((data.length >> 2) * 3);
    for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
        rgb[j] = data[i];
        rgb[j + 1] = data[i + 1];
        rgb[j + 2] = data[i + 2];
    }
    return rgb.toString('base64');
}

async function fanOutBatches(slotResults, batchUrl) {
    const BATCH_SIZE = 1; // 12 cards -> 12 parallel Vercel containers (1 card each)
    const token = getInternalToken();
    const batches = [];
    for (let i = 0; i < slotResults.length; i += BATCH_SIZE) {
        batches.push(slotResults.slice(i, i + BATCH_SIZE).map((s, offset) => ({
            idx: i + offset,
            width: s.cardCanvas.width,
            height: s.cardCanvas.height,
            rgbBase64: canvasToRgbBase64(s.cardCanvas)
        })));
    }

    const pools = new Array(slotResults.length);
    const batchResults = await Promise.all(batches.map(async (cards) => {
        try {
            const res = await fetch(batchUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-internal-token': token
                },
                body: JSON.stringify({ cards })
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json();
            return json.results;
        } catch (err) {
            console.warn('[Discord] Batch fan-out failed, falling back locally for batch:', err.message);
            const localMatcher = getLocalMatcher();
            return cards.map((c) => ({
                idx: c.idx,
                candidates: localMatcher.matchCard(slotResults[c.idx].cardCanvas).slice(0, 20)
            }));
        }
    }));

    for (const group of batchResults) {
        for (const item of group) {
            pools[item.idx] = item.candidates;
        }
    }
    return pools;
}

function verifyDiscordSignature(rawBody, signatureHex, timestamp, publicKeyHex) {
    if (!signatureHex || !timestamp || !publicKeyHex) return false;
    try {
        // Wrap raw 32-byte Ed25519 public key in ASN.1 SPKI DER header
        const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
        const pubKeyDer = Buffer.concat([spkiPrefix, Buffer.from(publicKeyHex, 'hex')]);
        const keyObj = crypto.createPublicKey({ key: pubKeyDer, format: 'der', type: 'spki' });
        return crypto.verify(
            null,
            Buffer.from(timestamp + rawBody, 'utf8'),
            keyObj,
            Buffer.from(signatureHex, 'hex')
        );
    } catch (_) {
        return false;
    }
}

async function readRawBody(req) {
    if (typeof req.body === 'string') return req.body;
    if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
    const chunks = [];
    for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

function extractImageUrl(message) {
    if (!message) return null;
    if (Array.isArray(message.attachments)) {
        for (const att of message.attachments) {
            const isImgType = att.content_type && att.content_type.startsWith('image/');
            const isImgExt = att.filename && /\.(png|jpe?g|webp)$/i.test(att.filename);
            if ((isImgType || isImgExt) && att.url) return att.url;
        }
    }
    if (Array.isArray(message.embeds)) {
        for (const emb of message.embeds) {
            if (emb.image && emb.image.url) return emb.image.url;
            if (emb.thumbnail && emb.thumbnail.url) return emb.thumbnail.url;
        }
    }
    return null;
}

async function scanImageBuffer(imageBuffer, batchUrl = null) {
    const { data, info } = await sharp(imageBuffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const cardsDb = getCardsDb();
    const scanner = new DeckScanner(cardsDb, batchUrl ? null : getLocalMatcher());
    if (batchUrl) {
        scanner.externalBatchMatcher = (slotResults) => fanOutBatches(slotResults, batchUrl);
    }

    const rgbaSource = {
        data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
        width: info.width,
        height: info.height
    };
    return scanner.scanDeck(rgbaSource);
}

function buildMessageUrl(interaction, targetId) {
    if (!targetId || !interaction.channel_id) return null;
    const guildPart = interaction.guild_id || '@me';
    return `https://discord.com/channels/${guildPart}/${interaction.channel_id}/${targetId}`;
}

function formatDeckPayload(result, { authorName, messageUrl, imageUrl, isPublic = false, fullImage = false }) {
    const cards = (result.cards || []).map(s => s.selectedCard).filter(Boolean);
    const sorted = [...cards].sort((a, b) => {
        const ca = a.cost ?? 0;
        const cb = b.cost ?? 0;
        if (ca !== cb) return ca - cb;
        return (a.name || a.cardDefId || '').localeCompare(b.name || b.cardDefId || '');
    });

    const lines = sorted.map(c => `\`(${c.cost ?? '?'})\` ${c.name || c.cardDefId}`);
    const mid = Math.ceil(lines.length / 2);
    const leftCol = lines.slice(0, mid).join('\n') || '\u200b';
    const rightCol = lines.slice(mid).join('\n') || '\u200b';

    const title = authorName ? `${authorName}'s Deck` : 'Marvel Snap Deck';
    const embed = {
        color: 0xfbbf24,
        title,
        fields: [
            { name: '\u200b', value: leftCol, inline: true },
            { name: '\u200b', value: rightCol, inline: true },
            { name: 'Deck Code', value: `\`${result.deckCode}\``, inline: false }
        ]
    };
    if (messageUrl) embed.url = messageUrl;
    if (imageUrl) {
        if (fullImage) {
            embed.image = { url: imageUrl };
        } else {
            embed.thumbnail = { url: imageUrl };
        }
    }

    const editUrl = `${SNAPLENS_URL}?deck=${encodeURIComponent(result.deckCode)}`;
    const buttons = [{ type: 2, style: 5, label: 'Edit in SnapLens', url: editUrl }];
    if (!isPublic) {
        buttons.push({ type: 2, style: 2, label: 'Post to Channel', custom_id: 'post_public' });
    }

    return {
        embeds: [embed],
        components: [{ type: 1, components: buttons }]
    };
}

async function patchOriginalResponse(applicationId, token, payload) {
    const url = `https://discord.com/api/v10/webhooks/${applicationId}/${token}/messages/@original`;
    const res = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    if (!res.ok) {
        const txt = await res.text().catch(() => '');
        console.error(`[Discord] Webhook PATCH failed (${res.status}):`, txt);
    }
}

async function postChannelMessage(channelId, payload) {
    const botToken = process.env.DISCORD_BOT_TOKEN;
    if (!botToken || !channelId) return false;
    try {
        const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bot ${botToken}`
            },
            body: JSON.stringify(payload)
        });
        if (res.ok) return true;
        const txt = await res.text().catch(() => '');
        console.warn(`[Discord] Bot channel POST fell back to webhook (${res.status}):`, txt);
        return false;
    } catch (err) {
        console.warn('[Discord] Bot channel POST error, falling back to webhook:', err.message);
        return false;
    }
}

async function postFollowUp(applicationId, token, payload) {
    const url = `https://discord.com/api/v10/webhooks/${applicationId}/${token}`;
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, 300));
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        if (res.ok) return;
        const txt = await res.text().catch(() => '');
        if (res.status === 404 && attempt === 0) continue;
        console.error(`[Discord] Webhook followup POST failed (${res.status}):`, txt);
        return;
    }
}

async function deleteOriginalResponse(applicationId, token) {
    const url = `https://discord.com/api/v10/webhooks/${applicationId}/${token}/messages/@original`;
    const res = await fetch(url, { method: 'DELETE' });
    if (!res.ok) {
        const txt = await res.text().catch(() => '');
        console.error(`[Discord] Webhook DELETE failed (${res.status}):`, txt);
    }
}

async function processScanAndFollowUp(interaction, imageUrl, batchUrl = null, meta = {}) {
    try {
        const imgRes = await fetch(imageUrl);
        if (!imgRes.ok) throw new Error(`Could not download image (HTTP ${imgRes.status})`);
        const contentLen = Number(imgRes.headers.get('content-length') || 0);
        if (contentLen > MAX_IMAGE_BYTES) throw new Error('Image is too large (max 15 MB).');

        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.byteLength > MAX_IMAGE_BYTES) throw new Error('Image is too large (max 15 MB).');

        const result = await scanImageBuffer(buf, batchUrl);
        if (!result || !result.deckCode) {
            throw new Error('Could not detect a 12-card Marvel Snap deck in this image.');
        }

        const payload = formatDeckPayload(result, { ...meta, imageUrl });
        await patchOriginalResponse(interaction.application_id, interaction.token, payload);
    } catch (err) {
        console.error('[Discord] Scan failed:', err);
        const errContent = `Could not scan deck: ${err.message || 'Unknown error'}`;
        if (meta.isPublic) {
            await deleteOriginalResponse(interaction.application_id, interaction.token);
            await postFollowUp(interaction.application_id, interaction.token, {
                flags: EPHEMERAL_FLAG,
                content: errContent
            });
        } else {
            await patchOriginalResponse(interaction.application_id, interaction.token, {
                content: errContent
            });
        }
    }
}

async function handler(req, res) {
    if (req.method === 'GET') {
        return res.status(200).json({ status: 'ok', service: 'SnapLens Discord App' });
    }
    if (req.method !== 'POST') {
        return res.status(405).send('Method Not Allowed');
    }

    const publicKey = process.env.DISCORD_PUBLIC_KEY;
    if (!publicKey) {
        return res.status(500).send('DISCORD_PUBLIC_KEY is not configured');
    }

    const rawBody = await readRawBody(req);
    const signature = req.headers['x-signature-ed25519'];
    const timestamp = req.headers['x-signature-timestamp'];

    if (!verifyDiscordSignature(rawBody, signature, timestamp, publicKey)) {
        return res.status(401).send('Invalid request signature');
    }

    const interaction = JSON.parse(rawBody);

    // 1. Discord endpoint verification PING
    if (interaction.type === 1) {
        return res.status(200).json({ type: 1 });
    }

    // 2. Application Commands: Slash Command ("/deck") & Message Context Menu ("Get Deck Code")
    if (interaction.type === 2) {
        const host = req.headers['x-forwarded-host'] || req.headers.host || process.env.VERCEL_URL;
        const batchUrl = host ? (host.startsWith('http') ? `${host}/api/scan-batch` : `https://${host}/api/scan-batch`) : null;

        // 2a. Slash command: /deck image:<attachment> (public post with full-width screenshot)
        if (interaction.data && (interaction.data.type === 1 || interaction.data.name === 'deck')) {
            const imgOpt = (interaction.data.options || []).find(o => o.name === 'image');
            const attId = imgOpt && imgOpt.value;
            const resolvedAtts = interaction.data.resolved && interaction.data.resolved.attachments;
            const att = attId && resolvedAtts ? resolvedAtts[attId] : null;
            const isImgType = att && att.content_type && att.content_type.startsWith('image/');
            const isImgExt = att && att.filename && /\.(png|jpe?g|webp)$/i.test(att.filename);

            if (!att || !att.url || (!isImgType && !isImgExt)) {
                return res.status(200).json({
                    type: 4,
                    data: {
                        flags: EPHEMERAL_FLAG,
                        content: 'Please attach a valid PNG, JPG, or WebP deck screenshot.'
                    }
                });
            }

            const invoker = (interaction.member && interaction.member.user) || interaction.user;
            const authorName = invoker ? (invoker.global_name || invoker.username) : null;
            waitUntil(processScanAndFollowUp(interaction, att.url, batchUrl, {
                authorName,
                isPublic: true,
                fullImage: true
            }));
            return res.status(200).json({ type: 5 });
        }

        // 2b. Message Context Menu: "Get Deck Code" (ephemeral with "Post to Channel" button)
        const targetId = interaction.data && interaction.data.target_id;
        const resolvedMsgs = interaction.data && interaction.data.resolved && interaction.data.resolved.messages;
        const targetMsg = targetId && resolvedMsgs ? resolvedMsgs[targetId] : null;
        const imageUrl = extractImageUrl(targetMsg);

        if (!imageUrl) {
            return res.status(200).json({
                type: 4,
                data: {
                    flags: EPHEMERAL_FLAG,
                    content: 'No deck screenshot found on that message. Right-click a message with an image attachment.'
                }
            });
        }

        const author = targetMsg && targetMsg.author;
        const authorName = author ? (author.global_name || author.username) : null;
        const messageUrl = buildMessageUrl(interaction, targetId);
        waitUntil(processScanAndFollowUp(interaction, imageUrl, batchUrl, { authorName, messageUrl }));
        return res.status(200).json({
            type: 5,
            data: { flags: EPHEMERAL_FLAG }
        });
    }

    // 3. "Post to Channel" button click
    if (interaction.type === 3 && interaction.data && interaction.data.custom_id === 'post_public') {
        const content = (interaction.message && interaction.message.content) || '';
        const embeds = (interaction.message && interaction.message.embeds) || [];
        if (!content && embeds.length === 0) {
            return res.status(200).json({
                type: 4,
                data: { flags: EPHEMERAL_FLAG, content: 'Nothing to post.' }
            });
        }

        // Preserve only the "Edit in SnapLens" link button on the public post
        const linkBtn = interaction.message.components?.[0]?.components?.find(c => c.style === 5);
        const publicComponents = linkBtn ? [{ type: 1, components: [linkBtn] }] : [];
        const updatedComponents = [
            {
                type: 1,
                components: [
                    ...(linkBtn ? [linkBtn] : []),
                    { type: 2, style: 2, label: 'Posted', custom_id: 'post_public', disabled: true }
                ]
            }
        ];

        const publicPayload = { embeds, components: publicComponents };
        if (content) publicPayload.content = content;

        // ACK by updating the ephemeral message (disabling the button), then post publicly.
        // If the bot is installed in the server (DISCORD_BOT_TOKEN), post directly to the channel
        // with no reply header; otherwise fall back to the interaction webhook for personal installs.
        const responseSent = new Promise(resolve => res.once('finish', resolve));
        waitUntil(
            responseSent
                .then(() => new Promise(r => setTimeout(r, 100)))
                .then(async () => {
                    const posted = await postChannelMessage(interaction.channel_id, publicPayload);
                    if (!posted) {
                        await postFollowUp(interaction.application_id, interaction.token, publicPayload);
                    }
                })
        );

        return res.status(200).json({
            type: 7,
            data: { components: updatedComponents }
        });
    }

    return res.status(400).json({ error: 'Unsupported interaction type' });
}

handler.config = { api: { bodyParser: false } };
handler._internal = { verifyDiscordSignature, extractImageUrl, scanImageBuffer, formatDeckPayload };

module.exports = handler;
