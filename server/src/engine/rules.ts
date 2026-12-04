import { Card, Rank, Suit } from '../../../shared/types';
import { effectiveRank } from './card';

export function getLevelDelta(partnerRank: number): number {
  if (partnerRank === 2) return 3;
  if (partnerRank === 3) return 2;
  return 1;
}

export function canResistTribute(hand: Card[]): boolean {
  const bigJokers = hand.filter(c => c.rank === Rank.BigJoker).length;
  return bigJokers >= 2;
}

export function selectTributeCard(hand: Card[], currentLevel: number): Card | null {
  const eligible = hand.filter(card => !(card.rank === currentLevel && card.suit === Suit.Heart));
  if (eligible.length === 0) return null;
  return eligible.reduce((highest, card) =>
    effectiveRank(card.rank, currentLevel) > effectiveRank(highest.rank, currentLevel) ? card : highest
  );
}

/** Longest natural straight run in the hand, by the game's straight window
 * (3..A runs plus the A-2-3-4-5 special). Jokers and the heart wildcard are
 * never straight members; suit-agnostic, so it never overstates damage. */
function longestStraightRun(hand: Card[], currentLevel: number): number {
  const ranks = new Set<number>();
  for (const card of hand) {
    if (card.rank === Rank.SmallJoker || card.rank === Rank.BigJoker) continue;
    if (card.rank === currentLevel && card.suit === Suit.Heart) continue;
    ranks.add(card.rank);
  }
  let best = 0;
  for (const start of ranks) {
    let length = 0;
    while (ranks.has(start + length)) length++;
    best = Math.max(best, length);
  }
  if (ranks.has(Rank.Ace)
    && [Rank.Two, Rank.Three, Rank.Four, Rank.Five].every(rank => ranks.has(rank))) {
    best = Math.max(best, 5);
  }
  return best;
}

export function selectReturnTributeCard(hand: Card[], currentLevel: number): Card | null {
  const eligible = hand.filter(card => isValidReturnTributeCard(card, currentLevel));
  if (eligible.length === 0) return null;

  // Prefer a low singleton so automatic returns do not needlessly split a pair
  // or bomb — and do not break a straight either: returning the edge card of
  // a 3-4-5-6-7 run destroys 5 cards' worth of structure for one tribute.
  const rankCounts = new Map<Rank, number>();
  for (const card of hand) rankCounts.set(card.rank, (rankCounts.get(card.rank) || 0) + 1);
  const runWith = longestStraightRun(hand, currentLevel);
  const breaksStraight = (card: Card) => runWith >= 5
    && longestStraightRun(hand.filter(item => item.id !== card.id), currentLevel) < 5;
  return eligible.reduce((best, card) => {
    const score = (candidate: Card) => [
      Number(breaksStraight(candidate)),
      Number((rankCounts.get(candidate.rank) || 0) > 1),
      effectiveRank(candidate.rank, currentLevel),
    ];
    const a = score(best), b = score(card);
    return b[0] !== a[0] ? (b[0] < a[0] ? card : best)
      : b[1] !== a[1] ? (b[1] < a[1] ? card : best)
      : b[2] < a[2] ? card : best;
  });
}

export function isValidReturnTributeCard(card: Card, currentLevel: number): boolean {
  return card.rank <= Rank.Ten;
}

export function getNextLevel(currentLevel: number, partnerRank: number): number {
  const delta = getLevelDelta(partnerRank);
  return Math.min(currentLevel + delta, Rank.Ace);
}

export enum Team {
  TeamA = 0,
  TeamB = 1,
}

export function getTeam(seatIndex: number): Team {
  return seatIndex % 2 === 0 ? Team.TeamA : Team.TeamB;
}
