import { Card, CardPattern, PatternType, Rank, Suit } from '../../../shared/types';
import { effectiveRank } from './card';
import { generateLegalPlays } from './ai';

/** Extra cost of leaving a card as an isolated single, ON TOP of the base group
 * cost. Control singles (jokers, level, wildcard level-heart, Ace) add little;
 * dead singles (3-10) add a lot, the lower the rank the worse. */
function singlePenalty(card: Card, level: number): number {
  const rank = card.rank;
  const isWildcardLevel = rank === level && card.suit === Suit.Heart;
  const isControl = rank >= Rank.SmallJoker || rank === level || rank === Rank.Ace || isWildcardLevel;
  if (isControl) return 15;
  if (rank >= Rank.Jack) return 70;
  return 90 + (Rank.Ten - rank) * 8;
}

const BASE_GROUP_COST = 100;

/** A full house is ranked by its triple alone, so the pair's strength is dead
 * weight: a kicker of kings buys nothing over a kicker of fives. Among otherwise
 * equal arrangements, hand each triple the weakest spare pair and leave strong
 * pairs playable on their own. The unit is far below any whole cost point, so
 * it only breaks exact ties — it can never trade away a group or a better single. */
function kickerPenalty(pattern: CardPattern, level: number): number {
  if (pattern.type !== PatternType.TriplePair) return 0;
  let index = 0;
  for (const card of pattern.cards) {
    if (card.rank === pattern.rank) continue;
    const er = effectiveRank(card.rank, level);
    // 2..A → 0..12, level card → 13, small joker → 14, big joker → 15.
    index = Math.max(index, er >= 99 ? er - 86 : er - 2);
  }
  return index * 0.01;
}

/** Per-group cost. Every group carries the base cost so minimising the sum
 * keeps the number of groups (手数) primary; singles add a penalty (dead ones a
 * lot), bombs/flush get a bonus so strong controls are preserved/formed. */
function groupCost(pattern: CardPattern, level: number): number {
  if (pattern.type === PatternType.KingBomb) return -220;
  if (pattern.type === PatternType.FlushStraight) return -320;
  if (pattern.type.startsWith('bomb')) return 20;
  if (pattern.type === PatternType.Single) return BASE_GROUP_COST + singlePenalty(pattern.cards[0], level);
  return BASE_GROUP_COST + kickerPenalty(pattern, level);
}

type Candidate = { mask: number; pattern: CardPattern; cost: number; share: number };
type Partition = { cost: number; groups: Candidate[] };

const SEARCH_MS = 120;
// Time is the real guard; this only caps the search if the clock ever stalls.
const MAX_NODES = 5_000_000;

/** Bounded exact-cover search over legal physical groups, with a complete
 * greedy partition as the fallback. No card can be duplicated or omitted. */
export function arrangeHand(hand: Card[], level: number): CardPattern[] {
  if (!hand.length) return [];
  // A tribute recipient holds 28 cards until they return one.
  if (hand.length > 28) throw new Error('Hand exceeds 28 cards');
  // Canonical order: the search branches by position, so the arrangement of a
  // hand must not depend on the order its cards happen to be stored in.
  const cards = [...hand].sort((a, b) => a.rank - b.rank
    || (a.suit < b.suit ? -1 : a.suit > b.suit ? 1 : 0) || a.id - b.id);
  const positions = new Map(cards.map((card, i) => [card.id, i]));
  const naturalBombs = [...new Set(cards.filter(card => card.rank <= 14).map(card => card.rank))]
    .map(rank => cards.filter(card => card.rank === rank))
    .filter(group => group.length >= 4)
    .map(group => group.reduce((mask, card) => mask | (1 << positions.get(card.id)!), 0));
  const unique = new Map<number, Candidate>();
  for (const pattern of generateLegalPlays(cards, level)) {
    const mask = pattern.cards.reduce((bits, card) => bits | (1 << positions.get(card.id)!), 0);
    const splitPenalty = naturalBombs.reduce((total, bomb) =>
      total + ((mask & bomb) !== 0 && (mask & bomb) !== bomb ? 180 : 0), 0);
    const cost = groupCost(pattern, level) + splitPenalty;
    const previous = unique.get(mask);
    if (!previous || cost < previous.cost) {
      unique.set(mask, { mask, pattern, cost, share: cost / pattern.length });
    }
  }
  const candidates = [...unique.values()].sort((a, b) =>
    a.share - b.share
    || b.pattern.length - a.pattern.length || a.pattern.rank - b.pattern.rank || a.mask - b.mask);
  const size = cards.length;
  const byBit = cards.map((_, i) => candidates.filter(group => group.mask & (1 << i)));
  // Branch on the card with the fewest legal groups first (Algorithm X's
  // most-constrained-column rule). Branching on an arbitrary card instead made
  // the tree 25x larger on some orders of the same hand and blew the budget.
  const branchOrder = cards.map((_, i) => i)
    .sort((a, b) => byBit[a].length - byBit[b].length || a - b);
  const greedy = (remaining: number): Partition => {
    const groups: Candidate[] = [];
    let cost = 0;
    for (const group of candidates) {
      if ((remaining & group.mask) !== group.mask) continue;
      remaining ^= group.mask;
      groups.push(group);
      cost += group.cost;
      if (!remaining) break;
    }
    return { cost, groups };
  };
  // Lower bound on covering a set. Cheap tier: with no bomb/flush available every
  // group costs at least BASE_GROUP_COST and covers at most six cards. Exact
  // tier: each card's cheapest possible share of its group's cost (cost/length),
  // summed — admissible because a card's real share is always one of those.
  const specialMasks = candidates.filter(group => group.cost < BASE_GROUP_COST).map(group => group.mask);
  const bounds = new Map<number, number>([[0, 0]]);
  const lowerBound = (mask: number): number => {
    const cached = bounds.get(mask);
    if (cached !== undefined) return cached;
    let bound = Math.ceil(popcount(mask) / 6) * BASE_GROUP_COST;
    if (specialMasks.some(special => (mask & special) === special)) {
      bound = 0;
      for (let i = 0; i < size; i++) {
        if (!(mask & (1 << i))) continue;
        for (const group of byBit[i]) {
          if ((mask & group.mask) === group.mask) { bound += group.share; break; }
        }
      }
    }
    bounds.set(mask, bound);
    return bound;
  };
  const deadline = performance.now() + SEARCH_MS;
  let nodes = 0;
  // Memo holds proven bounds per card set: nothing cheaper than `lower` exists,
  // and `groups` is the best partition found (cost `upper`), if any.
  const memo = new Map<number, { lower: number; upper: number; groups: Candidate[] | null }>(
    [[0, { lower: 0, upper: 0, groups: [] }]]);
  // Cheapest partition of `mask` costing less than `limit`, or null if none.
  const solve = (mask: number, limit: number): Partition | null => {
    let entry = memo.get(mask);
    if (entry) {
      if (entry.upper < limit) return { cost: entry.upper, groups: entry.groups! };
      if (entry.lower >= limit) return null;
    } else {
      entry = { lower: lowerBound(mask), upper: Infinity, groups: null };
      memo.set(mask, entry);
      if (entry.lower >= limit) return null;
    }
    let first = -1;
    for (const i of branchOrder) {
      if (mask & (1 << i)) { first = i; break; }
    }
    let best: Partition | null = null;
    let bestCost = limit;
    let complete = true;
    for (const group of byBit[first]) {
      if ((mask & group.mask) !== group.mask) continue;
      if (++nodes > MAX_NODES || performance.now() >= deadline) { complete = false; break; }
      const restMask = mask ^ group.mask;
      if (group.cost + lowerBound(restMask) >= bestCost) continue;
      const rest = solve(restMask, bestCost - group.cost);
      if (rest) {
        best = { cost: group.cost + rest.cost, groups: [group, ...rest.groups] };
        bestCost = best.cost;
      }
    }
    if (!complete) {
      // Out of budget: degrade to a whole-set answer so the caller still gets a
      // complete hand, but remember that this set was not exhaustively searched.
      const fallback = greedy(mask);
      if (fallback.cost < bestCost) { best = fallback; bestCost = fallback.cost; }
    } else {
      entry.lower = bestCost;
    }
    if (best && best.cost < entry.upper) { entry.upper = best.cost; entry.groups = best.groups; }
    return best;
  };
  const full = 2 ** size - 1;
  // Seed the search with the greedy partition: every branch must beat it.
  const seed = greedy(full);
  return (solve(full, seed.cost) ?? seed).groups
    .sort((a, b) => a.cost - b.cost || b.pattern.length - a.pattern.length || b.pattern.rank - a.pattern.rank)
    .map(group => group.pattern);
}

function popcount(mask: number): number {
  let count = 0;
  while (mask) { mask &= mask - 1; count++; }
  return count;
}
