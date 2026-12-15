import { Card, CardPattern, PatternType, Rank, Suit } from '../../../shared/types';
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

/** Per-group cost. Every group carries the base cost so minimising the sum
 * keeps the number of groups (手数) primary; singles add a penalty (dead ones a
 * lot), bombs/flush get a bonus so strong controls are preserved/formed. */
function groupCost(pattern: CardPattern, level: number): number {
  if (pattern.type === PatternType.KingBomb) return -220;
  if (pattern.type === PatternType.FlushStraight) return -320;
  if (pattern.type.startsWith('bomb')) return 20;
  if (pattern.type === PatternType.Single) return BASE_GROUP_COST + singlePenalty(pattern.cards[0], level);
  return BASE_GROUP_COST;
}

/** Bounded exact-cover search over legal physical groups, with a complete
 * greedy partition as the fallback. No card can be duplicated or omitted. */
export function arrangeHand(hand: Card[], level: number): CardPattern[] {
  if (!hand.length) return [];
  // A tribute recipient holds 28 cards until they return one.
  if (hand.length > 28) throw new Error('Hand exceeds 28 cards');
  const positions = new Map(hand.map((card, i) => [card.id, i]));
  const naturalBombs = [...new Set(hand.filter(card => card.rank <= 14).map(card => card.rank))]
    .map(rank => hand.filter(card => card.rank === rank))
    .filter(cards => cards.length >= 4)
    .map(cards => cards.reduce((mask, card) => mask | (1 << positions.get(card.id)!), 0));
  const unique = new Map<number, { mask: number; pattern: CardPattern; cost: number }>();
  for (const pattern of generateLegalPlays(hand, level)) {
    const mask = pattern.cards.reduce((bits, card) => bits | (1 << positions.get(card.id)!), 0);
    const splitPenalty = naturalBombs.reduce((total, bomb) =>
      total + ((mask & bomb) !== 0 && (mask & bomb) !== bomb ? 180 : 0), 0);
    const cost = groupCost(pattern, level) + splitPenalty;
    const previous = unique.get(mask);
    if (!previous || cost < previous.cost) unique.set(mask, { mask, pattern, cost });
  }
  const candidates = [...unique.values()].sort((a, b) =>
    a.cost / a.pattern.length - b.cost / b.pattern.length
    || b.pattern.length - a.pattern.length || a.pattern.rank - b.pattern.rank || a.mask - b.mask);
  const byBit = hand.map((_, i) => candidates.filter(group => group.mask & (1 << i)));
  type Partition = { cost: number; groups: typeof candidates };
  const greedy = (remaining: number): Partition => {
    const groups: typeof candidates = [];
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
  const memo = new Map<number, Partition>([[0, { cost: 0, groups: [] }]]);
  const deadline = performance.now() + 120;
  let nodes = 0;
  const solve = (mask: number): Partition => {
    const cached = memo.get(mask);
    if (cached) return cached;
    let best = greedy(mask);
    if (++nodes > 12000 || performance.now() >= deadline) return best;
    const first = 31 - Math.clz32(mask & -mask);
    for (const group of byBit[first]) {
      if (performance.now() >= deadline || nodes > 12000) break;
      if ((mask & group.mask) !== group.mask) continue;
      const rest = solve(mask ^ group.mask);
      if (group.cost + rest.cost < best.cost) {
        best = { cost: group.cost + rest.cost, groups: [group, ...rest.groups] };
      }
    }
    memo.set(mask, best);
    return best;
  };
  return solve(2 ** hand.length - 1).groups
    .sort((a, b) => a.cost - b.cost || b.pattern.length - a.pattern.length || b.pattern.rank - a.pattern.rank)
    .map(group => group.pattern);
}
