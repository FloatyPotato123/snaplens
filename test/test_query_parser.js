'use strict';

const assert = require('assert');
const QueryParser = require('../src/query_parser.js');

const SAMPLE_CARDS = [
    { cardDefId: 'Wasp', name: 'Wasp', cost: 0, power: 1, series: 3, description: '"My secret power is that I get things done."', releaseDate: '0001-01-01T00:00:00' },
    { cardDefId: 'Quinjet', name: 'Quinjet', cost: 1, power: 2, series: 3, description: 'Ongoing: Cards that didn\'t start in your deck cost 1 less. (minimum 1)', releaseDate: '2022-10-18T00:00:00' },
    { cardDefId: 'Carnage', name: 'Carnage', cost: 2, power: 2, series: 1, description: 'On Reveal: Destroy your other cards here. +2 Power for each destroyed.', releaseDate: '0001-01-01T00:00:00' },
    { cardDefId: 'Hobgoblin', name: 'Hobgoblin', cost: 5, power: -8, series: 2, description: 'On Reveal: Switch sides.', releaseDate: '0001-01-01T00:00:00' },
    { cardDefId: 'SymbioteSpiderMan', name: 'Symbiote Spider-Man', cost: 4, power: 7, series: 5, description: 'Activate: Merge your lowest-Cost card here with this. Copy its text like it just revealed.', releaseDate: '2024-09-03T00:00:00' },
    { cardDefId: 'MarvelBoy', name: 'Marvel Boy', cost: 3, power: 2, series: 5, description: 'End of Turn: Give 3 of your 1-Cost cards +1 Power.', releaseDate: '2024-08-06T00:00:00' },
    { cardDefId: 'FutureCard', name: 'Thor Doomsday', cost: 6, power: 12, series: 5, description: 'On Reveal: Add Mjolnir to your hand.', releaseDate: '2099-01-01T00:00:00' }
];

function matchIds(query, ctx = null) {
    const ast = QueryParser.parseQuery(query);
    return SAMPLE_CARDS.filter(c => QueryParser.evaluateAST(ast, c, ctx)).map(c => c.cardDefId);
}

// 1. Plain words, phrases, and field scoping
assert.deepStrictEqual(matchIds('quinjet'), ['Quinjet']);
assert.deepStrictEqual(matchIds('"switch sides"'), ['Hobgoblin']);
assert.deepStrictEqual(matchIds('o:"1-cost"'), ['MarvelBoy']);
assert.deepStrictEqual(matchIds('n:spider'), ['SymbioteSpiderMan']);

// 2. Numeric operators (compact and spaced, including negative values)
assert.deepStrictEqual(matchIds('c<=1'), ['Wasp', 'Quinjet']);
assert.deepStrictEqual(matchIds('c <= 1'), ['Wasp', 'Quinjet']);
assert.deepStrictEqual(matchIds('cost > 4'), ['Hobgoblin', 'FutureCard']);
assert.deepStrictEqual(matchIds('p<0'), ['Hobgoblin']);
assert.deepStrictEqual(matchIds('pow >= 7'), ['SymbioteSpiderMan', 'FutureCard']);
assert.deepStrictEqual(matchIds('s=5'), ['SymbioteSpiderMan', 'MarvelBoy', 'FutureCard']);
assert.deepStrictEqual(matchIds('series != 5 c<=2'), ['Wasp', 'Quinjet', 'Carnage']);

// 3. Ability & status flags
assert.deepStrictEqual(matchIds('is:vanilla'), ['Wasp']);
assert.deepStrictEqual(matchIds('is:ongoing'), ['Quinjet']);
assert.deepStrictEqual(matchIds('is:onreveal'), ['Carnage', 'Hobgoblin', 'FutureCard']);
assert.deepStrictEqual(matchIds('is:activate'), ['SymbioteSpiderMan']);
assert.deepStrictEqual(matchIds('is:endofturn'), ['MarvelBoy']);
assert.deepStrictEqual(matchIds('is:unreleased'), ['FutureCard']);
assert.strictEqual(QueryParser.isUnreleasedCard(SAMPLE_CARDS[0]), false);
assert.strictEqual(QueryParser.isUnreleasedCard(SAMPLE_CARDS[6]), true);

// 4. Deck membership + negation
const ctx = { deckSet: new Set(['Wasp', 'Quinjet']) };
assert.deepStrictEqual(matchIds('in:deck', ctx), ['Wasp', 'Quinjet']);
assert.deepStrictEqual(matchIds('-in:deck c<=2', ctx), ['Carnage']);

// 5. Boolean logic (OR, grouping, negation) & regex
assert.deepStrictEqual(matchIds('(c=0 OR c=1) -is:vanilla'), ['Quinjet']);
assert.deepStrictEqual(matchIds('/\\+\\d+ power/'), ['Carnage', 'MarvelBoy']);

// 6. Highlight term extraction (excludes negated terms)
const ast = QueryParser.parseQuery('destroy -hobgoblin o:"on reveal"');
const terms = QueryParser.extractHighlightTerms(ast);
assert.deepStrictEqual(terms, ['destroy', 'on reveal']);

console.log('✓ test_query_parser.js: all assertions passed');
