#!/usr/bin/env node
/*
 * Compare two `arrangeHand` implementations on random 27-card hands.
 *
 * Usage:
 *   node scripts/arrange-eval.cjs [--hands 200] [--seed 20261202] [--baseline <path-to-arrangeHand.js>]
 *
 * --baseline points at another compiled arrangeHand module (placed inside the
 * engine dir so its relative require('./ai') resolves). Metrics are averaged
 * per hand: turns (手数), dead singles (废单), control singles, bomb groups,
 * flush straights, natural bombs split.
 */
const path = require('node:path');
const fs = require('node:fs');

const root = path.resolve(__dirname, '..');
const engineDir = path.join(root, 'server/dist/server/src/engine');
const newArrange = require(path.join(engineDir, 'arrangeHand.js')).arrangeHand;
const cardMod = require(path.join(engineDir, 'card.js'));
const ev = require(path.join(engineDir, 'aiEvaluation.js'));

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const hands = Number(arg('hands', '200'));
const seedBase = Number(arg('seed', '20261202'));
const baselinePath = arg('baseline', '');
let baseline = null;
if (baselinePath) {
  if (!fs.existsSync(baselinePath)) { console.error('baseline not found: ' + baselinePath); process.exit(2); }
  baseline = require(path.resolve(baselinePath)).arrangeHand;
}

const deck = cardMod.createDeck();
function shuffle(rand) {
  const a = [...deck];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function isControlSingle(c, level) {
  const isWild = c.rank === level && c.suit === 'H';
  return c.rank >= 15 || c.rank === level || c.rank === 14 || isWild;
}
function metrics(hand, level, groups) {
  let turns = groups.length, dead = 0, control = 0, bombs = 0, flush = 0;
  for (const g of groups) {
    if (g.type === 'flush_straight') flush++;
    if (g.type === 'king_bomb' || g.type.startsWith('bomb')) bombs++;
    if (g.type === 'single') { if (isControlSingle(g.cards[0], level)) control++; else dead++; }
  }
  // natural bombs (rank>=4) that were not kept whole in a single group
  let splitBombs = 0;
  const counts = new Map();
  for (const c of hand) if (c.rank <= 14) counts.set(c.rank, (counts.get(c.rank) || 0) + 1);
  for (const [rank, n] of counts) {
    if (n < 4) continue;
    const ids = hand.filter(c => c.rank === rank).map(c => c.id);
    const whole = groups.some(g => { const s = new Set(g.cards.map(x => x.id)); return ids.every(id => s.has(id)); });
    if (!whole) splitBombs++;
  }
  // legality / preservation guard
  const flat = groups.flatMap(g => g.cards.map(c => c.id)).sort((a, b) => a - b);
  const orig = hand.map(c => c.id).sort((a, b) => a - b);
  const valid = flat.length === orig.length && flat.every((v, i) => v === orig[i]);
  return { turns, dead, control, bombs, flush, splitBombs, valid };
}
function run(arrangeFn, hand, level) {
  return metrics(hand, level, arrangeFn(hand, level));
}
const keys = ['turns', 'dead', 'control', 'bombs', 'flush', 'splitBombs'];
const agg = { base: Object.fromEntries(keys.map(k => [k, 0])), neu: Object.fromEntries(keys.map(k => [k, 0])), invalid: { base: 0, neu: 0 } };
for (let i = 0; i < hands; i++) {
  const seed = seedBase + i;
  const rand = ev.seededRandom(seed);
  const hand = shuffle(rand).slice(0, 27);
  const level = 2 + ((seed * 7) % 13);
  if (baseline) {
    const b = run(baseline, hand, level);
    if (!b.valid) agg.invalid.base++;
    for (const k of keys) agg.base[k] += b[k];
  }
  const n = run(newArrange, hand, level);
  if (!n.valid) agg.invalid.neu++;
  for (const k of keys) agg.neu[k] += n[k];
}
function row(k) {
  const b = baseline ? (agg.base[k] / hands).toFixed(2) : '-';
  return `${k.padEnd(12)} base=${String(b).padStart(7)}   new=${(agg.neu[k] / hands).toFixed(2).padStart(7)}`;
}
console.log(`\nhands=${hands} seed=${seedBase} baseline=${baseline ? path.basename(baselinePath) : 'none'}`);
for (const k of keys) console.log(row(k));
console.log(`invalid: base=${agg.invalid.base} new=${agg.invalid.neu}`);
