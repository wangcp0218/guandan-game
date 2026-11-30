import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCoachPrompt, coachEnabled, runCoachAnalysis, selectKeyDecisions, verifyCoachToken,
} from './aiCoach';

test('verifyCoachToken enforces COACH_TOKEN', () => {
  const saved = process.env.COACH_TOKEN;
  try {
    delete process.env.COACH_TOKEN;
    assert.equal(coachEnabled(), false);
    assert.equal(verifyCoachToken('x').ok, false);

    process.env.COACH_TOKEN = 'secret';
    assert.equal(coachEnabled(), true);
    assert.equal(verifyCoachToken('secret').ok, true);
    assert.equal(verifyCoachToken('wrong').ok, false);
    assert.equal(verifyCoachToken('').ok, false);
    assert.equal(verifyCoachToken(undefined).ok, false);
  } finally {
    if (saved === undefined) delete process.env.COACH_TOKEN; else process.env.COACH_TOKEN = saved;
  }
});

test('selectKeyDecisions prioritizes corrected/divergence decisions', () => {
  const decisions = [
    { seat: 0, source: 'forced' },
    { seat: 1, corrected: true },
    { seat: 2, source: 'local' },
    { seat: 3, divergence: { baseline: 'PASS', final: 'single:5:1' } },
  ];
  const picked = selectKeyDecisions(decisions, 2);
  // Two "key" decisions (corrected + divergence) should win the 2 slots.
  assert.equal(picked.length, 2);
  assert.ok(picked.some((d: any) => d.corrected === true));
  assert.ok(picked.some((d: any) => d.divergence != null));
});

test('buildCoachPrompt embeds counts and the required JSON schema', () => {
  const { system, user } = buildCoachPrompt(
    [{ round_number: 1, ai_difficulty: 'high', composition: 'human-ai', winner_team: 0, final_level: 5 }],
    [{ seat: 0, action: 'single:5:1', difficulty: 'high', corrected: false }],
  );
  assert.match(system, /issues/);
  assert.match(system, /summary/);
  assert.match(user, /1条/);
  assert.match(user, /human-ai/);
});

test('runCoachAnalysis rejects a bad token without calling the model', async () => {
  const saved = process.env.COACH_TOKEN;
  try {
    process.env.COACH_TOKEN = 'secret';
    const r = await runCoachAnalysis({ token: 'wrong' });
    assert.equal(r.ok, false);
    assert.match(r.error || '', /口令/);
  } finally {
    if (saved === undefined) delete process.env.COACH_TOKEN; else process.env.COACH_TOKEN = saved;
  }
});
