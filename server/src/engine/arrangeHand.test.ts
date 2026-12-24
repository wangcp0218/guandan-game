import assert from 'node:assert/strict';
import test from 'node:test';
import { Card, GamePhase, PatternType, Suit } from '../../../shared/types';
import { arrangeHand } from './arrangeHand';
import { createDeck } from './card';
import { declarePatterns } from './patterns';
import { GameRoom } from '../services/GameRoom';

function verify(hand: Card[], level: number) {
  const before = JSON.stringify(hand);
  const groups = arrangeHand(hand, level);
  assert.equal(JSON.stringify(hand), before);
  assert.deepEqual(groups.flatMap(group => group.cards.map(card => card.id)).sort((a, b) => a - b),
    hand.map(card => card.id).sort((a, b) => a - b));
  for (const group of groups) {
    assert.ok(declarePatterns(group.cards, level).some(pattern => pattern.type === group.type && pattern.rank === group.rank),
      `${group.type}:${group.rank} must be legal`);
  }
  return groups;
}

test('arrangement finds two full houses and preserves every physical card', () => {
  const deck = createDeck();
  const hand = [[3, 3], [4, 2], [5, 3], [6, 2]].flatMap(([rank, count]) => deck.filter(c => c.rank === rank).slice(0, count));
  const groups = verify(hand, 2);
  assert.equal(groups.length, 2);
  assert.ok(groups.every(group => group.type === PatternType.TriplePair));
});

test('reference hand keeps both natural bombs; a wildcard flush straight is used when it costs no bomb', () => {
  const deck = createDeck();
  const build = (fifthOfFive: Suit | null) => {
    const used = new Set<number>();
    const take = (rank: number, suit: Suit) => {
      const card = deck.find(c => c.rank === rank && c.suit === suit && !used.has(c.id))!;
      assert.ok(card);
      used.add(card.id);
      return card;
    };
    return [take(15, Suit.Spade), take(6, Suit.Heart), take(6, Suit.Club), take(6, Suit.Diamond),
      take(14, Suit.Spade), take(14, Suit.Club), take(12, Suit.Heart),
      ...[11, 10, 9, 8].map(rank => take(rank, Suit.Spade)),
      take(9, Suit.Club), take(9, Suit.Club), take(8, Suit.Spade), take(7, Suit.Heart),
      take(5, Suit.Heart), fifthOfFive ? take(5, fifthOfFive) : take(13, Suit.Diamond),
      take(5, Suit.Spade), take(5, Suit.Spade), take(4, Suit.Club),
      take(3, Suit.Diamond), take(3, Suit.Club), take(3, Suit.Heart), take(3, Suit.Heart),
      take(2, Suit.Spade), take(2, Suit.Club), take(2, Suit.Club)];
  };
  // With four fives, the flush straight 8♠9♠10♠J♠+6♥ can only be bought by
  // breaking the 5 bomb (a straight plus a triple). Two intact bombs are the
  // cheaper hand, and the arrangement must find it within the search budget.
  const intact = verify(build(Suit.Heart), 6);
  assert.ok(intact.some(group => group.type === PatternType.Bomb4 && group.rank === 3));
  assert.ok(intact.some(group => group.type === PatternType.Bomb4 && group.rank === 5));
  assert.ok(!intact.some(group => group.type === PatternType.FlushStraight));
  // Without a 5 bomb to protect, the wildcard flush straight is the better group.
  const flush = verify(build(null), 6);
  assert.ok(flush.some(group => group.type === PatternType.FlushStraight));
  assert.ok(flush.some(group => group.type === PatternType.Bomb4 && group.rank === 3));
});

test('a hand with three triples and three spare pairs becomes three full houses on any card order', () => {
  // Player report: the arrangement attached the kings and the jokers to the
  // sixes and the twos while the queens and eights stood as pairs and the
  // diamond king was left as a single — ten groups. The search had hit its
  // node cap and fallen back to a greedy partition; whether that happened
  // depended on the order the cards were stored in.
  const deck = createDeck();
  const used = new Set<number>();
  const take = (rank: number, suit: Suit) => {
    const card = deck.find(c => c.rank === rank && c.suit === suit && !used.has(c.id))!;
    used.add(card.id);
    return card;
  };
  const hand = [take(13, Suit.Diamond),
    ...[Suit.Club, Suit.Club, Suit.Heart, Suit.Heart, Suit.Spade].map(suit => take(9, suit)),
    ...[Suit.Diamond, Suit.Diamond, Suit.Club, Suit.Spade].map(suit => take(11, suit)),
    take(13, Suit.Club), take(13, Suit.Club), take(6, Suit.Diamond), take(6, Suit.Club), take(6, Suit.Spade),
    take(15, Suit.Spade), take(15, Suit.Spade), take(2, Suit.Club), take(2, Suit.Heart), take(2, Suit.Spade),
    take(12, Suit.Diamond), take(12, Suit.Heart), take(8, Suit.Club), take(8, Suit.Spade),
    take(14, Suit.Heart), take(10, Suit.Diamond), take(5, Suit.Diamond)];
  const key = (groups: ReturnType<typeof arrangeHand>) => groups
    .map(group => `${group.type}:${group.cards.map(card => card.id).sort((a, b) => a - b).join(',')}`)
    .sort().join('|');
  const groups = verify(hand, 10);
  assert.equal(groups.length, 8, 'two bombs, three full houses, three singles');
  assert.ok(groups.some(group => group.type === PatternType.Bomb5));
  assert.ok(groups.some(group => group.type === PatternType.Bomb4));
  assert.equal(groups.filter(group => group.type === PatternType.TriplePair).length, 3);
  assert.ok(!groups.some(group => group.type === PatternType.Pair), 'no spare pair is left on its own');
  assert.deepEqual(groups.filter(group => group.type === PatternType.Single)
    .map(group => group.cards[0].rank).sort((a, b) => a - b), [5, 10, 14]);
  let seed = 1058;
  for (let sample = 0; sample < 12; sample++) {
    const shuffled = [...hand];
    for (let i = shuffled.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    assert.equal(key(arrangeHand(shuffled, 10)), key(groups), `shuffle ${sample} must arrange identically`);
  }
});

test('full houses take the weakest spare pairs and leave strong pairs playable', () => {
  const deck = createDeck();
  const pick = (rank: number, count: number) => deck.filter(card => card.rank === rank).slice(0, count);
  const hand = [...pick(9, 3), ...pick(3, 3), ...pick(13, 2), ...pick(8, 2), ...pick(5, 2),
    deck.find(card => card.rank === 2 && card.suit === Suit.Club)!, deck.find(card => card.rank === 7 && card.suit === Suit.Club)!];
  const groups = verify(hand, 4);
  const pairs = groups.filter(group => group.type === PatternType.Pair);
  const fullHouses = groups.filter(group => group.type === PatternType.TriplePair);
  assert.equal(fullHouses.length, 2, 'both triples pick up a spare pair');
  assert.equal(pairs.length, 1, 'one pair has to stand on its own');
  assert.equal(pairs[0].rank, 13, 'and it is the strongest one, not the fives or eights');
  const kickers = fullHouses.map(group => group.cards.filter(card => card.rank !== group.rank).map(card => card.rank));
  assert.deepEqual(kickers.flat().sort((a, b) => a - b), [5, 5, 8, 8]);

  // A pair of jokers is the strongest pair there is; as a kicker it is wasted.
  const jokers = [...pick(9, 3), ...pick(15, 2), ...pick(5, 2),
    deck.find(card => card.rank === 2 && card.suit === Suit.Club)!, deck.find(card => card.rank === 7 && card.suit === Suit.Club)!];
  const withJokers = verify(jokers, 4);
  const jokerPair = withJokers.find(group => group.type === PatternType.Pair && group.rank === 15);
  assert.ok(jokerPair, 'the jokers stay a pair');
  const fullHouse = withJokers.find(group => group.type === PatternType.TriplePair)!;
  assert.deepEqual(fullHouse.cards.filter(card => card.rank !== 9).map(card => card.rank), [5, 5]);
});

test('arrangement handles empty hands, jokers, A-low runs and duplicate suits', () => {
  assert.deepEqual(arrangeHand([], 2), []);
  const deck = createDeck();
  verify(deck.filter(c => c.rank >= 15), 2);
  verify([14, 2, 3, 4, 5].map(rank => deck.find(c => c.rank === rank && c.suit === Suit.Club)!), 8);
  let seed = 817;
  for (let sample = 0; sample < 8; sample++) {
    const shuffled = [...deck];
    for (let i = shuffled.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    verify(shuffled.slice(0, 27), sample + 2);
  }
});

test('only seated players can arrange their own hand without changing turn state', () => {
  const room = new GameRoom('arrange-test', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `P${i}`, 2, null);
  try {
    assert.equal(room.getArrangedHand('p0'), null);
    room.startGame();
    assert.equal(room.getArrangedHand('spectator'), null);
    const snapshot = JSON.stringify(room.state);
    const timer = room.turnTimer;
    assert.ok(room.getArrangedHand('p1')!.length);
    assert.equal(JSON.stringify(room.state), snapshot);
    assert.equal(room.turnTimer, timer);
    room.state!.phase = GamePhase.RoundEnd;
    assert.equal(room.getArrangedHand('p0'), null);
  } finally { room.clearPlayers(); }
});
