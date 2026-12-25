const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { waitUntil } = require('@vercel/functions');

const { DeckScanner } = require('../src/deck_scanner.js');
const { LogoMatcher } = require('../src/logo_matcher.js');

const SNAPLENS_URL = 'https://floatypotato123.github.io/snaplens/';
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_DISCORD_UPLOAD_BYTES = Math.floor(9.5 * 1024 * 1024);
const EPHEMERAL_FLAG = 64;

let cachedCardsDb = null;
let cachedMatcher = null;

function getCardsDb() {
    if (cachedCardsDb) return cachedCardsDb;
    const rootDir = path.join(__dirname, '..');
    cachedCardsDb = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/cards_database.json'), 'utf8'));
    return cachedCardsDb;
}

function getCachedMatcher() {
    if (cachedMatcher) return cachedMatcher;
    const rootDir = path.join(__dirname, '..');
    const templates = JSON.parse(fs.readFileSync(path.join(rootDir, 'data/cards_templates.json'), 'utf8'));
    const wasmBinary = fs.readFileSync(path.join(rootDir, 'src/wasm/matcher.wasm'));
    cachedMatcher = new LogoMatcher(templates, wasmBinary);
    return cachedMatcher;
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

async function scanImageBuffer(imageBuffer) {
    const { data, info } = await sharp(imageBuffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const scanner = new DeckScanner(getCardsDb(), getCachedMatcher());
    const rgbaSource = {
        data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
        width: info.width,
        height: info.height
    };
    return scanner.scanDeck(rgbaSource);
}

function getDisplayName(user, member) {
    return (member && member.nick) || (user && (user.global_name || user.username)) || null;
}

function buildMessageUrl(interaction, targetId) {
    if (!targetId || !interaction.channel_id) return null;
    const guildPart = interaction.guild_id || '@me';
    return `https://discord.com/channels/${guildPart}/${interaction.channel_id}/${targetId}`;
}

function formatDeckPayload(result, { authorName, messageUrl, imageUrl, isPublic = false, fullImage = false, attachImage = false }) {
    const cards = (result.cards || []).map(s => s.selectedCard).filter(Boolean);
    const sorted = [...cards].sort((a, b) => {
        const ca = a.cost ?? 0;
        const cb = b.cost ?? 0;
        if (ca !== cb) return ca - cb;
        const pa = a.power ?? 0;
        const pb = b.power ?? 0;
        if (pa !== pb) return pa - pb;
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
    if (imageUrl && !attachImage) {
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

async function patchOriginalResponse(applicationId, token, payload, file = null) {
    const url = `https://discord.com/api/v10/webhooks/${applicationId}/${token}/messages/@original`;
    let res;
    if (file) {
        const form = new FormData();
        form.append('payload_json', JSON.stringify(payload));
        form.append('files[0]', new Blob([file.buffer], { type: file.contentType }), file.filename);
        res = await fetch(url, { method: 'PATCH', body: form });
    } else {
        res = await fetch(url, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
    }
    if (!res.ok) {
        const txt = await res.text().catch(() => '');
        console.error(`[Discord] Webhook PATCH failed (${res.status}):`, txt);
        return false;
    }
    return true;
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

async function prepareDiscordAttachment(buf, filename = 'deck.png', contentType = 'image/png') {
    if (buf.byteLength <= MAX_DISCORD_UPLOAD_BYTES) {
        return { buffer: buf, filename, contentType };
    }
    try {
        const compressed = await sharp(buf).jpeg({ quality: 88 }).toBuffer();
        if (compressed.byteLength <= MAX_DISCORD_UPLOAD_BYTES) {
            const base = filename.replace(/\.[^.]+$/, '') || 'deck';
            return { buffer: compressed, filename: `${base}.jpg`, contentType: 'image/jpeg' };
        }
    } catch (err) {
        console.warn('[Discord] Image compression for attachment failed:', err.message);
    }
    return null;
}

async function processScanAndFollowUp(interaction, imageUrl, meta = {}) {
    try {
        const imgRes = await fetch(imageUrl);
        if (!imgRes.ok) throw new Error(`Could not download image (HTTP ${imgRes.status})`);
        const contentLen = Number(imgRes.headers.get('content-length') || 0);
        if (contentLen > MAX_IMAGE_BYTES) throw new Error('Image is too large (max 15 MB).');

        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.byteLength > MAX_IMAGE_BYTES) throw new Error('Image is too large (max 15 MB).');

        const result = await scanImageBuffer(buf);
        if (!result || !result.deckCode) {
            throw new Error('Could not detect a 12-card Marvel Snap deck in this image.');
        }

        let file = null;
        if (meta.attachImage) {
            file = await prepareDiscordAttachment(buf, meta.filename, meta.contentType);
        }

        const payload = formatDeckPayload(result, {
            ...meta,
            imageUrl,
            attachImage: Boolean(file),
            fullImage: meta.fullImage || (meta.attachImage && !file)
        });
        const ok = await patchOriginalResponse(interaction.application_id, interaction.token, payload, file);
        if (!ok && file) {
            // Fall back to embed image if multipart upload is rejected
            const fallbackPayload = formatDeckPayload(result, {
                ...meta,
                imageUrl,
                attachImage: false,
                fullImage: true
            });
            await patchOriginalResponse(interaction.application_id, interaction.token, fallbackPayload);
        }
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
            const authorName = getDisplayName(invoker, interaction.member);
            waitUntil(processScanAndFollowUp(interaction, att.url, {
                authorName,
                isPublic: true,
                attachImage: true,
                filename: att.filename || 'deck.png',
                contentType: att.content_type || 'image/png'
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
        const resolvedMembers = interaction.data && interaction.data.resolved && interaction.data.resolved.members;
        const authorMember = (author && resolvedMembers) ? resolvedMembers[author.id] : null;
        const authorName = getDisplayName(author, authorMember);
        const messageUrl = buildMessageUrl(interaction, targetId);
        waitUntil(processScanAndFollowUp(interaction, imageUrl, { authorName, messageUrl }));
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

        // Attribute the public post to whoever clicked "Post to Channel" via a compact embed footer
        const requester = (interaction.member && interaction.member.user) || interaction.user;
        const requesterName = getDisplayName(requester, interaction.member);
        const requesterAvatar = (requester && requester.id && requester.avatar)
            ? `https://cdn.discordapp.com/avatars/${requester.id}/${requester.avatar}.png?size=64`
            : null;
        const CHANNEL_USAGE_HINT = '-# Right-click/hold a message → Apps → SnapLens → Get Deck Code';
        const publicEmbeds = embeds.map((emb, idx) => (idx === 0 && requesterName)
            ? { ...emb, footer: { text: `Requested by ${requesterName}`, ...(requesterAvatar ? { icon_url: requesterAvatar } : {}) } }
            : emb
        );
        const channelEmbeds = publicEmbeds.map((emb, idx) => {
            if (idx !== 0 || !Array.isArray(emb.fields)) return emb;
            const fields = emb.fields.map(f => (f.name === 'Deck Code' && !String(f.value || '').includes(CHANNEL_USAGE_HINT))
                ? { ...f, value: `${f.value}\n\n${CHANNEL_USAGE_HINT}` }
                : f
            );
            return { ...emb, fields };
        });

        const publicPayload = { embeds: publicEmbeds, components: publicComponents };
        const channelPayload = { embeds: channelEmbeds, components: publicComponents };
        if (content) {
            publicPayload.content = content;
            channelPayload.content = content;
        }

        // ACK silently (type 6), post publicly, then delete the ephemeral preview so only one embed remains.
        // If the bot is installed in the server and has channel access, post directly with the usage hint;
        // otherwise fall back to the interaction webhook without the hint (personal installs / private channels).
        const responseSent = new Promise(resolve => res.once('finish', resolve));
        waitUntil(
            responseSent
                .then(() => new Promise(r => setTimeout(r, 100)))
                .then(async () => {
                    const posted = await postChannelMessage(interaction.channel_id, channelPayload);
                    if (!posted) {
                        await postFollowUp(interaction.application_id, interaction.token, publicPayload);
                    }
                    await deleteOriginalResponse(interaction.application_id, interaction.token);
                })
        );

        return res.status(200).json({ type: 6 });
    }

    return res.status(400).json({ error: 'Unsupported interaction type' });
}

handler.config = { api: { bodyParser: false } };
handler._internal = { verifyDiscordSignature, extractImageUrl, scanImageBuffer, formatDeckPayload };

module.exports = handler;
