import assert from 'node:assert/strict';
import test from 'node:test';
import { GameRoom } from '../services/GameRoom';
import { createDeck } from './card';
import { identifyPattern } from './patterns';
import { GamePhase, Rank, Suit } from '../../../shared/types';

function setup() {
  const room = new GameRoom('timeout-test', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `P${i}`, 2, { emit() {} });
  room.startGame();
  room.state!.currentPlayerIndex = 0;
  return room;
}

test('30-second opening timeout plays one smallest card and arms the next turn', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const room = setup();
  try {
    const deck = createDeck();
    const hand = [3, 4, 5].map(rank => deck.find(card => card.rank === rank && card.suit === Suit.Spade)!);
    room.hands.set('p0', [...hand]);
    t.mock.timers.tick(29_999);
    assert.equal(room.state!.currentPlayerIndex, 0);
    t.mock.timers.tick(1);
    assert.equal(room.state!.currentPlayerIndex, 1);
    assert.deepEqual(room.state!.lastPlay!.cards.map(card => card.id), [hand[0].id]);
    assert.equal(room.getHand('p0').length, 2);
    assert.equal(room.state!.actionDeadline, Date.now() + 30_000);
    assert.ok(room.turnTimer);
    t.mock.timers.tick(30_000);
    assert.equal(room.state!.currentPlayerIndex, 2);
    assert.equal(room.state!.passCount, 1);
  } finally { room.clearPlayers(); }
});

test('return tribute waits 30 seconds and allows arranging the 28-card hand', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const room = setup();
  try {
    clearTimeout(room.turnTimer!);
    room.turnTimer = null;
    const deck = createDeck();
    const tribute = deck.find(card => card.rank === Rank.Ace)!;
    room.hands.set('p0', deck.filter(card => card.id !== tribute.id).slice(0, 27));
    room.hands.set('p3', [tribute]);
    const rankings = room.players.map((player, index) => ({ playerId: player.id, rank: index + 1 }));
    const internal = room as unknown as { startTributePhase(previousRankings: typeof rankings): void };
    internal.startTributePhase(rankings);

    assert.equal(room.state!.phase, GamePhase.ReturnTribute);
    assert.equal(room.state!.actionDeadline, Date.now() + 30_000);
    const hand = room.getHand('p0');
    assert.equal(hand.length, 28);
    assert.ok(hand.some(card => card.id === tribute.id));
    const groups = room.getArrangedHand('p0');
    assert.ok(groups);
    assert.deepEqual(groups.flatMap(group => group.cards.map(card => card.id)).sort((a, b) => a - b),
      hand.map(card => card.id).sort((a, b) => a - b));
    assert.deepEqual(room.getHand('p0'), hand);
    t.mock.timers.tick(29_999);
    assert.equal(room.state!.tributeExchanges[0].returnCard, null);
    t.mock.timers.tick(1);
    assert.ok(room.state!.tributeExchanges[0].returnCard);
    assert.equal(room.getHand('p0').length, 27);
    assert.equal(room.state!.phase, GamePhase.Playing);
    assert.equal(room.state!.currentPlayerIndex, 3);
    assert.equal(room.state!.actionDeadline, Date.now() + 30_000);
  } finally { room.clearPlayers(); }
});

test('timeout may lead the heart level wildcard and finish the player', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const room = setup();
  try {
    const wild = createDeck().find(card => card.rank === Rank.Two && card.suit === Suit.Heart)!;
    room.hands.set('p0', [wild]);
    t.mock.timers.tick(30_000);
    assert.equal(room.state!.currentPlayerIndex, 1);
    assert.deepEqual(room.state!.lastPlay!.cards, [wild]);
    assert.deepEqual(room.rankings, [{ playerId: 'p0', rank: 1 }]);
    // Three timed-out followers clear the trick; the partner catches wind.
    t.mock.timers.tick(30_000);
    t.mock.timers.tick(30_000);
    t.mock.timers.tick(30_000);
    assert.equal(room.state!.currentPlayerIndex, 2);
    assert.equal(room.state!.lastPlay, null);
    assert.ok(room.turnTimer);
  } finally { room.clearPlayers(); }
});

test('AI watchdog advances after a stalled decision, including after a disconnect', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const room = setup();
  try {
    room.removePlayer('p0');
    room.players[0].isAI = true;
    // Simulate an AI request that never settles without making a network call.
    const internal = room as unknown as { startTurn(): void; aiPlay(): Promise<void> };
    internal.aiPlay = () => new Promise(() => {});
    room.state!.lastPlay = identifyPattern([createDeck()[0]], 2)!;
    room.state!.lastPlayPlayerIndex = 3;
    internal.startTurn();
    t.mock.timers.tick(500);
    assert.equal(room.state!.currentPlayerIndex, 0);
    t.mock.timers.tick(29_500);
    assert.equal(room.state!.currentPlayerIndex, 1);
    assert.equal(room.state!.passCount, 1);
    assert.equal(room.state!.phase, GamePhase.Playing);
    assert.ok(room.turnTimer);
  } finally { room.clearPlayers(); }
});
