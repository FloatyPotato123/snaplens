/**
 * Marvel Snap Deck Code Generator & Formatter
 * Formats 12 CardDefIds into the official Base64 JSON deck string recognized by Marvel Snap.
 */

class DeckEncoder {
    static toShortName(cardDefId) {
        return cardDefId.replace(/[aeiouy]/g, '') + cardDefId.length.toString(16).toUpperCase();
    }

    /**
     * Encodes 12 cards into the official Marvel Snap short Base64 deck code format
     * @param {Array<string>} cardDefIds 
     * @param {string} deckName 
     * @param {Array<object>} cardDatabase 
     * @returns {{ rawBase64: string, shareableText: string, json: object }}
     */
    static encode(cardDefIds, deckName = "Imported Deck", cardDatabase = []) {
        const cardsArray = cardDefIds.map(id => ({ CardDefId: id }));
        const jsonObj = {
            Name: deckName,
            Cards: cardsArray
        };

        const shortPayload = cardDefIds.map(id => this.toShortName(id)).join(',');
        let base64String = "";
        if (typeof btoa === 'function') {
            base64String = btoa(shortPayload);
        } else if (typeof Buffer !== 'undefined') {
            base64String = Buffer.from(shortPayload, 'utf8').toString('base64');
        }

        const dbMap = {};
        for (const c of cardDatabase) {
            dbMap[c.cardDefId] = c;
        }

        const sortedCards = [...cardDefIds].sort((a, b) => {
            const costA = dbMap[a]?.cost || 0;
            const costB = dbMap[b]?.cost || 0;
            if (costA !== costB) return costA - costB;
            return a.localeCompare(b);
        });

        const lines = [];
        for (const id of sortedCards) {
            const info = dbMap[id];
            const cost = info ? info.cost : 0;
            const name = info ? info.name : id;
            lines.push(`# (${cost}) ${name}`);
        }

        const shareableText = lines.join('\n') + `\n#\n${base64String}\n#\n# To use this deck, copy it to your clipboard and paste it from the deck editing menu in MARVEL SNAP.`;

        return {
            rawBase64: base64String,
            shareableText: shareableText,
            json: jsonObj
        };
    }

    static encodeDeck(cardDefIds, deckName = "Imported Deck", cardDatabase = []) {
        const res = this.encode(cardDefIds, deckName, cardDatabase);
        return res.rawBase64;
    }

    /**
     * Decodes a Marvel Snap Base64 deck string (both short comma format and legacy JSON format)
     * back into an array of CardDefIds.
     * @param {string} deckCode 
     * @param {Array<object>} cardDatabase
     * @returns {Array<string>}
     */
    static decode(deckCode, cardDatabase = []) {
        try {
            let clean = deckCode.trim().split('\n').filter(l => !l.startsWith('#')).join('').trim();
            clean = clean.replace(/-/g, '+').replace(/_/g, '/');
            while (clean.length % 4 !== 0) clean += '=';

            let decoded = "";
            if (typeof atob === 'function') {
                decoded = atob(clean);
            } else if (typeof Buffer !== 'undefined') {
                decoded = Buffer.from(clean, 'base64').toString('utf8');
            }

            if (decoded.trim().startsWith('{')) {
                const data = JSON.parse(decoded);
                if (data.Cards && Array.isArray(data.Cards)) {
                    return data.Cards.map(c => c.CardDefId || c.cardDefId);
                }
                return [];
            }

            // Short format: comma-separated shortNames (e.g. "Qnjt7,MrlnfAvlnF,...")
            const shortMap = new Map();
            for (const c of cardDatabase) {
                if (c && c.cardDefId) {
                    shortMap.set(this.toShortName(c.cardDefId), c.cardDefId);
                }
            }
            return decoded.split(',').map(tok => {
                const t = tok.trim();
                return shortMap.get(t) || t;
            }).filter(Boolean);
        } catch (e) {
            console.warn('Decode error:', e.message);
        }
        return [];
    }

    static decodeDeck(deckCode, cardDatabase = []) {
        return this.decode(deckCode, cardDatabase);
    }
}

if (typeof window !== 'undefined') {
    window.DeckEncoder = DeckEncoder;
}
if (typeof module !== 'undefined') {
    module.exports = { DeckEncoder };
}
