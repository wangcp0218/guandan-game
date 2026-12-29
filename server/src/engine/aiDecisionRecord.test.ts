import assert from 'node:assert/strict';
import test from 'node:test';
import { GameRoom } from '../services/GameRoom';
import { createDeck } from './card';
import { Suit } from '../../../shared/types';
import { enabledOpponentTactics, opponentPolicyFor } from './ai';
import { identifyPattern } from './patterns';

test('opponent switches default on and independently leave single defence intact', () => {
  assert.equal(enabledOpponentTactics({}), 'ABC');
  for (const combo of ['', 'A', 'B', 'C', 'AB', 'AC', 'BC', 'ABC']) {
    const env = Object.fromEntries([... 'ABC'].map(k => ['OOWSP_OPPONENT_' + k, combo.includes(k) ? '1' : 'off']));
    assert.equal(enabledOpponentTactics(env), combo || undefined);
  }
  const seats = [false, true, true, true].map(isAI => ({ isAI }));
  assert.deepEqual(seats.map((_, i) => opponentPolicyFor(seats, i)), [undefined, 'single', undefined, 'single']);
});

test('watchdog review tracks the executed move, next leader and signed settlement', () => {
  const room = new GameRoom('策略复盘', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `玩家${i}`, 2, { emit() {} });
  room.startGame();
  const internals = room as unknown as {
    preparedPlay: ReturnType<typeof identifyPattern>;
    preparedTrace: object;
    executePreparedPlay(): boolean;
    rankings: { playerId: string; rank: number }[];
    roundAiDecisions: { review: { hand: unknown[]; tactic: string; nextLeads: number[]; wonLead: boolean;
      netLevels: number; ranks: number[] } }[];
    persistRoundOutcome(): void;
  };
  try {
    internals.persistRoundOutcome = () => {};
    room.players.forEach((p, i) => { p.isAI = i !== 0; });
    const deck = createDeck();
    const king = deck.find(c => c.rank === 13)!;
    room.hands.set('p1', [king, deck.find(c => c.rank === 4)!]);
    room.state!.currentPlayerIndex = 1;
    room.state!.lastPlay = identifyPattern([deck.find(c => c.rank === 8)!], 2);
    room.state!.lastPlayPlayerIndex = 0;
    internals.preparedPlay = identifyPattern([king], 2);
    internals.preparedTrace = { appliedRules: [{ rule: 'break_streak', from: 'PASS' }] };
    assert.ok(internals.executePreparedPlay());
    const { review } = internals.roundAiDecisions[0];
    assert.equal(review.hand.length, 2);
    assert.equal(review.tactic, 'B');
    for (const id of ['p2', 'p3', 'p0']) assert.ok(room.handlePass(id).success);
    assert.deepEqual(review.nextLeads, [1]);
    assert.equal(review.wonLead, true);
    internals.rankings.push({ playerId: 'p3', rank: 1 });
    assert.ok(room.playCards('p1', [...room.hands.get('p1')!]).success);
    assert.deepEqual(review.ranks, [4, 2, 4, 1]);
    assert.equal(review.netLevels, 3);
  } finally { room.clearPlayers(); }
});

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
    assert.deepEqual(new Set(record.legalOptions as string[]), new Set(['pair:5:2', 'single:5:1']));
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
    // More legal replies than fit in the log. Four cannot beat the lead,
    // while the lower-ranked four sevens can still beat it as a bomb.
    room.hands.set('p1', [
      ...[4, 9, 10, 11, 12, 13, 14].map((rank, index) =>
        deck.find(c => c.rank === rank && c.suit === (index % 2 ? Suit.Club : Suit.Spade))!),
      ...deck.filter(c => c.rank === 7).slice(0, 4),
    ]);
    room.state!.currentPlayerIndex = 0;
    room.state!.lastPlay = null;
    room.state!.passCount = 0;
    const lead = deck.find(c => c.rank === 8 && c.suit === Suit.Spade)!;
    room.hands.set('p0', [lead, deck.find(c => c.rank === 6 && c.suit === Suit.Spade)!]);
    assert.equal(room.playCards('p0', [lead]).success, true);
    assert.equal(room.state!.currentPlayerIndex, 1);
    await (room as unknown as { aiPlay(useModel?: boolean): Promise<void> }).aiPlay(false);
    const records = (room as unknown as { roundAiDecisions: Record<string, unknown>[] }).roundAiDecisions;
    const record = records[records.length - 1];
    assert.ok(record, 'a decision record must exist');
    assert.equal(record.handSize, 11);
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
    const options = record.legalOptions as string[];
    const legal = new Set(['PASS', 'bomb4:7:4', ...[9, 10, 11, 12, 13, 14].map(rank => `single:${rank}:1`)]);
    assert.equal(options.length, 6);
    assert.equal(new Set(options).size, options.length);
    assert.ok(options.every(option => legal.has(option)));
    assert.ok(options.includes('PASS'));
    assert.ok(options.includes('bomb4:7:4'));
    assert.ok(options.includes(record.action as string));
  } finally { room.clearPlayers(); }
});

/** The settlement-triggering play must be in the decision buffer BEFORE the
 * round-end flush: playCards → endRound → persistRoundOutcome appends and
 * clears the buffer synchronously, so recording afterwards dropped the
 * round's final decision — the exact move most worth reviewing. */
test('the settlement-triggering decision is recorded before the round flush', async () => {
  const room = new GameRoom('收官落盘', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `玩家${i}`, 2, { emit() {} });
  room.startGame();
  const previous = process.env.OOWSP_DISABLE_PERSISTENCE;
  process.env.OOWSP_DISABLE_PERSISTENCE = '1';
  let bufferAtFlush: number | null = null;
  let lastAtFlush: Record<string, unknown> | null = null;
  const proto = Object.getPrototypeOf(room) as unknown as Record<string, unknown>;
  const original = proto.persistRoundOutcome as (...args: unknown[]) => void;
  (proto as { persistRoundOutcome: unknown }).persistRoundOutcome = function (this: unknown, ...args: unknown[]) {
    const buffer = (this as unknown as { roundAiDecisions: Record<string, unknown>[] }).roundAiDecisions;
    bufferAtFlush = buffer.length;
    lastAtFlush = buffer[buffer.length - 1] ?? null;
    original.apply(this, args);
  };
  try {
    const deck = createDeck();
    // p1 holds one card; two players are already ranked, so p1's play is the
    // third finish and triggers endRound inside playCards.
    room.hands.set('p1', [deck.find(c => c.rank === 5 && c.suit === Suit.Spade)!]);
    (room as unknown as { rankings: Array<{ playerId: string; rank: number }> }).rankings
      .push({ playerId: 'p0', rank: 1 }, { playerId: 'p2', rank: 2 });
    room.state!.currentPlayerIndex = 1;
    room.state!.lastPlay = null;
    room.state!.lastPlayPlayerIndex = -1;
    room.state!.passCount = 0;
    await (room as unknown as { aiPlay(useModel?: boolean): Promise<void> }).aiPlay(false);
    assert.notEqual(bufferAtFlush, null, 'persistRoundOutcome must have run');
    assert.ok(bufferAtFlush! >= 1, 'the final decision must already be buffered when the round flushes');
    assert.equal(lastAtFlush!.seat, 1, 'the flushed batch ends with the finishing decision');
    assert.ok(lastAtFlush!.finalPick, 'the finishing decision carries its pick');
    assert.deepEqual(lastAtFlush!.legalOptions, ['single:5:1']);
  } finally {
    (proto as { persistRoundOutcome: unknown }).persistRoundOutcome = original;
    if (previous === undefined) delete process.env.OOWSP_DISABLE_PERSISTENCE;
    else process.env.OOWSP_DISABLE_PERSISTENCE = previous;
    room.clearPlayers();
  }
});
