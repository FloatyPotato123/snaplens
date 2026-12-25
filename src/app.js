let scanner = null;
let cardsDb = [];
let cardsDbMap = new Map();
let activeDeck = []; // Array of up to 12 slot objects: { selectedCard, matchConfidence, cardCanvas?, thumbnailDataUrl?, candidateMatches? }
let deckUndoStack = []; // Step-by-step history of previous activeDeck snapshots
let activeDeckName = '';
let activeSourceThumb = '';
let activeLayout = 'Custom';
let showScannedArt = false;
let activeSwapSlotIdx = null;
let activeSwapAlts = [];
let inspectedCard = null;
let initPromise = null;
let initError = null;
let activeScanToken = 0;

let catalogQuery = '';
let catalogAst = null;
let catalogHighlights = [];
let catalogSort = 'cost';
let catalogSortAsc = true;
let filterCost = null;     // null | '0'..'5' | '6+'
let filterSeries = '';     // '' | '0'..'5'
let filterAbility = '';    // '' | 'onreveal' | 'ongoing' | 'activate' | 'endofturn' | 'vanilla'
let showUnreleased = false;
let catalogPage = 1;
let showAllCatalog = false;
const catalogTileCache = new Map(); // cardDefId -> reusable catalog tile element
function getCatalogPageSize() {
    return window.innerWidth < 640 ? 32 : 64;
}

const LOCAL_STORAGE_RECENTS_KEY = 'snaplens_recent_scans';
const SERIES_LABELS = { 0: 'Starter', 1: 'Series 1', 2: 'Series 2', 3: 'Series 3', 4: 'Series 4', 5: 'Series 5' };

function cloneTemplate(templateId) {
    return document.getElementById(templateId).content.cloneNode(true);
}

function getCardDisplayName(cardOrDefId) {
    if (!cardOrDefId) return 'Unknown Card';
    if (typeof cardOrDefId === 'object' && cardOrDefId.name) {
        if (cardOrDefId.name.includes(' ') || cardOrDefId.name.includes('(')) return cardOrDefId.name;
    }
    const defId = typeof cardOrDefId === 'object' ? cardOrDefId.cardDefId : cardOrDefId;
    const dbCard = cardsDbMap.get(defId) || cardsDbMap.get((defId || '').toLowerCase());
    if (dbCard && dbCard.name) return dbCard.name;
    if (typeof cardOrDefId === 'object' && cardOrDefId.name) return cardOrDefId.name;
    return defId ? defId.replace(/([A-Z])/g, ' $1').trim() : 'Unknown Card';
}

function getOfficialArtUrl(defId) {
    return `https://snapjson.untapped.gg/art/render/framebreak/common/512/${defId}.webp`;
}

function getFallbackArtUrl(defId) {
    return `https://static.marvelsnap.pro/cards/${defId}.webp`;
}

function attachArtFallback(imgEl, defId) {
    imgEl.onerror = () => {
        if (!imgEl.dataset.fallback) {
            imgEl.dataset.fallback = '1';
            imgEl.src = getFallbackArtUrl(defId);
        }
    };
}

// 1. Initialization
async function init() {
    try {
        const dbRes = await fetch(`./data/cards_database.json?v=${TemplateUtils.ASSET_VERSION}`);
        if (!dbRes.ok) throw new Error(`Failed to fetch cards_database.json (HTTP ${dbRes.status})`);
        cardsDb = await dbRes.json();

        cardsDbMap.clear();
        for (const card of cardsDb) {
            if (card && card.cardDefId) {
                cardsDbMap.set(card.cardDefId, card);
                cardsDbMap.set(card.cardDefId.toLowerCase(), card);
            }
        }

        // Hydrate URL params (?q= and ?deck=) immediately before loading WASM/templates
        loadStateFromUrl();
        renderDeck();
        renderCatalog();
        renderRecentScans();

        // Load scanner engine & templates in the background so the catalog is instant
        const [templatesRes, wasmRes] = await Promise.all([
            fetch(`./data/cards_templates.json?v=${TemplateUtils.ASSET_VERSION}`),
            fetch(`./src/wasm/matcher.wasm?v=${TemplateUtils.ASSET_VERSION}`)
        ]);
        if (!templatesRes.ok) throw new Error(`Failed to fetch cards_templates.json (HTTP ${templatesRes.status})`);

        const templatesBuffer = await templatesRes.arrayBuffer();
        const wasmBinary = wasmRes.ok ? await wasmRes.arrayBuffer() : null;
        const fallbackMatcher = (typeof Worker === 'undefined')
            ? new LogoMatcher(JSON.parse(new TextDecoder().decode(templatesBuffer)), wasmBinary)
            : null;
        scanner = new DeckScanner(cardsDb, fallbackMatcher, templatesBuffer, wasmBinary);
        return scanner;
    } catch (err) {
        console.error('[SnapLens] Initialization failed:', err);
        initError = err;
        showStatusBanner('tpl-init-error', err.message || String(err));
        throw err;
    }
}

// 2. Status Banner Helpers
function showStatusBanner(templateId, message) {
    const banner = document.getElementById('scanStatusBanner');
    const frag = cloneTemplate(templateId);
    const msgEl = frag.querySelector('[data-field="message"]');
    if (msgEl) msgEl.textContent = message;
    banner.replaceChildren(frag);
    banner.classList.remove('hidden');
}

function showScanProgress(statusText, showBar = false) {
    const banner = document.getElementById('scanStatusBanner');
    const frag = cloneTemplate('tpl-scan-progress');
    frag.querySelector('#progressStatus').textContent = statusText;
    if (showBar) frag.querySelector('[data-field="progressWrap"]').classList.remove('hidden');
    banner.replaceChildren(frag);
    banner.classList.remove('hidden');
}

function hideStatusBanner() {
    const banner = document.getElementById('scanStatusBanner');
    banner.classList.add('hidden');
    banner.replaceChildren();
}

// 3. Deck State & Deck Code Helpers
function getActiveDeckSet() {
    const set = new Set();
    for (const slot of activeDeck) {
        if (slot.selectedCard && slot.selectedCard.cardDefId) {
            set.add(slot.selectedCard.cardDefId);
        }
    }
    return set;
}

function sortActiveDeck() {
    activeDeck.sort((a, b) => {
        const ca = a.selectedCard?.cost ?? 0;
        const cb = b.selectedCard?.cost ?? 0;
        if (ca !== cb) return ca - cb;
        return getCardDisplayName(a.selectedCard).localeCompare(getCardDisplayName(b.selectedCard));
    });
}

function getCurrentDeckCode() {
    if (activeDeck.length === 0) return '';
    const ids = activeDeck.map(s => s.selectedCard?.cardDefId).filter(Boolean);
    return DeckEncoder.encodeDeck(ids, 'SnapLens Deck', cardsDb);
}

function pushDeckUndo() {
    deckUndoStack.push(activeDeck.map(s => ({ ...s })));
    if (deckUndoStack.length > 30) deckUndoStack.shift();
}

function undoDeckChange() {
    if (deckUndoStack.length === 0) return;
    hideCardTooltip();
    activeDeck = deckUndoStack.pop();
    renderDeck(true);
    renderCatalog();
}

function toggleCardInDeck(card) {
    if (!card || !card.cardDefId) return;
    hideCardTooltip();
    const idx = activeDeck.findIndex(s => s.selectedCard && s.selectedCard.cardDefId === card.cardDefId);
    if (idx >= 0) {
        pushDeckUndo();
        activeDeck.splice(idx, 1);
    } else {
        if (activeDeck.length >= 12) return;
        pushDeckUndo();
        activeDeck.push({ selectedCard: card, matchConfidence: 1.0, candidateMatches: [] });
        sortActiveDeck();
    }
    activeLayout = 'Custom';
    renderDeck();
    renderCatalog();
}

function removeSlotFromDeck(slotIdx) {
    if (slotIdx < 0 || slotIdx >= activeDeck.length) return;
    hideCardTooltip();
    pushDeckUndo();
    activeDeck.splice(slotIdx, 1);
    renderDeck();
    renderCatalog();
}

function clearDeck() {
    activeScanToken++;
    saveCurrentDeckIfComplete();
    if (activeDeck.length > 0) pushDeckUndo();
    activeDeck = [];
    activeDeckName = '';
    activeSourceThumb = '';
    activeLayout = 'Custom';
    showScannedArt = false;
    document.getElementById('showScannedArtCheckbox').checked = false;
    document.getElementById('deckNameInput').value = '';
    hideStatusBanner();
    document.getElementById('previewContainer').classList.add('hidden');
    renderDeck();
    renderCatalog();
}

/**
 * Extracts a Marvel Snap deck code from either a raw code or a multi-line in-game share block
 * (e.g. "# (1) Quinjet\n...\neyJDYXJkcyI6...").
 */
function extractDeckCodeFromText(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (line.startsWith('#')) continue;
        if (/^[A-Za-z0-9+/=_-]{20,}$/.test(line)) {
            const decoded = DeckEncoder.decode(line, cardsDb);
            if (decoded && decoded.length > 0) return decoded;
        }
    }
    return null;
}

function loadDeckFromIds(cardDefIds, layoutLabel = 'Imported', deckName = '') {
    if (!cardDefIds || cardDefIds.length === 0) return false;
    activeScanToken++;
    saveCurrentDeckIfComplete();
    if (activeDeck.length > 0) pushDeckUndo();
    const seen = new Set();
    activeDeck = [];
    for (const defId of cardDefIds) {
        if (activeDeck.length >= 12) break;
        const dbCard = cardsDbMap.get(defId) || cardsDbMap.get((defId || '').toLowerCase());
        const card = dbCard || { cardDefId: defId, name: defId, cost: 0, power: 0, description: '' };
        if (seen.has(card.cardDefId)) continue;
        seen.add(card.cardDefId);
        activeDeck.push({ selectedCard: card, matchConfidence: 1.0, candidateMatches: [] });
    }
    sortActiveDeck();
    activeLayout = layoutLabel;
    activeSourceThumb = '';
    activeDeckName = deckName || '';
    showScannedArt = false;
    document.getElementById('showScannedArtCheckbox').checked = false;
    document.getElementById('deckNameInput').value = activeDeckName;
    document.getElementById('previewContainer').classList.add('hidden');
    hideStatusBanner();
    renderDeck(true);
    renderCatalog();
    if (activeDeck.length === 12) {
        saveRecentScan({ deckCode: getCurrentDeckCode(), layout: activeLayout, cards: activeDeck });
    }
    return true;
}

// 4. Render Active 12-Card Deck
function renderDeck(forceSyncCode = false) {
    const grid = document.getElementById('cardsGrid');
    const countEl = document.getElementById('deckCount');
    const codeInput = document.getElementById('deckCodeInput');
    const emptyPrompt = document.getElementById('emptyScanPrompt');

    countEl.textContent = `${activeDeck.length} / 12 cards`;
    if (forceSyncCode || document.activeElement !== codeInput) {
        codeInput.value = getCurrentDeckCode();
    }
    emptyPrompt.classList.toggle('hidden', activeDeck.length > 0);
    const undoBtn = document.getElementById('undoDeckBtn');
    const canUndo = deckUndoStack.length > 0;
    undoBtn.classList.toggle('hidden', !canUndo);
    undoBtn.classList.toggle('inline-flex', canUndo);

    const hasScannedArt = activeDeck.some(s => s && (s.cardCanvas || s.thumbnailDataUrl));
    const scannedToggleWrap = document.getElementById('showScannedArtWrap');
    scannedToggleWrap.classList.toggle('hidden', !hasScannedArt);
    scannedToggleWrap.classList.toggle('inline-flex', hasScannedArt);
    if (!hasScannedArt && showScannedArt) {
        showScannedArt = false;
        document.getElementById('showScannedArtCheckbox').checked = false;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < 12; i++) {
        const slot = activeDeck[i];
        if (!slot) {
            const emptyFrag = cloneTemplate('tpl-deck-empty-slot');
            emptyFrag.querySelector('[data-field="num"]').textContent = String(i + 1);
            frag.appendChild(emptyFrag);
            continue;
        }

        const card = slot.selectedCard;
        const displayName = getCardDisplayName(card);
        const slotFrag = cloneTemplate('tpl-deck-card');
        const cardBox = slotFrag.querySelector('[data-field="cardBox"]');
        const artHost = slotFrag.querySelector('[data-field="artHost"]');
        const costWrap = slotFrag.querySelector('[data-field="costWrap"]');
        const powerWrap = slotFrag.querySelector('[data-field="powerWrap"]');

        // Render scanned screenshot crop when toggled on; otherwise uniform base card art + authentic badges
        if (showScannedArt && slot.cardCanvas) {
            const c = document.createElement('canvas');
            c.width = 240;
            c.height = 336;
            c.className = 'w-full h-full object-contain';
            c.getContext('2d').drawImage(slot.cardCanvas, 0, 0, 240, 336);
            artHost.appendChild(c);
            costWrap.classList.add('hidden');
            powerWrap.classList.add('hidden');
        } else if (showScannedArt && slot.thumbnailDataUrl) {
            const img = document.createElement('img');
            img.src = slot.thumbnailDataUrl;
            img.alt = displayName;
            img.className = 'w-full h-full object-contain';
            artHost.appendChild(img);
            costWrap.classList.add('hidden');
            powerWrap.classList.add('hidden');
        } else if (card && card.cardDefId) {
            const img = document.createElement('img');
            img.src = getOfficialArtUrl(card.cardDefId);
            img.alt = displayName;
            img.className = 'w-full h-full object-contain scale-[1.32] text-transparent';
            attachArtFallback(img, card.cardDefId);
            if (!img.complete) {
                img.classList.add('opacity-0', 'transition-opacity', 'duration-150');
                img.addEventListener('load', () => img.classList.remove('opacity-0'));
                img.addEventListener('error', () => {
                    if (img.dataset.fallback === '1') img.classList.remove('opacity-0');
                });
            }
            artHost.appendChild(img);
            slotFrag.querySelector('[data-field="costBadge"]').textContent = String(card.cost ?? '?');
            slotFrag.querySelector('[data-field="powerBadge"]').textContent = String(card.power ?? '?');
        }

        const nameLabel = slotFrag.querySelector('[data-field="nameLabel"]');
        nameLabel.textContent = displayName;
        const swapBtn = slotFrag.querySelector('[data-action="swap"]');
        const alts = Array.isArray(slot.candidateMatches)
            ? slot.candidateMatches.filter(c => c.card && c.card.cardDefId !== card?.cardDefId).slice(0, 5)
            : [];
        const isScannedSlot = slot.matchConfidence !== null && slot.matchConfidence !== undefined &&
            (alts.length > 0 || Boolean(slot.cardCanvas) || slot.matchConfidence < 0.999);
        if (isScannedSlot) {
            const pct = Math.round(slot.matchConfidence * 100);
            const confEl = slotFrag.querySelector('[data-field="confBadge"]');
            confEl.textContent = `${pct}%`;
            confEl.title = `${pct}% logo match confidence — click to swap`;
            confEl.classList.remove('hidden');
            confEl.classList.add(pct >= 70 ? 'text-emerald-400' : 'text-amber-400');
        }
        swapBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openSwapModal(i, alts);
        });

        slotFrag.querySelector('[data-action="inspect"]').addEventListener('click', (e) => {
            e.stopPropagation();
            openInspectModal(card);
        });
        slotFrag.querySelector('[data-field="searchLabel"]').textContent = displayName;

        cardBox.addEventListener('click', () => removeSlotFromDeck(i));
        cardBox.addEventListener('mouseenter', (e) => showCardTooltip(card, e));
        cardBox.addEventListener('mousemove', moveCardTooltip);
        cardBox.addEventListener('mouseleave', hideCardTooltip);
        cardBox.addEventListener('dragover', (e) => {
            if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('application/x-snaplens-card')) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            cardBox.classList.add('ring-2', 'ring-nexus-gold', 'border-nexus-gold');
        });
        cardBox.addEventListener('dragleave', () => {
            cardBox.classList.remove('ring-2', 'ring-nexus-gold', 'border-nexus-gold');
        });
        cardBox.addEventListener('drop', (e) => {
            if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('application/x-snaplens-card')) return;
            e.preventDefault();
            e.stopPropagation();
            cardBox.classList.remove('ring-2', 'ring-nexus-gold', 'border-nexus-gold');
            document.getElementById('cardsGrid').classList.remove('ring-2', 'ring-nexus-gold/70', 'rounded-lg');
            const defId = e.dataTransfer.getData('application/x-snaplens-card');
            const newCard = cardsDbMap.get(defId);
            if (!newCard || getActiveDeckSet().has(newCard.cardDefId)) return;
            pushDeckUndo();
            activeDeck[i] = { selectedCard: newCard, matchConfidence: 1.0, candidateMatches: [] };
            sortActiveDeck();
            activeLayout = 'Custom';
            renderDeck(true);
            renderCatalog();
        });
        frag.appendChild(slotFrag);
    }

    grid.replaceChildren(frag);
}

function matchesVisualFilters(card) {
    const queryAsksUnreleased = /\bis:unreleased\b/i.test(catalogQuery);
    if (!showUnreleased && !queryAsksUnreleased && QueryParser.isUnreleasedCard(card)) {
        return false;
    }
    if (filterCost !== null) {
        const c = card.cost ?? 0;
        if (filterCost === '6+') { if (c < 6) return false; }
        else if (c !== Number(filterCost)) return false;
    }
    if (filterSeries !== '') {
        if (card.series !== Number(filterSeries)) return false;
    }
    if (filterAbility !== '') {
        const desc = (card.description || '').toLowerCase();
        if (filterAbility === 'vanilla') { if (!QueryParser.isVanillaCard(card)) return false; }
        else if (filterAbility === 'onreveal') { if (!desc.includes('on reveal:')) return false; }
        else if (filterAbility === 'ongoing') { if (!desc.includes('ongoing:')) return false; }
        else if (filterAbility === 'activate') { if (!desc.includes('activate:')) return false; }
        else if (filterAbility === 'endofturn') { if (!desc.includes('end of turn:')) return false; }
    }
    return true;
}

function getOrCreateCatalogTile(card) {
    const cached = catalogTileCache.get(card.cardDefId);
    if (cached) return cached;

    const tileFrag = cloneTemplate('tpl-catalog-card');
    const rootEl = tileFrag.firstElementChild;
    const img = tileFrag.querySelector('[data-field="art"]');

    img.src = getOfficialArtUrl(card.cardDefId);
    img.alt = card.name;
    img.draggable = false;
    attachArtFallback(img, card.cardDefId);
    if (!img.complete) {
        img.classList.add('opacity-0', 'transition-opacity', 'duration-150');
        img.addEventListener('load', () => img.classList.remove('opacity-0'));
        img.addEventListener('error', () => {
            if (img.dataset.fallback === '1') img.classList.remove('opacity-0');
        });
    }

    tileFrag.querySelector('[data-field="costBadge"]').textContent = String(card.cost ?? '?');
    tileFrag.querySelector('[data-field="powerBadge"]').textContent = String(card.power ?? '?');
    tileFrag.querySelector('[data-field="searchLabel"]').textContent = card.name;
    tileFrag.querySelector('[data-action="inspect"]').addEventListener('click', (e) => {
        e.stopPropagation();
        openInspectModal(card);
    });

    rootEl.addEventListener('dragstart', (e) => {
        if (getActiveDeckSet().has(card.cardDefId)) { e.preventDefault(); return; }
        hideCardTooltip();
        e.dataTransfer.setData('application/x-snaplens-card', card.cardDefId);
        e.dataTransfer.effectAllowed = 'copyMove';
    });
    rootEl.addEventListener('click', () => toggleCardInDeck(card));
    rootEl.addEventListener('mouseenter', (e) => showCardTooltip(card, e));
    rootEl.addEventListener('mousemove', moveCardTooltip);
    rootEl.addEventListener('mouseleave', hideCardTooltip);

    catalogTileCache.set(card.cardDefId, rootEl);
    return rootEl;
}

// 5. Render Scryfall-Style Card Catalog (with responsive pagination + Show All option)
function renderCatalog() {
    const grid = document.getElementById('catalogGrid');
    const countEl = document.getElementById('catalogCount');
    const deckSet = getActiveDeckSet();
    const ctx = { deckSet };

    const filtered = cardsDb.filter(c => c && matchesVisualFilters(c) && QueryParser.evaluateAST(catalogAst, c, ctx));
    const dir = catalogSortAsc ? 1 : -1;

    filtered.sort((a, b) => {
        let cmp = 0;
        if (catalogSort === 'cost') {
            cmp = (a.cost - b.cost) || (a.power - b.power) || a.name.localeCompare(b.name);
        } else if (catalogSort === 'power') {
            cmp = (a.power - b.power) || (a.cost - b.cost) || a.name.localeCompare(b.name);
        } else if (catalogSort === 'name') {
            cmp = a.name.localeCompare(b.name);
        } else if (catalogSort === 'release') {
            cmp = (a.releaseDate || '').localeCompare(b.releaseDate || '') || a.name.localeCompare(b.name);
        }
        return cmp * dir;
    });

    countEl.textContent = filtered.length === 1 ? '1 card' : `${filtered.length} cards`;

    const pageSize = getCatalogPageSize();
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    if (catalogPage > totalPages) catalogPage = totalPages;
    const pageCards = showAllCatalog
        ? filtered
        : filtered.slice((catalogPage - 1) * pageSize, catalogPage * pageSize);

    const pagBar = document.getElementById('paginationBar');
    if (filtered.length > pageSize) {
        pagBar.classList.remove('hidden');
        document.getElementById('pageIndicator').textContent = showAllCatalog
            ? `Showing all ${filtered.length}`
            : `Page ${catalogPage} of ${totalPages}`;
        document.getElementById('prevPageBtn').disabled = showAllCatalog || catalogPage <= 1;
        document.getElementById('nextPageBtn').disabled = showAllCatalog || catalogPage >= totalPages;
        document.getElementById('toggleShowAllBtn').textContent = showAllCatalog ? `Paginate (${pageSize})` : `Show all (${filtered.length})`;
    } else {
        pagBar.classList.add('hidden');
    }

    const frag = document.createDocumentFragment();
    for (const card of pageCards) {
        const inDeck = deckSet.has(card.cardDefId);
        const rootEl = getOrCreateCatalogTile(card);
        rootEl.classList.toggle('border-nexus-gold', inDeck);
        rootEl.classList.toggle('ring-1', inDeck);
        rootEl.classList.toggle('ring-nexus-gold', inDeck);
        rootEl.classList.toggle('opacity-70', inDeck);
        rootEl.classList.toggle('border-nexus-border', !inDeck);
        rootEl.classList.toggle('hover:border-slate-500', !inDeck);
        rootEl.draggable = !inDeck;
        frag.appendChild(rootEl);
    }

    grid.replaceChildren(frag);
}

// 6. Artifact-Style Hover Tooltip & Search-Term Highlighting
function renderHighlightedDescription(container, text, highlightTerms) {
    container.replaceChildren();
    const raw = text || 'No ability text.';
    const escapedTerms = (highlightTerms || [])
        .filter(t => t && t.length >= 2)
        .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

    const keywordPattern = '(On Reveal:|Ongoing:|Activate:|End of Turn:|Game Start:)';
    const combined = escapedTerms.length > 0
        ? new RegExp(`(${escapedTerms.join('|')})|${keywordPattern}`, 'gi')
        : new RegExp(keywordPattern, 'gi');

    let lastIdx = 0;
    let match;
    while ((match = combined.exec(raw)) !== null) {
        if (match.index > lastIdx) {
            container.appendChild(document.createTextNode(raw.slice(lastIdx, match.index)));
        }
        const matchedText = match[0];
        if (match[1]) {
            const mark = document.createElement('mark');
            mark.className = 'bg-nexus-gold/25 text-nexus-gold rounded px-0.5 font-semibold';
            mark.textContent = matchedText;
            container.appendChild(mark);
        } else {
            const strong = document.createElement('strong');
            strong.className = 'text-white font-semibold';
            strong.textContent = matchedText;
            container.appendChild(strong);
        }
        lastIdx = match.index + matchedText.length;
    }
    if (lastIdx < raw.length) {
        container.appendChild(document.createTextNode(raw.slice(lastIdx)));
    }
}

function showCardTooltip(card, e) {
    if (!card || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    const tip = document.getElementById('cardTooltip');
    document.getElementById('ttName').textContent = getCardDisplayName(card);
    document.getElementById('ttStats').textContent = `${card.cost ?? '?'} Cost · ${card.power ?? '?'} Power`;
    renderHighlightedDescription(document.getElementById('ttDesc'), card.description, catalogHighlights);

    const metaParts = [];
    if (card.series !== undefined && SERIES_LABELS[card.series]) metaParts.push(SERIES_LABELS[card.series]);
    if (QueryParser.isUnreleasedCard(card)) metaParts.push(`Unreleased (${card.releaseDate.slice(0, 10)})`);
    document.getElementById('ttMeta').textContent = metaParts.join(' · ');
    tip.classList.remove('hidden');
    moveCardTooltip(e);
}

function moveCardTooltip(e) {
    const tip = document.getElementById('cardTooltip');
    const pad = 14;
    const x = Math.min(window.innerWidth - tip.offsetWidth - 12, e.clientX + pad);
    const y = Math.min(window.innerHeight - tip.offsetHeight - 12, e.clientY + pad);
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
}

function hideCardTooltip() {
    document.getElementById('cardTooltip').classList.add('hidden');
}

// 7. Quick-Swap Modal (for scanned slots) & Mobile Inspect Sheet
function renderSwapModalList(searchTerm = '') {
    const listEl = document.getElementById('swapAlternativesList');
    const q = searchTerm.trim().toLowerCase();
    const frag = document.createDocumentFragment();

    const replaceSlotWith = (newCard) => {
        if (activeSwapSlotIdx === null || !activeDeck[activeSwapSlotIdx]) return;
        pushDeckUndo();
        const dbCard = cardsDbMap.get(newCard.cardDefId) || newCard;
        activeDeck[activeSwapSlotIdx].selectedCard = dbCard;
        activeDeck[activeSwapSlotIdx].matchConfidence = null;
        activeDeck[activeSwapSlotIdx].cardCanvas = null;
        activeDeck[activeSwapSlotIdx].thumbnailDataUrl = null;
        renderDeck(true);
        renderCatalog();
        closeSwapModal();
    };

    if (!q && activeSwapAlts.length > 0) {
        activeSwapAlts.forEach(alt => {
            const btnFrag = cloneTemplate('tpl-swap-alt');
            btnFrag.querySelector('[data-field="name"]').textContent = getCardDisplayName(alt.card);
            btnFrag.querySelector('[data-field="score"]').textContent = `${Math.round((alt.score || 0) * 100)}%`;
            btnFrag.querySelector('button').addEventListener('click', () => replaceSlotWith(alt.card));
            frag.appendChild(btnFrag);
        });
    } else {
        const matches = cardsDb
            .filter(c => c && (!q || c.name.toLowerCase().includes(q) || c.cardDefId.toLowerCase().includes(q)))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 30);
        matches.forEach(c => {
            const btnFrag = cloneTemplate('tpl-swap-alt');
            btnFrag.querySelector('[data-field="name"]').textContent = c.name;
            btnFrag.querySelector('[data-field="score"]').textContent = `${c.cost} / ${c.power}`;
            btnFrag.querySelector('button').addEventListener('click', () => replaceSlotWith(c));
            frag.appendChild(btnFrag);
        });
    }

    listEl.replaceChildren(frag);
}

function openSwapModal(slotIdx, alternatives) {
    activeSwapSlotIdx = slotIdx;
    activeSwapAlts = alternatives || [];
    const slot = activeDeck[slotIdx];
    document.getElementById('swapModalTitle').textContent = `Swap #${slotIdx + 1} — ${getCardDisplayName(slot?.selectedCard)}`;

    // Show cropped screenshot slice inside swap modal so user can verify what was scanned
    const cropWrap = document.getElementById('swapCropPreviewWrap');
    const cropHost = document.getElementById('swapCropHost');
    cropHost.replaceChildren();
    if (slot?.cardCanvas) {
        const c = document.createElement('canvas');
        c.width = 240;
        c.height = 336;
        c.className = 'w-full h-full object-contain';
        c.getContext('2d').drawImage(slot.cardCanvas, 0, 0, 240, 336);
        cropHost.appendChild(c);
        document.getElementById('swapConfidenceNote').textContent = `Matched at ${Math.round((slot.matchConfidence || 0) * 100)}% confidence. Pick an alternative or search any card below.`;
        cropWrap.classList.remove('hidden');
    } else if (slot?.thumbnailDataUrl) {
        const img = document.createElement('img');
        img.src = slot.thumbnailDataUrl;
        img.className = 'w-full h-full object-contain';
        cropHost.appendChild(img);
        document.getElementById('swapConfidenceNote').textContent = `Matched at ${Math.round((slot.matchConfidence || 0) * 100)}% confidence.`;
        cropWrap.classList.remove('hidden');
    } else {
        cropWrap.classList.add('hidden');
    }

    const searchInput = document.getElementById('swapSearchInput');
    searchInput.value = '';
    renderSwapModalList('');
    document.getElementById('swapModal').classList.remove('hidden');
    setTimeout(() => searchInput.focus(), 30);
}

function closeSwapModal() {
    document.getElementById('swapModal').classList.add('hidden');
    activeSwapSlotIdx = null;
    activeSwapAlts = [];
}

function openInspectModal(card) {
    if (!card) return;
    inspectedCard = card;
    document.getElementById('inspectName').textContent = getCardDisplayName(card);
    const seriesLabel = (card.series !== undefined && SERIES_LABELS[card.series]) ? ` · ${SERIES_LABELS[card.series]}` : '';
    document.getElementById('inspectStats').textContent = `${card.cost ?? '?'} Cost · ${card.power ?? '?'} Power${seriesLabel}`;
    renderHighlightedDescription(document.getElementById('inspectDesc'), card.description, catalogHighlights);

    const inDeck = getActiveDeckSet().has(card.cardDefId);
    const btn = document.getElementById('inspectToggleDeckBtn');
    btn.textContent = inDeck ? 'Remove from Deck' : (activeDeck.length >= 12 ? 'Deck Full (12/12)' : 'Add to Deck');
    btn.disabled = !inDeck && activeDeck.length >= 12;
    document.getElementById('inspectModal').classList.remove('hidden');
}

function closeInspectModal() {
    document.getElementById('inspectModal').classList.add('hidden');
    inspectedCard = null;
}

// 8. Screenshot Scanning Pipeline
function processImageFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
        const img = new Image();
        img.onload = () => runScan(img);
        img.src = event.target.result;
    };
    reader.readAsDataURL(file);
}

async function runScan(img) {
    document.getElementById('previewContainer').classList.remove('hidden');
    document.getElementById('sourcePreview').src = img.src;
    document.getElementById('emptyScanPrompt').classList.add('hidden');

    if (!scanner) {
        if (initError) {
            showStatusBanner('tpl-init-error', initError.message || String(initError));
            return;
        }
        showScanProgress('Loading scanner engine...', false);
        try {
            await initPromise;
        } catch (err) {
            showStatusBanner('tpl-init-error', err.message || String(err));
            return;
        }
    }
    if (!scanner) return;

    const scanToken = ++activeScanToken;
    showScanProgress('Scanning 12 cards...', true);

    const t0 = performance.now();
    try {
        const result = await scanner.scanDeck(img, (current, total) => {
            if (scanToken !== activeScanToken) return;
            const statusEl = document.getElementById('progressStatus');
            const barEl = document.getElementById('progressBar');
            const pct = Math.round((current / total) * 100);
            if (statusEl) statusEl.textContent = `Scanning card ${current} of ${total} (${pct}%)...`;
            if (barEl) barEl.style.width = `${pct}%`;
        });
        if (scanToken !== activeScanToken) return;

        const elapsed = Math.round(performance.now() - t0);
        hideStatusBanner();
        saveCurrentDeckIfComplete();
        if (activeDeck.length > 0) pushDeckUndo();
        activeDeck = result.cards || [];
        activeDeckName = '';
        document.getElementById('deckNameInput').value = '';
        activeLayout = result.layout || '6x2';

        document.getElementById('layoutBadge').textContent = activeLayout;
        document.getElementById('scanTime').textContent = `${elapsed}ms`;

        renderDeck();
        renderCatalog();
        saveRecentScan(result, img);
    } catch (err) {
        if (scanToken !== activeScanToken) return;
        console.error('[SnapLens] Scan failed:', err);
        showStatusBanner('tpl-scan-error', err.message || String(err));
    }
}

// 9. Recent Decks / Scans (localStorage)
function getRecentScans() {
    try {
        const raw = localStorage.getItem(LOCAL_STORAGE_RECENTS_KEY) || localStorage.getItem('snap_nexus_recent_scans');
        return raw ? JSON.parse(raw) : [];
    } catch (_) {
        return [];
    }
}

function createMiniThumbnail(img, maxW = 480, maxH = 360) {
    try {
        const srcW = img.naturalWidth || img.width || maxW;
        const srcH = img.naturalHeight || img.height || maxH;
        const scale = Math.min(1, maxW / srcW, maxH / srcH);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(srcW * scale));
        canvas.height = Math.max(1, Math.round(srcH * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', 0.72);
    } catch (_) {
        return '';
    }
}

const MAX_RECENT_DECKS = 50;

function saveCurrentDeckIfComplete() {
    if (activeDeck.length !== 12) return;
    const code = getCurrentDeckCode();
    if (code) saveRecentScan({ deckCode: code, layout: activeLayout, cards: activeDeck });
}

function saveRecentScan(result, sourceImg = null) {
    if (!result || !result.cards || result.cards.length !== 12) return;
    try {
        let recents = getRecentScans();
        const existing = recents.find(r => r.deckCode === result.deckCode);
        const cardSummary = result.cards.map(s => ({
            cardDefId: s.selectedCard ? s.selectedCard.cardDefId : 'Unknown',
            name: getCardDisplayName(s.selectedCard),
            confidence: s.matchConfidence ?? 1.0
        }));

        const deckThumb = sourceImg ? createMiniThumbnail(sourceImg) : (activeSourceThumb || existing?.deckThumb || '');
        if (sourceImg && deckThumb) activeSourceThumb = deckThumb;
        const entry = {
            id: existing?.id || ('scan_' + Date.now()),
            timestamp: Date.now(),
            name: activeDeckName.trim() || existing?.name || '',
            deckCode: result.deckCode,
            layout: result.layout || existing?.layout || 'Custom',
            cardNames: cardSummary.map(c => c.name),
            cards: cardSummary,
            deckThumb
        };

        recents = recents.filter(r => r.deckCode !== result.deckCode);
        recents.unshift(entry);
        if (recents.length > MAX_RECENT_DECKS) recents = recents.slice(0, MAX_RECENT_DECKS);
        localStorage.setItem(LOCAL_STORAGE_RECENTS_KEY, JSON.stringify(recents));
        renderRecentScans();
    } catch (err) {
        console.warn('[SnapLens] Could not save recent deck:', err);
    }
}

function renderRecentScans() {
    const listEl = document.getElementById('recentScansList');
    const clearBtn = document.getElementById('clearHistoryBtn');
    const badge = document.getElementById('recentCountBadge');
    const recents = getRecentScans();

    badge.textContent = `(${recents.length})`;
    if (recents.length === 0) {
        clearBtn.classList.add('hidden');
        listEl.replaceChildren(cloneTemplate('tpl-recent-empty'));
        return;
    }

    clearBtn.classList.remove('hidden');
    const frag = document.createDocumentFragment();
    recents.forEach(entry => {
        const itemFrag = cloneTemplate('tpl-recent-item');
        const rootEl = itemFrag.firstElementChild;
        rootEl.addEventListener('click', () => {
            loadRecentScan(entry.id);
            document.getElementById('recentPopover').classList.add('hidden');
        });

        if (entry.deckThumb) {
            const img = itemFrag.querySelector('[data-field="thumbImg"]');
            img.src = entry.deckThumb;
            img.classList.remove('hidden');
        }

        itemFrag.querySelector('[data-field="title"]').textContent = entry.name || (entry.cardNames ? entry.cardNames.slice(0, 3).join(', ') + '...' : 'Marvel Snap Deck');
        itemFrag.querySelector('[data-field="timeAgo"]').textContent = `${formatTimeAgo(entry.timestamp)} · ${entry.layout || 'Deck'}`;

        itemFrag.querySelector('[data-field="actions"]').addEventListener('click', (e) => e.stopPropagation());
        itemFrag.querySelector('[data-action="copy"]').addEventListener('click', (e) => {
            const btn = e.currentTarget;
            navigator.clipboard.writeText(entry.deckCode || '').then(() => {
                btn.textContent = 'Copied';
                setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
            });
        });
        itemFrag.querySelector('[data-action="delete"]').addEventListener('click', () => {
            const next = getRecentScans().filter(r => r.id !== entry.id);
            localStorage.setItem(LOCAL_STORAGE_RECENTS_KEY, JSON.stringify(next));
            renderRecentScans();
        });
        frag.appendChild(itemFrag);
    });
    listEl.replaceChildren(frag);
}

function loadRecentScan(id) {
    const entry = getRecentScans().find(r => r.id === id);
    if (!entry) return;
    activeScanToken++;
    activeDeck = (entry.cards || []).map(c => {
        const dbCard = cardsDbMap.get(c.cardDefId) || cardsDbMap.get((c.cardDefId || '').toLowerCase());
        return {
            selectedCard: dbCard || { cardDefId: c.cardDefId, name: c.name },
            matchConfidence: c.confidence || 1.0,
            thumbnailDataUrl: c.thumb || null,
            candidateMatches: []
        };
    });
    activeLayout = entry.layout || 'Loaded';
    activeDeckName = entry.name || '';
    activeSourceThumb = entry.deckThumb || '';
    document.getElementById('deckNameInput').value = activeDeckName;
    const previewContainer = document.getElementById('previewContainer');
    if (entry.deckThumb) {
        previewContainer.classList.remove('hidden');
        document.getElementById('sourcePreview').src = entry.deckThumb;
        document.getElementById('layoutBadge').textContent = activeLayout;
        document.getElementById('scanTime').textContent = 'Loaded from history';
    } else {
        previewContainer.classList.add('hidden');
    }
    hideStatusBanner();
    renderDeck();
    renderCatalog();
}

function formatTimeAgo(ts) {
    if (!ts) return 'Earlier';
    const sec = Math.floor((Date.now() - ts) / 1000);
    if (sec < 60) return 'Just now';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
}

// 10. Clipboard, Share, URL State & Global Event Wiring
async function pasteFromClipboard() {
    if (!navigator.clipboard) {
        alert('Press Cmd+V or Ctrl+V anywhere on the page to paste an image or deck code.');
        return;
    }
    try {
        if (navigator.clipboard.read) {
            const items = await navigator.clipboard.read();
            for (const item of items) {
                const imgType = item.types.find(t => t.startsWith('image/'));
                if (imgType) {
                    processImageFile(await item.getType(imgType));
                    return;
                }
            }
        }
        if (navigator.clipboard.readText) {
            const text = await navigator.clipboard.readText();
            const ids = extractDeckCodeFromText(text);
            if (ids) {
                loadDeckFromIds(ids, 'Pasted');
                return;
            }
        }
        alert('No screenshot or Marvel Snap deck code found in your clipboard.');
    } catch (_) {
        alert('Press Cmd+V or Ctrl+V directly on the page to paste a screenshot or deck code.');
    }
}

function flashButtonLabel(btn, tempText, origText, ms = 1400) {
    btn.textContent = tempText;
    clearTimeout(btn._resetTimer);
    btn._resetTimer = setTimeout(() => { btn.textContent = origText; }, ms);
}

function loadStateFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const q = params.get('q');
    if (q) {
        catalogQuery = q;
        catalogAst = QueryParser.parseQuery(q);
        catalogHighlights = QueryParser.extractHighlightTerms(catalogAst);
        const searchEl = document.getElementById('catalogSearch');
        searchEl.value = q;
        document.getElementById('clearSearchBtn').classList.remove('hidden');
    }
    const rawCode = params.get('deck');
    const deckName = params.get('name') || '';
    if (rawCode) {
        const ids = DeckEncoder.decode(rawCode, cardsDb);
        if (ids && ids.length > 0) {
            loadDeckFromIds(ids, 'Shared', deckName);
        }
    }
}

function updateVisualFilterUI() {
    document.querySelectorAll('.cost-pill').forEach(btn => {
        const active = btn.dataset.cost === filterCost;
        btn.classList.toggle('border-nexus-gold', active);
        btn.classList.toggle('text-nexus-gold', active);
        btn.classList.toggle('bg-nexus-gold/10', active);
        btn.classList.toggle('border-nexus-border', !active);
        btn.classList.toggle('text-nexus-muted', !active);
    });
    const hasVisual = filterCost !== null || filterSeries !== '' || filterAbility !== '' || showUnreleased;
    document.getElementById('resetFiltersBtn').classList.toggle('hidden', !hasVisual);
}

function openImportCodeModal() {
    const modal = document.getElementById('importCodeModal');
    const ta = document.getElementById('importCodeTextarea');
    const err = document.getElementById('importCodeError');
    ta.value = '';
    err.classList.add('hidden');
    modal.classList.remove('hidden');
    setTimeout(() => ta.focus(), 30);
}

function closeImportCodeModal() {
    document.getElementById('importCodeModal').classList.add('hidden');
}

function wireEvents() {
    const fileInput = document.getElementById('fileInput');
    const openPicker = () => fileInput.click();
    document.getElementById('headerUploadBtn').addEventListener('click', openPicker);
    document.getElementById('promptUploadBtn').addEventListener('click', openPicker);
    document.getElementById('headerImportCodeBtn').addEventListener('click', openImportCodeModal);
    document.getElementById('promptPasteBtn').addEventListener('click', pasteFromClipboard);

    // Import Code Modal
    document.getElementById('closeImportCodeBtn').addEventListener('click', closeImportCodeModal);
    document.getElementById('cancelImportCodeBtn').addEventListener('click', closeImportCodeModal);
    document.getElementById('importCodeModal').addEventListener('click', (e) => {
        if (e.target.id === 'importCodeModal') closeImportCodeModal();
    });
    document.getElementById('confirmImportCodeBtn').addEventListener('click', () => {
        const raw = document.getElementById('importCodeTextarea').value;
        const ids = extractDeckCodeFromText(raw);
        if (ids) {
            loadDeckFromIds(ids, 'Imported');
            closeImportCodeModal();
        } else {
            const err = document.getElementById('importCodeError');
            err.textContent = 'Could not find a valid Marvel Snap deck code in that text.';
            err.classList.remove('hidden');
        }
    });

    // Deck Name Input
    const nameInput = document.getElementById('deckNameInput');
    nameInput.addEventListener('input', (e) => {
        activeDeckName = e.target.value;
    });
    nameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            nameInput.blur();
        }
    });
    nameInput.addEventListener('change', () => {
        if (activeDeck.length === 12) {
            saveRecentScan({ deckCode: getCurrentDeckCode(), layout: activeLayout, cards: activeDeck });
        }
    });

    // Expandable Scanned Screenshot Lightbox
    document.getElementById('sourcePreview').addEventListener('click', (e) => {
        if (!e.currentTarget.src) return;
        document.getElementById('lightboxImg').src = e.currentTarget.src;
        document.getElementById('screenshotLightbox').classList.remove('hidden');
    });
    document.getElementById('screenshotLightbox').addEventListener('click', () => {
        document.getElementById('screenshotLightbox').classList.add('hidden');
    });

    fileInput.addEventListener('change', (e) => {
        if (e.target.files?.[0]) {
            processImageFile(e.target.files[0]);
            fileInput.value = '';
        }
    });

    // Drag-and-drop catalog cards into the active 12-card deck grid (or onto a filled slot to replace)
    const cardsGridEl = document.getElementById('cardsGrid');
    let cardDragDepth = 0;
    const isCardDrag = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes('application/x-snaplens-card');
    cardsGridEl.addEventListener('dragenter', (e) => {
        if (!isCardDrag(e) || activeDeck.length >= 12) return;
        e.preventDefault();
        cardDragDepth++;
        cardsGridEl.classList.add('ring-2', 'ring-nexus-gold/70', 'rounded-lg');
    });
    cardsGridEl.addEventListener('dragover', (e) => {
        if (!isCardDrag(e) || activeDeck.length >= 12) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
    });
    cardsGridEl.addEventListener('dragleave', (e) => {
        if (!isCardDrag(e)) return;
        cardDragDepth = Math.max(0, cardDragDepth - 1);
        if (cardDragDepth === 0) cardsGridEl.classList.remove('ring-2', 'ring-nexus-gold/70', 'rounded-lg');
    });
    cardsGridEl.addEventListener('drop', (e) => {
        if (!isCardDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        cardDragDepth = 0;
        cardsGridEl.classList.remove('ring-2', 'ring-nexus-gold/70', 'rounded-lg');
        if (activeDeck.length >= 12) return;
        const defId = e.dataTransfer.getData('application/x-snaplens-card');
        const card = cardsDbMap.get(defId);
        if (card && !getActiveDeckSet().has(card.cardDefId)) {
            toggleCardInDeck(card);
        }
    });

    window.addEventListener('dragend', () => {
        cardDragDepth = 0;
        cardsGridEl.classList.remove('ring-2', 'ring-nexus-gold/70', 'rounded-lg');
    });

    // Full-page drag-and-drop
    let dragDepth = 0;
    const dropOverlay = document.getElementById('dropOverlay');
    window.addEventListener('dragenter', (e) => {
        if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
            dragDepth++;
            dropOverlay.classList.remove('hidden');
        }
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) dropOverlay.classList.add('hidden');
    });
    window.addEventListener('drop', (e) => {
        e.preventDefault();
        dragDepth = 0;
        dropOverlay.classList.add('hidden');
        const file = e.dataTransfer?.files?.[0];
        if (file && file.type.startsWith('image/')) processImageFile(file);
    });

    // Global paste: handles both screenshots and Marvel Snap deck codes
    window.addEventListener('paste', (e) => {
        const cd = e.clipboardData || window.clipboardData;
        if (!cd) return;

        // 1. Image paste always wins
        if (cd.files && cd.files.length > 0) {
            for (const f of cd.files) {
                if (f.type && f.type.startsWith('image/')) {
                    e.preventDefault();
                    processImageFile(f);
                    return;
                }
            }
        }
        if (cd.items) {
            for (const item of cd.items) {
                if (item.type && item.type.startsWith('image/')) {
                    const blob = item.getAsFile();
                    if (blob) {
                        e.preventDefault();
                        processImageFile(blob);
                        return;
                    }
                }
            }
        }

        // 2. Text deck-code paste (unless user is typing inside catalog search, deck name, or import modal)
        const activeId = document.activeElement ? document.activeElement.id : '';
        if (activeId === 'catalogSearch' || activeId === 'deckNameInput' || activeId === 'importCodeTextarea') return;
        const text = cd.getData('text/plain');
        const ids = extractDeckCodeFromText(text);
        if (ids) {
            e.preventDefault();
            loadDeckFromIds(ids, 'Pasted');
        }
    });

    // Editable Deck Code Input
    const codeInput = document.getElementById('deckCodeInput');
    codeInput.addEventListener('change', () => {
        const ids = extractDeckCodeFromText(codeInput.value);
        if (ids) loadDeckFromIds(ids, 'Imported');
    });

    document.getElementById('copyBtn').addEventListener('click', (e) => {
        const code = getCurrentDeckCode();
        if (!code) return;
        if (activeDeck.length === 12) {
            saveRecentScan({ deckCode: code, layout: activeLayout, cards: activeDeck });
        }
        navigator.clipboard.writeText(code).then(() => flashButtonLabel(e.currentTarget, 'Copied', 'Copy'));
    });

    document.getElementById('shareBtn').addEventListener('click', (e) => {
        const code = getCurrentDeckCode();
        if (!code) return;
        if (activeDeck.length === 12) {
            saveRecentScan({ deckCode: code, layout: activeLayout, cards: activeDeck });
        }
        const url = new URL(window.location.href);
        url.searchParams.set('deck', code);
        if (activeDeckName.trim()) url.searchParams.set('name', activeDeckName.trim());
        else url.searchParams.delete('name');
        try { history.replaceState(null, '', url.toString()); } catch (_) {}
        navigator.clipboard.writeText(url.toString()).then(() => flashButtonLabel(e.currentTarget, 'Copied', 'Share'));
    });

    window.addEventListener('pagehide', saveCurrentDeckIfComplete);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') saveCurrentDeckIfComplete();
    });

    document.getElementById('undoDeckBtn').addEventListener('click', undoDeckChange);
    document.getElementById('clearDeckBtn').addEventListener('click', clearDeck);
    window.addEventListener('keydown', (e) => {
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
            const tag = document.activeElement?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
            if (deckUndoStack.length > 0) {
                e.preventDefault();
                undoDeckChange();
            }
        }
    });
    window.matchMedia('(min-width: 640px)').addEventListener('change', () => {
        catalogPage = 1;
        renderCatalog();
    });
    document.getElementById('showScannedArtCheckbox').addEventListener('change', (e) => {
        showScannedArt = e.target.checked;
        renderDeck();
    });
    document.getElementById('closePreviewBtn').addEventListener('click', () => {
        document.getElementById('previewContainer').classList.add('hidden');
    });

    // Visual Filters (Cost pills, Series, Ability, Unreleased)
    document.querySelectorAll('.cost-pill').forEach(btn => {
        btn.addEventListener('click', () => {
            filterCost = (filterCost === btn.dataset.cost) ? null : btn.dataset.cost;
            catalogPage = 1;
            updateVisualFilterUI();
            renderCatalog();
        });
    });
    document.getElementById('seriesFilter').addEventListener('change', (e) => {
        filterSeries = e.target.value;
        catalogPage = 1;
        updateVisualFilterUI();
        renderCatalog();
    });
    document.getElementById('abilityFilter').addEventListener('change', (e) => {
        filterAbility = e.target.value;
        catalogPage = 1;
        updateVisualFilterUI();
        renderCatalog();
    });
    document.getElementById('showUnreleasedCheckbox').addEventListener('change', (e) => {
        showUnreleased = e.target.checked;
        catalogPage = 1;
        updateVisualFilterUI();
        renderCatalog();
    });
    document.getElementById('resetFiltersBtn').addEventListener('click', () => {
        filterCost = null;
        filterSeries = '';
        filterAbility = '';
        showUnreleased = false;
        catalogPage = 1;
        document.getElementById('seriesFilter').value = '';
        document.getElementById('abilityFilter').value = '';
        document.getElementById('showUnreleasedCheckbox').checked = false;
        updateVisualFilterUI();
        renderCatalog();
    });

    // Pagination Controls
    document.getElementById('prevPageBtn').addEventListener('click', () => {
        if (catalogPage > 1) { catalogPage--; renderCatalog(); }
    });
    document.getElementById('nextPageBtn').addEventListener('click', () => {
        catalogPage++;
        renderCatalog();
    });
    document.getElementById('toggleShowAllBtn').addEventListener('click', () => {
        showAllCatalog = !showAllCatalog;
        catalogPage = 1;
        renderCatalog();
    });

    // Swap Modal Search
    document.getElementById('swapSearchInput').addEventListener('input', (e) => {
        renderSwapModalList(e.target.value);
    });

    // Catalog Search & Sort (250ms debounce to avoid wasted image fetches mid-word)
    const searchEl = document.getElementById('catalogSearch');
    const clearSearchBtn = document.getElementById('clearSearchBtn');
    let searchDebounceTimer = null;
    const applyQuery = (q) => {
        clearTimeout(searchDebounceTimer);
        catalogQuery = q;
        catalogAst = QueryParser.parseQuery(q);
        catalogHighlights = QueryParser.extractHighlightTerms(catalogAst);
        catalogPage = 1;
        clearSearchBtn.classList.toggle('hidden', !q);
        renderCatalog();
    };
    searchEl.addEventListener('input', (e) => {
        const val = e.target.value;
        clearSearchBtn.classList.toggle('hidden', !val);
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => applyQuery(val), 250);
    });
    searchEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') applyQuery(searchEl.value);
    });
    clearSearchBtn.addEventListener('click', () => {
        searchEl.value = '';
        applyQuery('');
        searchEl.focus();
    });

    document.getElementById('catalogSort').addEventListener('change', (e) => {
        catalogSort = e.target.value;
        renderCatalog();
    });
    document.getElementById('sortDirBtn').addEventListener('click', (e) => {
        catalogSortAsc = !catalogSortAsc;
        e.currentTarget.textContent = catalogSortAsc ? 'Asc' : 'Desc';
        renderCatalog();
    });

    // Popovers & Modals
    document.getElementById('recentToggleBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        document.getElementById('recentPopover').classList.toggle('hidden');
        document.getElementById('syntaxPopover').classList.add('hidden');
    });
    document.getElementById('recentPopover').addEventListener('click', (e) => e.stopPropagation());
    document.getElementById('clearHistoryBtn').addEventListener('click', () => {
        localStorage.removeItem(LOCAL_STORAGE_RECENTS_KEY);
        renderRecentScans();
    });

    document.getElementById('syntaxBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        document.getElementById('syntaxPopover').classList.toggle('hidden');
        document.getElementById('recentPopover').classList.add('hidden');
    });
    document.getElementById('syntaxPopover').addEventListener('click', (e) => e.stopPropagation());

    document.getElementById('closeSwapModalBtn').addEventListener('click', closeSwapModal);
    document.getElementById('swapModal').addEventListener('click', (e) => {
        if (e.target.id === 'swapModal') closeSwapModal();
    });

    document.getElementById('closeInspectBtn').addEventListener('click', closeInspectModal);
    document.getElementById('inspectModal').addEventListener('click', (e) => {
        if (e.target.id === 'inspectModal') closeInspectModal();
    });
    document.getElementById('inspectToggleDeckBtn').addEventListener('click', () => {
        if (inspectedCard) toggleCardInDeck(inspectedCard);
        closeInspectModal();
    });

    window.addEventListener('click', () => {
        document.getElementById('recentPopover').classList.add('hidden');
        document.getElementById('syntaxPopover').classList.add('hidden');
    });

    // Scryfall-style keyboard shortcuts: "/" focuses search, "Esc" closes overlays
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeSwapModal();
            closeInspectModal();
            closeImportCodeModal();
            document.getElementById('screenshotLightbox').classList.add('hidden');
            document.getElementById('recentPopover').classList.add('hidden');
            document.getElementById('syntaxPopover').classList.add('hidden');
        } else if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
            e.preventDefault();
            searchEl.focus();
            searchEl.select();
        }
    });
}

wireEvents();
initPromise = init();
