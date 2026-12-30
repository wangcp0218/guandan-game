import { Card, CardPattern, PatternType, Rank } from '../../../shared/types';
import { buildPublicKnowledge, createTurnEstimator, passPosition, publicControlEvidence,
  rankBombChanges, sampleHiddenHandsWeighted } from './aiAnalysis';
import { effectiveRank } from './card';
import { canBeat, isBombPattern } from './compare';
import type { AiDecisionContext } from './llmAi';
import { isWildCard } from './patterns';

export const teammateRules = {
  teammate_attack: 'T1', teammate_support: 'T1', teammate_feed: 'T2', teammate_block: 'T3',
} as const;
export type TeammateTactic = typeof teammateRules[keyof typeof teammateRules];
export function teammatePolicyFor(players: readonly { isAI: boolean }[], seat: number,
  env: NodeJS.ProcessEnv = process.env): TeammateTactic[] | undefined {
  if (players.length !== 4 || !players[seat]?.isAI || players[(seat + 2) % 4].isAI
    || players.filter(p => p.isAI).length !== 3) return;
  return (['T1', 'T2', 'T3'] as const).filter(key =>
    !/^(0|false|off|no)$/i.test(env['OOWSP_TEAMMATE_' + key]?.trim() ?? ''));
}

type Generate = (cards: Card[], level: number) => CardPattern[];
type Change = { play: CardPattern; rule: keyof typeof teammateRules };

// This final comparison sees only our cards and the public action history.
// It cannot inspect the human's actual hand or the room's private plans.
export function teammateTactic(selected: CardPattern | null, hand: Card[], last: CardPattern | null,
  level: number, ctx: AiDecisionContext, enabled: readonly TeammateTactic[],
  all: CardPattern[], generate: Generate): Change | undefined {
  const human = ctx.players.find(p => p.relation === 'partner');
  if (!enabled.length || !human || human.finishRank !== null || selected?.cards.length === hand.length) return;
  const enemies = ctx.players.filter(p => p.relation === 'opponent' && p.finishRank === null);
  const threat = Math.min(...enemies.map(p => p.cardCount));
  const leader = enemies.find(p => p.seatIndex === ctx.lastPlayPlayerIndex);
  const rank = (p: CardPattern) => effectiveRank(p.rank, level);
  const intact = (p: CardPattern) => !rankBombChanges(hand, p).some(b => !b.playedAsBomb || b.after > 0);
  const separate = (a: CardPattern, b: CardPattern) => a.cards.every(c => !b.cards.some(d => d.id === c.id));
  const natural = (p: CardPattern) => !p.cards.some(c => isWildCard(c, level));
  const low = (p: CardPattern) => !isBombPattern(p) && rank(p) < Rank.Queen && natural(p) && intact(p)
    && (p.type !== PatternType.Single || hand.filter(c => c.rank === p.rank).length === 1);

  if (last) {
    if (selected || !leader || all.some(p => p.cards.length === hand.length)) return;
    if (!enabled.includes('T1') && (!enabled.includes('T3') || leader.cardCount > 5)) return;
    const replies = all.filter(p => canBeat(p, last, level) && intact(p));
    if (!replies.length) return;
    const ordinary = replies.filter(p => !isBombPattern(p) && natural(p))
      .sort((a, b) => rank(a) - rank(b));
    // T3: block a likely exit when passing would leave no chance for human cover.
    // Keep the human's own chance to cover, except when the shape cannot fit.
    const position = passPosition(ctx, last);
    if (enabled.includes('T3') && leader.cardCount <= 2 && !position.partnerMayRespond) {
      const block = ordinary.find(p => p.cards.length > leader.cardCount || rank(p) >= Rank.Ace);
      if (block) return { play: block, rule: 'teammate_block' };
      const bomb = replies.filter(p => p.type === PatternType.Bomb4)
        .sort((a, b) => Number(natural(b)) - Number(natural(a)) || rank(a) - rank(b))[0];
      if (bomb && (leader.cardCount === 1 || human.cardCount <= 3 || position.closesTrick)) {
        return { play: bomb, rule: 'teammate_block' };
      }
    }
    if (threat <= 2 || hand.length < 4) return;
    const feedAfter = (p: CardPattern) => all.some(feed => (feed.cards.length === human.cardCount
      || (human.cardCount === 2 && feed.type === PatternType.Single)
      || (human.cardCount === 4 && feed.type === PatternType.Pair))
      && low(feed) && separate(p, feed) && !enemies.some(e => e.cardCount === feed.cards.length));
    if (enabled.includes('T3') && leader.cardCount <= 5 && human.cardCount <= 5
      && hand.length >= 7 && !position.partnerMayRespond && !isBombPattern(last)) {
      const spare = replies.filter(p => p.type === PatternType.Bomb4 && natural(p) && rank(p) <= Rank.Ten)
        .sort((a, b) => rank(a) - rank(b)).find(feedAfter);
      if (spare) return { play: spare, rule: 'teammate_block' };
    }
    if (!enabled.includes('T1')) return;
    // Support a partner who is ahead in the middle game without consuming
    // the last bomb. Keep both a long lead and a separate recapture.
    if (human.cardCount >= 5 && human.cardCount <= 12 && hand.length >= human.cardCount + 4
      && leader.cardCount <= human.cardCount + 2 && !isBombPattern(last)
      && !position.partnerMayRespond && !ordinary.length) {
      const bombs = all.filter(isBombPattern);
      const spare = replies.filter(p => p.type === PatternType.Bomb4 && natural(p) && rank(p) <= Rank.Ten)
        .sort((a, b) => rank(a) - rank(b)).find(p => {
          const remaining = bombs.filter(b => separate(b, p));
          return remaining.length && all.some(group => group.cards.length >= 5 && !isBombPattern(group)
            && intact(group) && separate(p, group) && remaining.some(b => separate(b, group)));
        });
      if (spare) return { play: spare, rule: 'teammate_support' };
    }
    const controls = ordinary.filter(p => (p.type === PatternType.Single || p.type === PatternType.Pair)
      && rank(p) >= Rank.Ace && hand.filter(c => c.rank === p.rank).length === p.cards.length);
    if (!controls.length) return;
    // A two-play exit with an intact high control outranks a mere card-count advantage.
    if (human.cardCount >= 6) {
      const attack = controls.find(p => all.some(exit => exit.cards.length === hand.length - p.cards.length
        && exit.cards.length >= 3 && separate(p, exit)));
      if (attack) return { play: attack, rule: 'teammate_attack' };
    } else if (hand.length >= human.cardCount + 4 && hand.length <= 16) {
      const turns = createTurnEstimator(hand, all, performance.now() + 4);
      const before = turns.whole();
      if (!before.exact || before.turns < 3) return;
      const support = controls.find(p => turns.after(p).turns <= before.turns && feedAfter(p));
      if (support) return { play: support, rule: 'teammate_support' };
    }
    return;
  }

  if (!selected || hand.length > 16 || threat <= 2 || isBombPattern(selected) || !intact(selected)) return;
  if (enabled.includes('T1') && human.cardCount >= 6 && hand.length <= 10) {
    const exitAfter = (p: CardPattern) => all.some(exit => exit.cards.length === hand.length - p.cards.length
      && separate(p, exit));
    if (!exitAfter(selected)) {
      const attack = all.find(p => intact(p) && exitAfter(p)
        && publicControlEvidence(p, hand, level, ctx)?.unbeatable);
      if (attack) return { play: attack, rule: 'teammate_attack' };
    }
  }
  if (!enabled.includes('T2') || human.cardCount > 5) return;
  const turns = createTurnEstimator(hand, all, performance.now() + 5);
  const base = turns.after(selected);
  if (!base.exact || base.turns <= 1 || publicControlEvidence(selected, hand, level, ctx)?.unbeatable) return;
  const feeds = all.filter(p => p.cards.length <= human.cardCount && low(p)
    && !enemies.some(e => e.cardCount === p.cards.length) && turns.after(p).turns <= base.turns);
  if (!feeds.length) return;
  const knowledge = buildPublicKnowledge(hand, ctx);
  if (!knowledge) return;
  // Compare all shapes on identical draws without advancing the search RNG.
  let seed = (ctx.actionHistory?.length ?? 0) + level * 257 + ctx.selfSeatIndex;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const middle = enemies.find(e => e.seatIndex === (ctx.selfSeatIndex + 1) % 4);
  const scores = new Map<CardPattern, number>();
  const options = new Set([selected, ...feeds]);
  for (let i = 0; i < 16; i++) {
    const deal = sampleHiddenHandsWeighted(hand, ctx, knowledge, level, random, 2);
    if (!deal) return;
    const replies = generate(deal[human.seatIndex], level);
    // If a full exit isn't possible, only count a partial reply that leaves a
    // single legal group. Don't split a sampled pair to manufacture two singles.
    const whole = replies.filter(r => r.cards.length === human.cardCount);
    const partial = whole.length ? [] : replies.filter(r => replies.some(exit =>
      exit.cards.length === human.cardCount - r.cards.length && separate(r, exit)))
      .sort((a, b) => rank(b) - rank(a));
    const between = middle ? deal[middle.seatIndex] : [];
    for (const p of options) {
      const reply = whole.find(r => canBeat(r, p, level)) ?? partial.find(r => canBeat(r, p, level));
      if (!reply) continue;
      const intercepted = reply.type === PatternType.Single
        ? between.some(c => effectiveRank(c.rank, level) >= rank(reply))
        : reply.type === PatternType.Pair && between.some(c => effectiveRank(c.rank, level) >= rank(reply)
          && between.some(d => c.id !== d.id && (c.rank === d.rank || (c.rank <= Rank.Ace && isWildCard(d, level)))));
      const value = (reply.cards.length === human.cardCount ? 1 : 0.5) * (intercepted ? 0.5 : 1);
      scores.set(p, (scores.get(p) ?? 0) + value);
    }
  }
  const score = (p: CardPattern) => scores.get(p) ?? 0;
  const best = feeds.sort((a, b) => score(b) - score(a) || rank(a) - rank(b))[0];
  if (score(best) >= 4 && score(best) > score(selected) + 2) return { play: best, rule: 'teammate_feed' };
}
