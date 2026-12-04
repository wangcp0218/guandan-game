import assert from 'node:assert/strict';
import test from 'node:test';
import { Card, Rank, Suit } from '../../../shared/types';
import { selectReturnTributeCard } from './rules';

function cards(specs: Array<[Suit, Rank]>): Card[] {
  return specs.map(([suit, rank], index) => ({ id: index + 1, suit, rank }));
}

test('the automatic return tribute keeps a straight intact', () => {
  const hand = cards([
    [Suit.Spade, Rank.Three], [Suit.Spade, Rank.Four], [Suit.Spade, Rank.Five],
    [Suit.Spade, Rank.Six], [Suit.Spade, Rank.Seven],
    [Suit.Heart, Rank.Nine], [Suit.Club, Rank.Nine],
    [Suit.Spade, Rank.Ace],
  ]);
  // Returning the 3 would destroy the 3-7 straight: prefer breaking the pair.
  const returned = selectReturnTributeCard(hand, Rank.Two)!;
  assert.equal(returned.rank, Rank.Nine);
  // A card whose removal still leaves a straight does not count as breaking:
  // with 3-8 available, returning the 3 keeps the 4-8 run.
  const extended = cards([
    [Suit.Spade, Rank.Three], [Suit.Spade, Rank.Four], [Suit.Spade, Rank.Five],
    [Suit.Spade, Rank.Six], [Suit.Spade, Rank.Seven],
    [Suit.Heart, Rank.Eight], [Suit.Club, Rank.Eight],
    [Suit.Spade, Rank.Ace],
  ]);
  assert.equal(selectReturnTributeCard(extended, Rank.Two)!.rank, Rank.Three);
  // Without any straight to protect, the smallest singleton returns as before.
  const scattered = cards([
    [Suit.Spade, Rank.Three], [Suit.Heart, Rank.Five], [Suit.Club, Rank.Seven],
    [Suit.Diamond, Rank.Nine], [Suit.Spade, Rank.Ace],
  ]);
  assert.equal(selectReturnTributeCard(scattered, Rank.Two)!.rank, Rank.Three);
});
