let scanner = null;
let cardsDb = [];
let cardsDbMap = new Map();
let currentScanResult = null;
let activeModalSlotIdx = null;
let initPromise = null;
let initError = null;

const LOCAL_STORAGE_RECENTS_KEY = 'snaplens_recent_scans';

// 1. Initialization
async function init() {
    try {
        console.log('[SnapLens] Initializing database and WASM engine...');
        const [dbRes, templatesRes, wasmRes] = await Promise.all([
            fetch(`./data/cards_database.json?v=${TemplateUtils.ASSET_VERSION}`),
            fetch(`./data/cards_templates.json?v=${TemplateUtils.ASSET_VERSION}`),
            fetch(`./src/wasm/matcher.wasm?v=${TemplateUtils.ASSET_VERSION}`)
        ]);

        if (!dbRes.ok) throw new Error(`Failed to fetch cards_database.json (HTTP ${dbRes.status})`);
        if (!templatesRes.ok) throw new Error(`Failed to fetch cards_templates.json (HTTP ${templatesRes.status})`);

        cardsDb = await dbRes.json();

        cardsDbMap.clear();
        for (const card of cardsDb) {
            if (card && card.cardDefId) {
                cardsDbMap.set(card.cardDefId, card);
                cardsDbMap.set(card.cardDefId.toLowerCase(), card);
            }
        }

        // Render shared ?deck= URL immediately (no need to wait for WebGPU/WASM init)
        loadDeckFromUrl();

        // Keep templates as raw ArrayBuffer on main thread (no main-thread JSON.parse or structured-clone stall)
        const templatesBuffer = await templatesRes.arrayBuffer();
        const wasmBinary = wasmRes.ok ? await wasmRes.arrayBuffer() : null;
        const fallbackMatcher = (typeof Worker === 'undefined')
            ? new LogoMatcher(JSON.parse(new TextDecoder().decode(templatesBuffer)), wasmBinary)
            : null;
        scanner = new DeckScanner(cardsDb, fallbackMatcher, templatesBuffer, wasmBinary);

        console.log('✓ [SnapLens] Deck Scanner and Matcher successfully initialized');
        renderRecentScans();
        return scanner;
    } catch (err) {
        console.error('[SnapLens] Initialization failed:', err);
        initError = err;
        const statusEl = document.getElementById('progressStatus');
        if (statusEl) {
            statusEl.textContent = 'Init Error: ' + (err.message || err);
            statusEl.className = 'text-sm font-bold text-red-400';
        }
        throw err;
    }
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

// 2. Drop Zone & File Input Listeners
const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');

dropZone.addEventListener('click', () => {
    fileInput.click();
});

dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('border-nexus-gold', 'bg-nexus-surface/90');
});

dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('border-nexus-gold', 'bg-nexus-surface/90');
});

dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('border-nexus-gold', 'bg-nexus-surface/90');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
        processImageFile(e.dataTransfer.files[0]);
    }
});

fileInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files[0]) {
        processImageFile(e.target.files[0]);
    }
});

async function pasteFromClipboard(e) {
    if (e) e.stopPropagation();
    if (!navigator.clipboard || !navigator.clipboard.read) {
        alert('Direct clipboard reading is not supported by your browser permissions. Press Cmd+V or Ctrl+V directly on the page to paste!');
        return;
    }

    try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
            const imgType = item.types.find(t => t.startsWith('image/'));
            if (imgType) {
                const blob = await item.getType(imgType);
                processImageFile(blob);
                return;
            }
        }
        alert('No image found in your clipboard. Take a screenshot or copy an image first, then paste.');
    } catch (err) {
        console.warn('Clipboard read failed:', err);
        if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
            alert('Clipboard access prompt was closed or denied. You can press Cmd+V / Ctrl+V directly on the page without prompts!');
        } else {
            alert('Could not paste image from clipboard. Try pressing Cmd+V / Ctrl+V directly.');
        }
    }
}

window.addEventListener('paste', (e) => {
    const clipboardData = e.clipboardData || window.clipboardData || (e.originalEvent && e.originalEvent.clipboardData);
    if (!clipboardData) return;

    // 1. Check files array (e.g. copied image file from Finder/Explorer or screenshot app)
    if (clipboardData.files && clipboardData.files.length > 0) {
        for (let i = 0; i < clipboardData.files.length; i++) {
            const file = clipboardData.files[i];
            if (file && file.type && file.type.startsWith('image/')) {
                e.preventDefault();
                processImageFile(file);
                return;
            }
        }
    }

    // 2. Check items array (standard browser paste)
    if (clipboardData.items && clipboardData.items.length > 0) {
        for (let i = 0; i < clipboardData.items.length; i++) {
            const item = clipboardData.items[i];
            if (item && item.type && item.type.indexOf('image') === 0) {
                const blob = item.getAsFile();
                if (blob) {
                    e.preventDefault();
                    processImageFile(blob);
                    return;
                }
            }
        }
    }
});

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

let activeScanToken = 0;

function cloneTemplate(templateId) {
    return document.getElementById(templateId).content.cloneNode(true);
}

function renderGridError(grid, templateId, err) {
    const frag = cloneTemplate(templateId);
    frag.querySelector('[data-field="message"]').textContent = (err && err.message) || String(err);
    grid.replaceChildren(frag);
}

function renderGridLoading(grid, statusText, showProgress = false) {
    const frag = cloneTemplate('tpl-loading-state');
    frag.querySelector('#progressStatus').textContent = statusText;
    if (showProgress) {
        frag.querySelector('[data-field="progressWrap"]').classList.remove('hidden');
    }
    grid.replaceChildren(frag);
}

// 3. Run Deck Scan
async function runScan(img) {
    document.getElementById('previewContainer').classList.remove('hidden');
    document.getElementById('sourcePreview').src = img.src;

    const grid = document.getElementById('cardsGrid');

    if (!scanner) {
        if (initError) {
            renderGridError(grid, 'tpl-init-error', initError);
            return;
        }

        renderGridLoading(grid, 'Loading card database & scanner...', false);

        try {
            await initPromise;
        } catch (err) {
            renderGridError(grid, 'tpl-init-error', err);
            return;
        }
    }

    if (!scanner) return;
    const scanToken = ++activeScanToken;

    renderGridLoading(grid, 'Scanning 12 Cards...', true);
    document.getElementById('deckCodeInput').value = 'Scanning deck...';
    const scanTimeEl = document.getElementById('scanTime');
    if (scanTimeEl) scanTimeEl.textContent = '';

    const t0 = (typeof performance !== 'undefined') ? performance.now() : Date.now();
    try {
        const result = await scanner.scanDeck(img, (current, total) => {
            if (scanToken !== activeScanToken) return;
            const statusEl = document.getElementById('progressStatus');
            const barEl = document.getElementById('progressBar');
            const pct = Math.round((current / total) * 100);
            if (statusEl) statusEl.textContent = `Scanning Card ${current} of ${total} (${pct}%)...`;
            if (barEl) barEl.style.width = `${pct}%`;
        });

        if (scanToken !== activeScanToken) return;

        const elapsed = Math.round((typeof performance !== 'undefined') ? (performance.now() - t0) : (Date.now() - t0));
        currentScanResult = result;

        document.getElementById('layoutBadge').textContent = result.layout;
        document.getElementById('deckCodeInput').value = result.deckCode;
        if (scanTimeEl) {
            scanTimeEl.textContent = `Scanned in ${elapsed}ms`;
        }

        renderCardsGrid(result.cards);
        saveRecentScan(result, img);
    } catch (err) {
        if (scanToken !== activeScanToken) return;
        console.error('Scan failed:', err);
        renderGridError(grid, 'tpl-scan-error', err);
    }
}

// 4. Render Cards Grid
function renderCardsGrid(cards) {
    const grid = document.getElementById('cardsGrid');
    const fragment = document.createDocumentFragment();

    cards.forEach((slot, idx) => {
        const card = slot.selectedCard;
        const displayName = getCardDisplayName(card);
        const confidence = Math.round((slot.matchConfidence || 0) * 100);

        const slotFrag = cloneTemplate('tpl-card-slot');
        slotFrag.querySelector('[data-field="slotNum"]').textContent = `#${idx + 1}`;

        const confEl = slotFrag.querySelector('[data-field="confidence"]');
        confEl.textContent = `${confidence}%`;
        confEl.className += confidence >= 70
            ? ' bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
            : ' bg-amber-500/10 text-amber-400 border border-amber-500/20';

        const imgContainer = slotFrag.querySelector('[data-field="imgContainer"]');
        if (slot.cardCanvas) {
            const previewCanvas = document.createElement('canvas');
            previewCanvas.width = 240;
            previewCanvas.height = 336;
            previewCanvas.className = 'w-full h-full object-contain';
            previewCanvas.getContext('2d').drawImage(slot.cardCanvas, 0, 0, 240, 336);
            imgContainer.appendChild(previewCanvas);
        } else if (slot.thumbnailDataUrl) {
            const img = document.createElement('img');
            img.src = slot.thumbnailDataUrl;
            img.className = 'w-full h-full object-contain';
            img.alt = displayName;
            imgContainer.appendChild(img);
        } else {
            // Official card art (used for ?deck= shared links or when slice is absent)
            const defId = card ? card.cardDefId : null;
            if (defId) {
                const img = document.createElement('img');
                img.src = `https://snapjson.untapped.gg/art/render/framebreak/common/512/${defId}.webp`;
                img.onerror = () => {
                    if (!img.dataset.fallback) {
                        img.dataset.fallback = '1';
                        img.src = `https://static.marvelsnap.pro/cards/${defId}.webp`;
                    }
                };
                img.className = 'w-full h-full object-contain scale-[1.32]';
                img.alt = displayName;
                imgContainer.appendChild(img);
            }
        }

        slotFrag.querySelector('[data-field="name"]').textContent = displayName;
        slotFrag.querySelector('[data-action="swap"]').addEventListener('click', () => openCardPicker(idx));
        fragment.appendChild(slotFrag);
    });

    grid.replaceChildren(fragment);
}

// 5. Searchable Card Picker Modal Logic
function openCardPicker(slotIdx) {
    activeModalSlotIdx = slotIdx;
    const slot = currentScanResult.cards[slotIdx];
    const currentCard = slot.selectedCard;

    document.getElementById('modalTitle').textContent = `Swap Card — Slot #${slotIdx + 1} (${getCardDisplayName(currentCard)})`;
    document.getElementById('cardPickerModal').classList.remove('hidden');

    const searchInput = document.getElementById('cardSearchInput');
    searchInput.value = '';

    const altListEl = document.getElementById('modalAlternativesList');
    let alternatives = [];
    if (slot.candidateMatches && Array.isArray(slot.candidateMatches)) {
        alternatives = slot.candidateMatches
            .filter(c => c.card && c.card.cardDefId !== (currentCard ? currentCard.cardDefId : null))
            .slice(0, 4);
    }

    if (alternatives.length > 0) {
        document.getElementById('modalAlternativesSection').classList.remove('hidden');
        const altFrag = document.createDocumentFragment();
        alternatives.forEach(alt => {
            const btnFrag = cloneTemplate('tpl-modal-alt');
            btnFrag.querySelector('[data-field="name"]').textContent = getCardDisplayName(alt.card);
            btnFrag.querySelector('[data-field="score"]').textContent = `${Math.round((alt.score || 0) * 100)}%`;
            btnFrag.querySelector('button').addEventListener('click', () => selectCardFromModal(alt.card.cardDefId));
            altFrag.appendChild(btnFrag);
        });
        altListEl.replaceChildren(altFrag);
    } else {
        altListEl.replaceChildren();
        document.getElementById('modalAlternativesSection').classList.add('hidden');
    }

    renderModalCardList('');
    setTimeout(() => searchInput.focus(), 50);
}

function closeCardPicker() {
    document.getElementById('cardPickerModal').classList.add('hidden');
    activeModalSlotIdx = null;
}

document.getElementById('cardSearchInput').addEventListener('input', (e) => {
    renderModalCardList(e.target.value);
});

window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeCardPicker();
});

document.getElementById('cardPickerModal').addEventListener('click', (e) => {
    if (e.target.id === 'cardPickerModal') closeCardPicker();
});

function renderModalCardList(query) {
    const listEl = document.getElementById('modalAllCardsList');
    const q = query.trim().toLowerCase();
    const currentCard = activeModalSlotIdx !== null ? currentScanResult.cards[activeModalSlotIdx].selectedCard : null;
    const currentDefId = currentCard ? currentCard.cardDefId : null;

    const filtered = cardsDb.filter(c => {
        if (!c) return false;
        if (!q) return true;
        return (c.name && c.name.toLowerCase().includes(q)) ||
            (c.cardDefId && c.cardDefId.toLowerCase().includes(q));
    }).sort((a, b) => a.name.localeCompare(b.name));

    document.getElementById('filteredCardCount').textContent = filtered.length;

    const fragment = document.createDocumentFragment();
    filtered.slice(0, 50).forEach(c => {
        const isCurrent = c.cardDefId === currentDefId;
        const rowFrag = cloneTemplate('tpl-modal-card-row');
        const btn = rowFrag.querySelector('button');
        btn.className += isCurrent
            ? ' bg-nexus-gold/15 border border-nexus-gold/40 text-nexus-gold'
            : ' hover:bg-slate-900 border border-transparent text-slate-300';
        rowFrag.querySelector('[data-field="name"]').textContent = c.name;
        rowFrag.querySelector('[data-field="stats"]').textContent = `${c.cost} Cost / ${c.power} Power`;
        btn.addEventListener('click', () => selectCardFromModal(c.cardDefId));
        fragment.appendChild(rowFrag);
    });

    if (filtered.length > 50) {
        const hint = document.createElement('div');
        hint.className = 'text-center py-2 text-[11px] text-nexus-muted';
        hint.textContent = `+${filtered.length - 50} more cards. Type in search to narrow down.`;
        fragment.appendChild(hint);
    }
    listEl.replaceChildren(fragment);
}

function selectCardFromModal(defId) {
    if (activeModalSlotIdx === null || !currentScanResult) return;
    const newCard = cardsDbMap.get(defId) || cardsDbMap.get((defId || '').toLowerCase());
    if (!newCard) return;

    const slot = currentScanResult.cards[activeModalSlotIdx];
    slot.selectedCard = newCard;
    slot.matchConfidence = 1.0;

    const cardDefIds = currentScanResult.cards.map(s => s.selectedCard ? s.selectedCard.cardDefId : 'Unknown');
    currentScanResult.deckCode = DeckEncoder.encodeDeck(cardDefIds, 'Custom Marvel Snap Deck', cardsDb);
    document.getElementById('deckCodeInput').value = currentScanResult.deckCode;

    renderCardsGrid(currentScanResult.cards);
    saveRecentScan(currentScanResult);

    closeCardPicker();
}

// 6. Recent Scans Management (localStorage with Slice Caching)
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
        const w = Math.max(1, Math.round(srcW * scale));
        const h = Math.max(1, Math.round(srcH * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        return canvas.toDataURL('image/jpeg', 0.72);
    } catch (_) {
        return '';
    }
}

function saveRecentScan(result, sourceImg = null) {
    if (!result || !result.cards || result.cards.length !== 12) return;
    try {
        let recents = getRecentScans();

        // Compress card slices to compact JPEGs
        const cardSummary = result.cards.map((s, idx) => {
            let thumb = s.thumbnailDataUrl || '';
            if (!thumb && s.cardCanvas && s.cardCanvas.toDataURL) {
                try {
                    const c = document.createElement('canvas');
                    c.width = 160;
                    c.height = 224;
                    const ctx = c.getContext('2d');
                    ctx.drawImage(s.cardCanvas, 0, 0, 160, 224);
                    thumb = c.toDataURL('image/jpeg', 0.7);
                    s.thumbnailDataUrl = thumb;
                } catch (_) { }
            }

            return {
                cardDefId: s.selectedCard ? s.selectedCard.cardDefId : 'Unknown',
                name: getCardDisplayName(s.selectedCard),
                confidence: s.matchConfidence || 0.5,
                thumb
            };
        });

        // Deck mini thumbnail
        let deckThumb = '';
        if (sourceImg) {
            deckThumb = createMiniThumbnail(sourceImg);
        } else if (cardSummary[0] && cardSummary[0].thumb) {
            deckThumb = cardSummary[0].thumb;
        }

        const newEntry = {
            id: 'scan_' + Date.now(),
            timestamp: Date.now(),
            deckCode: result.deckCode,
            layout: result.layout,
            cardNames: cardSummary.map(c => c.name),
            cards: cardSummary,
            deckThumb
        };

        // Deduplicate if identical deckCode is present
        recents = recents.filter(r => r.deckCode !== result.deckCode);
        recents.unshift(newEntry);
        if (recents.length > 8) recents = recents.slice(0, 8);

        localStorage.setItem(LOCAL_STORAGE_RECENTS_KEY, JSON.stringify(recents));
        renderRecentScans();
    } catch (err) {
        console.warn('Failed to save recent scan to localStorage:', err);
    }
}

function renderRecentScans() {
    const listEl = document.getElementById('recentScansList');
    const clearBtn = document.getElementById('clearHistoryBtn');
    const badge = document.getElementById('recentCountBadge');
    const recents = getRecentScans();

    badge.textContent = recents.length;
    if (recents.length === 0) {
        clearBtn.classList.add('hidden');
        listEl.replaceChildren(cloneTemplate('tpl-recent-empty'));
        return;
    }

    clearBtn.classList.remove('hidden');
    const fragment = document.createDocumentFragment();

    recents.forEach(entry => {
        const itemFrag = cloneTemplate('tpl-recent-item');
        const rootEl = itemFrag.firstElementChild;
        rootEl.addEventListener('click', () => loadRecentScan(entry.id));

        const thumbSrc = entry.deckThumb || (entry.cards && entry.cards[0]?.thumb) || '';
        if (thumbSrc) {
            const img = itemFrag.querySelector('[data-field="thumbImg"]');
            img.src = thumbSrc;
            img.classList.remove('hidden');
        } else {
            itemFrag.querySelector('[data-field="thumbFallback"]').classList.remove('hidden');
        }

        const titleStr = entry.cardNames ? entry.cardNames.slice(0, 3).join(', ') + '...' : 'Marvel Snap Deck';
        itemFrag.querySelector('[data-field="title"]').textContent = titleStr;
        itemFrag.querySelector('[data-field="timeAgo"]').textContent = formatTimeAgo(entry.timestamp);

        itemFrag.querySelector('[data-field="actions"]').addEventListener('click', (e) => e.stopPropagation());
        itemFrag.querySelector('[data-action="load"]').addEventListener('click', () => loadRecentScan(entry.id));
        itemFrag.querySelector('[data-action="copy"]').addEventListener('click', (e) => copySpecificDeckCode(entry.deckCode, e.currentTarget));
        itemFrag.querySelector('[data-action="delete"]').addEventListener('click', (e) => deleteRecentScan(entry.id, e));

        fragment.appendChild(itemFrag);
    });

    listEl.replaceChildren(fragment);
}

function deleteRecentScan(id, event) {
    if (event) event.stopPropagation();
    let recents = getRecentScans();
    recents = recents.filter(r => r.id !== id);
    localStorage.setItem(LOCAL_STORAGE_RECENTS_KEY, JSON.stringify(recents));
    renderRecentScans();
}

function loadRecentScan(id) {
    const recents = getRecentScans();
    const entry = recents.find(r => r.id === id);
    if (!entry) return;

    // Cancel any in-flight scan so it cannot overwrite the loaded deck
    activeScanToken++;

    // Construct hydrated card slots with cached slices
    const hydratedCards = (entry.cards || []).map((c, i) => {
        const dbCard = cardsDbMap.get(c.cardDefId) || cardsDbMap.get((c.cardDefId || '').toLowerCase());
        return {
            slotIndex: i,
            selectedCard: dbCard || { cardDefId: c.cardDefId, name: c.name },
            matchConfidence: c.confidence || 1.0,
            thumbnailDataUrl: c.thumb || null,
            candidateMatches: []
        };
    });

    const cardDefIds = hydratedCards.map(s => s.selectedCard ? s.selectedCard.cardDefId : 'Unknown');
    const deckCode = entry.deckCode || (typeof DeckEncoder !== 'undefined' ? DeckEncoder.encodeDeck(cardDefIds, 'Scanned Deck') : '');

    const codeInput = document.getElementById('deckCodeInput');
    codeInput.value = deckCode;
    codeInput.scrollLeft = codeInput.scrollWidth;
    codeInput.classList.add('text-emerald-300');
    setTimeout(() => codeInput.classList.remove('text-emerald-300'), 600);

    document.getElementById('layoutBadge').innerText = entry.layout || 'Loaded';
    const previewContainer = document.getElementById('previewContainer');
    if (entry.deckThumb) {
        previewContainer.classList.remove('hidden');
        document.getElementById('sourcePreview').src = entry.deckThumb;
    } else {
        previewContainer.classList.add('hidden');
    }
    const scanTimeEl = document.getElementById('scanTime');
    if (scanTimeEl) {
        const previewNames = hydratedCards.slice(0, 3).map(s => getCardDisplayName(s.selectedCard)).join(', ');
        scanTimeEl.innerText = `Loaded (${previewNames}...)`;
    }

    currentScanResult = {
        deckCode,
        layout: entry.layout || 'Unknown',
        confidence: 1.0,
        cards: hydratedCards
    };

    renderCardsGrid(hydratedCards);
}

function clearRecentScans() {
    if (confirm('Clear all recent deck scans?')) {
        localStorage.removeItem(LOCAL_STORAGE_RECENTS_KEY);
        renderRecentScans();
    }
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

// 7. Copy Actions
const CHECK_ICON_SVG = '<polyline points="20 6 9 17 4 12"></polyline>';

function flashIconCheck(iconEl, duration = 1500) {
    if (!iconEl) return;
    if (!iconEl.dataset.origHtml) iconEl.dataset.origHtml = iconEl.innerHTML;
    iconEl.innerHTML = CHECK_ICON_SVG;
    clearTimeout(iconEl._resetTimer);
    iconEl._resetTimer = setTimeout(() => {
        iconEl.innerHTML = iconEl.dataset.origHtml;
    }, duration);
}

function copyDeckCode() {
    const codeInput = document.getElementById('deckCodeInput');
    if (!codeInput.value || codeInput.value.includes('Scanning')) return;

    codeInput.select();
    navigator.clipboard.writeText(codeInput.value).then(() => {
        flashIconCheck(document.getElementById('copyIcon'), 1800);
    });
}

function copySpecificDeckCode(code, btn) {
    if (!code) return;
    navigator.clipboard.writeText(code).then(() => {
        const label = btn.querySelector('[data-field="copyLabel"]');
        if (!label) return;
        label.textContent = '✓ Copied';
        label.classList.add('text-emerald-400', 'font-bold');
        clearTimeout(btn._resetTimer);
        btn._resetTimer = setTimeout(() => {
            label.textContent = 'Copy';
            label.classList.remove('text-emerald-400', 'font-bold');
        }, 1500);
    });
}

function copyShareUrl() {
    const codeInput = document.getElementById('deckCodeInput');
    const code = codeInput ? codeInput.value.trim() : '';
    if (!code || code.includes('Scanning')) return;

    const url = new URL(window.location.href);
    url.searchParams.set('deck', code);
    const shareUrl = url.toString();
    try { history.replaceState(null, '', shareUrl); } catch (_) {}

    navigator.clipboard.writeText(shareUrl).then(() => {
        flashIconCheck(document.getElementById('shareIcon'), 1800);
    });
}

function loadDeckFromUrl() {
    try {
        const params = new URLSearchParams(window.location.search);
        const rawCode = params.get('deck');
        if (!rawCode) return false;

        const cardDefIds = DeckEncoder.decode(rawCode, cardsDb);
        if (!cardDefIds || cardDefIds.length === 0) return false;

        const hydratedCards = cardDefIds.slice(0, 12).map((defId, i) => {
            const dbCard = cardsDbMap.get(defId) || cardsDbMap.get((defId || '').toLowerCase());
            return {
                slotIndex: i,
                selectedCard: dbCard || { cardDefId: defId, name: defId },
                matchConfidence: 1.0,
                candidateMatches: []
            };
        });

        const shortCode = DeckEncoder.encodeDeck(hydratedCards.map(s => s.selectedCard.cardDefId), 'Shared Deck', cardsDb);
        const codeInput = document.getElementById('deckCodeInput');
        if (codeInput) codeInput.value = shortCode;
        const previewContainer = document.getElementById('previewContainer');
        if (previewContainer) previewContainer.classList.add('hidden');
        const scanTimeEl = document.getElementById('scanTime');
        if (scanTimeEl) scanTimeEl.innerText = 'Shared Deck';

        currentScanResult = {
            deckCode: shortCode,
            layout: 'Shared',
            confidence: 1.0,
            cards: hydratedCards
        };
        renderCardsGrid(hydratedCards);
        return true;
    } catch (err) {
        console.warn('[SnapLens] Invalid ?deck= URL parameter:', err);
        return false;
    }
}

initPromise = init();
