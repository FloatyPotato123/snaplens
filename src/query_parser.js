/**
 * Scryfall-style Query Parser & Evaluator for Marvel Snap Cards.
 *
 * Supported syntax:
 *   - Plain words & "exact phrases" (matches card name or ability text)
 *   - Numeric filters: c/cost, p/pow/power, s/series with =, :, !=, <, <=, >, >=
 *   - Field filters: o:/text: (ability text only), n:/name: (card name only)
 *   - Shortcuts: is:vanilla, is:ongoing, is:onreveal, is:activate, is:endofturn,
 *                is:even, is:odd, in:deck
 *   - Regex literals: /pattern/ (matches name or ability text)
 *   - Boolean logic: implicit AND, explicit OR, -negation, (parentheses)
 */

(function (root) {
    'use strict';

    const NUMERIC_FIELDS = {
        c: 'cost', cost: 'cost',
        p: 'power', pow: 'power', power: 'power',
        s: 'series', series: 'series'
    };

    const TEXT_FIELDS = {
        o: 'desc', oracle: 'desc', text: 'desc',
        n: 'name', name: 'name'
    };

    function tokenize(input) {
        const tokens = [];
        const len = input.length;
        let i = 0;

        while (i < len) {
            const ch = input[i];
            if (/\s/.test(ch)) { i++; continue; }
            if (ch === '(') { tokens.push({ type: 'LPAREN' }); i++; continue; }
            if (ch === ')') { tokens.push({ type: 'RPAREN' }); i++; continue; }

            // Unary negation before a group or term
            if (ch === '-' && i + 1 < len && !/\s/.test(input[i + 1])) {
                tokens.push({ type: 'NOT' });
                i++;
                continue;
            }

            // Quoted exact phrase
            if (ch === '"') {
                let val = '';
                i++;
                while (i < len && input[i] !== '"') {
                    if (input[i] === '\\' && i + 1 < len) { val += input[i + 1]; i += 2; }
                    else { val += input[i++]; }
                }
                if (i < len && input[i] === '"') i++;
                tokens.push({ type: 'TERM', value: val, quoted: true });
                continue;
            }

            // Regex literal /pattern/
            if (ch === '/') {
                let pat = '';
                i++;
                while (i < len && input[i] !== '/') {
                    if (input[i] === '\\' && i + 1 < len) { pat += input[i] + input[i + 1]; i += 2; }
                    else { pat += input[i++]; }
                }
                if (i < len && input[i] === '/') i++;
                tokens.push({ type: 'REGEX', value: pat });
                continue;
            }

            // Bare word or field:value (allowing quoted value after : or operator)
            let raw = '';
            while (i < len && !/[\s()]/.test(input[i])) {
                if (input[i] === '"') {
                    raw += input[i++];
                    while (i < len && input[i] !== '"') {
                        if (input[i] === '\\' && i + 1 < len) { raw += input[i] + input[i + 1]; i += 2; }
                        else { raw += input[i++]; }
                    }
                    if (i < len && input[i] === '"') raw += input[i++];
                } else {
                    raw += input[i++];
                }
            }

            if (raw.toUpperCase() === 'OR') {
                tokens.push({ type: 'OR' });
            } else if (raw.toUpperCase() === 'AND') {
                tokens.push({ type: 'AND' });
            } else {
                tokens.push({ type: 'TERM', value: raw, quoted: false });
            }
        }
        return tokens;
    }

    function parseTermNode(tok) {
        if (tok.type === 'REGEX') {
            try {
                return { type: 'REGEX', regex: new RegExp(tok.value, 'i'), raw: tok.value };
            } catch (_) {
                return { type: 'TEXT', field: 'any', value: tok.value.toLowerCase() };
            }
        }
        if (tok.quoted) {
            return { type: 'TEXT', field: 'any', value: tok.value.toLowerCase() };
        }

        const raw = tok.value;

        // Numeric filter: cost<=2, c:3, pow>=5, p=-1, s=3
        const numMatch = raw.match(/^([a-z]+)(<=|>=|!=|=|:|<|>)(-?\d+)$/i);
        if (numMatch) {
            const field = NUMERIC_FIELDS[numMatch[1].toLowerCase()];
            if (field) {
                const op = numMatch[2] === ':' ? '=' : numMatch[2];
                return { type: 'NUM', field, op, value: Number(numMatch[3]) };
            }
        }

        // Fielded filter: o:"on reveal", n:spider, is:vanilla, in:deck
        const fieldMatch = raw.match(/^([a-z]+):(.*)$/i);
        if (fieldMatch) {
            const key = fieldMatch[1].toLowerCase();
            let val = fieldMatch[2];
            if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
                val = val.slice(1, -1);
            }
            const lowVal = val.toLowerCase();

            if (TEXT_FIELDS[key]) {
                return { type: 'TEXT', field: TEXT_FIELDS[key], value: lowVal };
            }
            if (key === 'is' || key === 'in') {
                return { type: 'FLAG', key, value: lowVal };
            }
        }

        return { type: 'TEXT', field: 'any', value: raw.toLowerCase() };
    }

    function mergeSpacedNumericFilters(tokens) {
        const out = [];
        const opRe = /^(<=|>=|!=|=|:|<|>)$/;
        const numRe = /^-?\d+$/;
        for (let i = 0; i < tokens.length; i++) {
            const t0 = tokens[i];
            const t1 = tokens[i + 1];
            const t2 = tokens[i + 2];
            // Handle "c > 4" (3 tokens: field, op, number)
            if (t0 && t0.type === 'TERM' && !t0.quoted && NUMERIC_FIELDS[t0.value.toLowerCase()] &&
                t1 && t1.type === 'TERM' && !t1.quoted && opRe.test(t1.value) &&
                t2 && t2.type === 'TERM' && !t2.quoted && numRe.test(t2.value)) {
                out.push({ type: 'TERM', value: `${t0.value}${t1.value}${t2.value}`, quoted: false });
                i += 2;
                continue;
            }
            // Handle "c> 4" (2 tokens: field+op, number)
            if (t0 && t0.type === 'TERM' && !t0.quoted && /^([a-z]+)(<=|>=|!=|=|:|<|>)$/i.test(t0.value) &&
                t1 && t1.type === 'TERM' && !t1.quoted && numRe.test(t1.value)) {
                const m = t0.value.match(/^([a-z]+)(<=|>=|!=|=|:|<|>)$/i);
                if (NUMERIC_FIELDS[m[1].toLowerCase()]) {
                    out.push({ type: 'TERM', value: `${t0.value}${t1.value}`, quoted: false });
                    i += 1;
                    continue;
                }
            }
            // Handle "c >4" (2 tokens: field, op+number)
            if (t0 && t0.type === 'TERM' && !t0.quoted && NUMERIC_FIELDS[t0.value.toLowerCase()] &&
                t1 && t1.type === 'TERM' && !t1.quoted && /^(<=|>=|!=|=|:|<|>)(-?\d+)$/.test(t1.value)) {
                out.push({ type: 'TERM', value: `${t0.value}${t1.value}`, quoted: false });
                i += 1;
                continue;
            }
            out.push(t0);
        }
        return out;
    }

    function parseQuery(input) {
        const tokens = mergeSpacedNumericFilters(tokenize((input || '').trim()));
        if (tokens.length === 0) return null;
        let pos = 0;

        function peek() { return tokens[pos] || null; }
        function consume() { return tokens[pos++] || null; }

        function parseOr() {
            let left = parseAnd();
            while (peek() && peek().type === 'OR') {
                consume();
                const right = parseAnd();
                if (right) left = left ? { type: 'OR', left, right } : right;
            }
            return left;
        }

        function parseAnd() {
            let left = parseNot();
            while (peek() && peek().type !== 'RPAREN' && peek().type !== 'OR') {
                if (peek().type === 'AND') consume();
                const right = parseNot();
                if (!right) break;
                left = left ? { type: 'AND', left, right } : right;
            }
            return left;
        }

        function parseNot() {
            if (peek() && peek().type === 'NOT') {
                consume();
                const operand = parseNot();
                return operand ? { type: 'NOT', operand } : null;
            }
            return parsePrimary();
        }

        function parsePrimary() {
            const tok = peek();
            if (!tok) return null;
            if (tok.type === 'LPAREN') {
                consume();
                const expr = parseOr();
                if (peek() && peek().type === 'RPAREN') consume();
                return expr;
            }
            if (tok.type === 'TERM' || tok.type === 'REGEX') {
                consume();
                return parseTermNode(tok);
            }
            consume();
            return null;
        }

        return parseOr();
    }

    function isVanillaCard(card) {
        const desc = (card.description || '').trim();
        if (!desc) return true;
        // Vanilla cards (Misty Knight, Shocker, Abomination, Hulk, etc.) only have quoted flavor text
        return /^["“].*["”]$/.test(desc);
    }

    function isUnreleasedCard(card, nowMs = Date.now()) {
        if (!card || !card.releaseDate || card.releaseDate.startsWith('0001')) return false;
        const ts = Date.parse(card.releaseDate);
        return Number.isFinite(ts) && ts > nowMs;
    }

    function evalFlag(node, card, ctx) {
        const v = node.value;
        const desc = (card.description || '').toLowerCase();
        if (node.key === 'in' && v === 'deck') {
            return !!(ctx && ctx.deckSet && ctx.deckSet.has(card.cardDefId));
        }
        if (v === 'unreleased') return isUnreleasedCard(card);
        if (v === 'vanilla' || v === 'noability') return isVanillaCard(card);
        if (v === 'ongoing') return desc.includes('ongoing:');
        if (v === 'onreveal' || v === 'on-reveal') return desc.includes('on reveal:');
        if (v === 'activate') return desc.includes('activate:');
        if (v === 'endofturn' || v === 'end-of-turn') return desc.includes('end of turn:');
        if (v === 'even') return (card.cost ?? 0) % 2 === 0;
        if (v === 'odd') return Math.abs((card.cost ?? 0) % 2) === 1;
        return false;
    }

    function evaluateAST(node, card, ctx = null) {
        if (!node) return true;
        switch (node.type) {
            case 'AND': return evaluateAST(node.left, card, ctx) && evaluateAST(node.right, card, ctx);
            case 'OR': return evaluateAST(node.left, card, ctx) || evaluateAST(node.right, card, ctx);
            case 'NOT': return !evaluateAST(node.operand, card, ctx);
            case 'NUM': {
                const val = card[node.field];
                if (val === undefined || val === null || Number.isNaN(val)) return false;
                const t = node.value;
                if (node.op === '=') return val === t;
                if (node.op === '!=') return val !== t;
                if (node.op === '<') return val < t;
                if (node.op === '<=') return val <= t;
                if (node.op === '>') return val > t;
                if (node.op === '>=') return val >= t;
                return false;
            }
            case 'FLAG':
                return evalFlag(node, card, ctx);
            case 'REGEX':
                return node.regex.test(card.name || '') || node.regex.test(card.description || '');
            case 'TEXT': {
                const needle = node.value;
                if (!needle) return true;
                const name = (card.name || '').toLowerCase();
                const desc = (card.description || '').toLowerCase();
                if (node.field === 'name') return name.includes(needle);
                if (node.field === 'desc') return desc.includes(needle);
                return name.includes(needle) || desc.includes(needle);
            }
            default:
                return true;
        }
    }

    /**
     * Collects positive text/regex search terms from the AST for highlighting in card tooltips.
     */
    function extractHighlightTerms(node, out = []) {
        if (!node || node.type === 'NOT') return out;
        if (node.type === 'AND' || node.type === 'OR') {
            extractHighlightTerms(node.left, out);
            extractHighlightTerms(node.right, out);
        } else if (node.type === 'TEXT' && node.value && node.value.length >= 2) {
            out.push(node.value);
        } else if (node.type === 'FLAG') {
            const flagText = {
                ongoing: 'ongoing',
                onreveal: 'on reveal',
                'on-reveal': 'on reveal',
                activate: 'activate',
                endofturn: 'end of turn',
                'end-of-turn': 'end of turn'
            }[node.value];
            if (flagText) out.push(flagText);
        }
        return out;
    }

    const QueryParser = { parseQuery, evaluateAST, extractHighlightTerms, isVanillaCard, isUnreleasedCard };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = QueryParser;
    }
    if (root) {
        root.QueryParser = QueryParser;
    }
})(typeof window !== 'undefined' ? window : globalThis);
