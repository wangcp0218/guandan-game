import assert from 'node:assert/strict';
import test from 'node:test';
import { GameRoom } from '../services/GameRoom';
import { createDeck } from './card';
import { Suit } from '../../../shared/types';

/** The decision log must carry the decision-time hand size — the snapshot is
 * taken before playCards/handlePass mutate the live hand reference — plus the
 * compact public context (free/response, live public card counts). */
test('aiPlay records decision-time handSize and public context fields', async () => {
  const room = new GameRoom('决策记录', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `玩家${i}`, 2, { emit() {} });
  room.startGame();
  try {
    const deck = createDeck();
    const pair = [
      deck.find(c => c.rank === 5 && c.suit === Suit.Spade)!,
      deck.find(c => c.rank === 5 && c.suit === Suit.Club)!,
    ];
    room.hands.set('p1', [...pair]);
    room.state!.currentPlayerIndex = 1;
    room.state!.lastPlay = null;
    room.state!.lastPlayPlayerIndex = -1;
    room.state!.passCount = 0;
    await (room as unknown as { aiPlay(useModel?: boolean): Promise<void> }).aiPlay(false);
    const records = (room as unknown as { roundAiDecisions: Record<string, unknown>[] }).roundAiDecisions;
    const record = records[records.length - 1];
    assert.ok(record, 'a decision record must exist');
    assert.equal(record.seat, 1);
    // Decision-time snapshot: 2 cards in hand before the play. The pre-fix bug
    // logged the post-play remainder (0 or 1) instead.
    assert.equal(record.handSize, 2);
    assert.equal(record.free, true);
    assert.equal(record.lastPattern, null);
    // Fresh deal with no public plays yet: every live player is publicly at 27.
    assert.equal(record.oppMin, 27);
    assert.equal(record.partnerCount, 27);
    assert.equal(record.nextCount, 27);
    // Free lead: no leader to record; the deal's level is captured.
    assert.equal(record.leadCount, null);
    assert.ok(typeof record.level === 'number' && record.level >= 2 && record.level <= 15, `level was ${record.level}`);
    // The acting AI's own hand summary is recorded for coach verification.
    assert.equal(record.handRanks, '5:2');
    assert.equal(record.handWilds, 0);
  } finally { room.clearPlayers(); }
});

/** When answering a trick the log must record free=false plus the pattern it
 * answered and the live counts. */
test('aiPlay records response context when following a trick', async () => {
  const room = new GameRoom('跟牌记录', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `玩家${i}`, 2, { emit() {} });
  room.startGame();
  try {
    const deck = createDeck();
    // A hand that can answer a single lead with a single jack.
    room.hands.set('p1', [
      deck.find(c => c.rank === 11 && c.suit === Suit.Spade)!,
      deck.find(c => c.rank === 11 && c.suit === Suit.Club)!,
    ]);
    room.state!.currentPlayerIndex = 0;
    room.state!.lastPlay = null;
    room.state!.passCount = 0;
    const lead = room.hands.get('p0')![0];
    assert.equal(room.playCards('p0', [lead]).success, true);
    assert.equal(room.state!.currentPlayerIndex, 1);
    await (room as unknown as { aiPlay(useModel?: boolean): Promise<void> }).aiPlay(false);
    const records = (room as unknown as { roundAiDecisions: Record<string, unknown>[] }).roundAiDecisions;
    const record = records[records.length - 1];
    assert.ok(record, 'a decision record must exist');
    assert.equal(record.handSize, 2);
    assert.equal(record.free, false);
    assert.ok(String(record.lastPattern).startsWith('single:'), `was ${record.lastPattern}`);
    // For seat 1: opponents are seats 0 and 2, partner is 3, next seat is 2.
    // Seat 0 has played one card publicly -> oppMin 26; partner and next 27.
    assert.equal(record.oppMin, 26);
    assert.equal(record.partnerCount, 27);
    assert.equal(record.nextCount, 27);
    // The trick leader is seat 0 with 26 cards left.
    assert.equal(record.leadCount, 26);
    assert.ok(typeof record.level === 'number');
  } finally { room.clearPlayers(); }
});
