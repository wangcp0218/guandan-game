import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCoachPrompt, coachEnabled, resolveCoachProvider, runCoachAnalysis, selectKeyDecisions,
  sendCoachRequest, verifyCoachToken,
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

test('selectKeyDecisions prioritizes adjusted decisions', () => {
  const decisions = [
    { seat: 0, decisionPath: 'forced' },
    { seat: 1, adjustedFromInitial: true },
    { seat: 2, decisionPath: 'analysis' },
    { seat: 3, initialPick: 'PASS', finalPick: 'single:5:1' },
  ];
  const picked = selectKeyDecisions(decisions, 2);
  // Two "key" decisions (adjusted / initial!=final) should win the 2 slots.
  assert.equal(picked.length, 2);
  assert.ok(picked.some((d: any) => d.adjustedFromInitial === true));
  assert.ok(picked.some((d: any) => d.initialPick && d.finalPick && d.initialPick !== d.finalPick));
});

test('buildCoachPrompt embeds counts and the required JSON schema', () => {
  const { system, user } = buildCoachPrompt(
    [{ round_number: 1, ai_difficulty: 'high', composition: 'human-ai', winner_team: 0, final_level: 5 }],
    [{ seat: 0, action: 'single:5:1', difficulty: 'high', adjustedFromInitial: false }],
  );
  assert.match(system, /issues/);
  assert.match(system, /summary/);
  assert.match(user, /1条/);
  assert.match(user, /human-ai/);
  // The legend must explain the public-context fields and contest labels so
  // the model can judge whether plays matched the situation.
  assert.match(system, /oppMin/);
  assert.match(system, /lastPattern/);
  assert.match(system, /ordinary_contest/);
  // The pick-string format must be documented: the coach once read card ids
  // in the third segment (single:2:67) as "score anomalies" because no format
  // spec existed. And the rules legend must cover two-trick refinement, which
  // fires 27+ times per production log.
  assert.match(system, /牌型:点数:张数/);
  assert.match(system, /two_tricks/);
  assert.match(system, /ready_exit/);
  assert.match(user, /难度分布/);
});

test('summarizeDecision passes the public context fields into the prompt payload', () => {
  const { user } = buildCoachPrompt([], [{
    seat: 2, difficulty: 'normal', decisionPath: 'analysis', action: 'single:12:1',
    free: false, lastPattern: 'single:10:1', oppMin: 3, partnerCount: 9, nextCount: 3,
    initialPick: 'single:11:1', afterGuards: 'single:12:1', finalPick: 'single:12:1',
    adjustedFromInitial: true, appliedRules: ['ordinary_contest'], handSize: 5, elapsedMs: 120,
  }]);
  assert.match(user, /"free":false/);
  assert.match(user, /"lastPattern":"single:10:1"/);
  assert.match(user, /"oppMin":3/);
  assert.match(user, /"partnerCount":9/);
  assert.match(user, /"nextCount":3/);
  // Old records without the fields degrade to null instead of vanishing keys.
  const legacy = buildCoachPrompt([], [{ seat: 0, action: 'pair:7:2', difficulty: 'normal' }]);
  assert.match(legacy.user, /"free":null/);
  assert.match(legacy.user, /"oppMin":null/);
});

test('resolveCoachProvider applies overrides and validates the URL', () => {
  const saved = {
    base: process.env.HWCLOUD_BASE_URL, key: process.env.HWCLOUD_API_KEY, model: process.env.HWCLOUD_MODEL,
    cbase: process.env.COACH_BASE_URL, ckey: process.env.COACH_API_KEY, cmodel: process.env.COACH_MODEL,
  };
  try {
    delete process.env.COACH_BASE_URL; delete process.env.COACH_API_KEY; delete process.env.COACH_MODEL;
    process.env.HWCLOUD_BASE_URL = 'https://hw.example/api/v1';
    process.env.HWCLOUD_API_KEY = 'envkey';
    process.env.HWCLOUD_MODEL = 'HW-model';
    const def = resolveCoachProvider({});
    assert.equal(def.baseUrl, 'https://hw.example/api/v1');
    assert.equal(def.apiKey, 'envkey');
    assert.equal(def.model, 'HW-model');

    // Blank overrides keep server defaults (API key not exposed to browser).
    const blank = resolveCoachProvider({ baseUrl: '  ', apiKey: '', model: '' });
    assert.equal(blank.baseUrl, 'https://hw.example/api/v1');
    assert.equal(blank.apiKey, 'envkey');

    const over = resolveCoachProvider({ baseUrl: 'http://192.168.150.51:3000/v1/', apiKey: 'k', model: 'qwen' });
    assert.equal(over.baseUrl, 'http://192.168.150.51:3000/v1');
    assert.equal(over.apiKey, 'k');
    assert.equal(over.model, 'qwen');

    assert.throws(() => resolveCoachProvider({ baseUrl: 'ftp://bad' }));
    assert.throws(() => resolveCoachProvider({ baseUrl: 'not-a-url' }));
  } finally {
    const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore('HWCLOUD_BASE_URL', saved.base); restore('HWCLOUD_API_KEY', saved.key); restore('HWCLOUD_MODEL', saved.model);
    restore('COACH_BASE_URL', saved.cbase); restore('COACH_API_KEY', saved.ckey); restore('COACH_MODEL', saved.cmodel);
  }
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

test('sendCoachRequest cascades thinking params for always-thinking models, then remembers', async () => {
  const model = `glm-like-${Math.random().toString(36).slice(2)}`;
  const calls: any[] = [];
  // GLM-5.3-class: rejects `disabled`, accepts `enabled` + budget_tokens.
  const fetchImpl: any = async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.thinking?.type === 'disabled') {
      return new Response(JSON.stringify({
        error: { message: 'unsupported thinking type for the current model: disabled' },
      }), { status: 400 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"summary":"ok"}' } }],
    }), { status: 200 });
  };
  const cfg = { baseUrl: 'http://x/v1', apiKey: 'k', model };
  const first = await sendCoachRequest(cfg, 'sys', 'user', { fetchImpl });
  assert.equal(first.ok, true);
  assert.equal(calls.length, 2, 'first run: 400 on thinking:disabled, then bounded retry');
  assert.equal(calls[0].thinking.type, 'disabled');
  assert.equal(calls[1].thinking.type, 'enabled');
  assert.ok(calls[1].thinking.budget_tokens > 0, 'reasoning is bounded');
  assert.ok(calls[1].response_format, 'JSON mode is kept when only thinking was rejected');
  // The learned capability persists: the next run sends a compatible body first.
  calls.length = 0;
  const second = await sendCoachRequest(cfg, 'sys', 'user', { fetchImpl });
  assert.equal(second.ok, true);
  assert.equal(calls.length, 1, 'capability cached: single attempt');
  assert.equal(calls[0].thinking.type, 'enabled');
});

test('sendCoachRequest falls back to omitting thinking entirely for strict backends', async () => {
  const model = `strict-${Math.random().toString(36).slice(2)}`;
  const calls: any[] = [];
  // Rejects every thinking syntax; fine once the param is gone.
  const fetchImpl: any = async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.thinking) {
      return new Response(JSON.stringify({
        error: { message: 'unsupported thinking parameter' },
      }), { status: 400 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"summary":"ok"}' } }],
    }), { status: 200 });
  };
  const r = await sendCoachRequest({ baseUrl: 'http://x/v1', apiKey: 'k', model }, 'sys', 'user', { fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 3, 'disabled -> budget -> none');
  assert.ok(calls[0].thinking);
  assert.ok(calls[1].thinking);
  assert.equal(calls[2].thinking, undefined);
  assert.ok(calls[2].response_format, 'JSON mode survives the thinking cascade');
});

test('sendCoachRequest surfaces the upstream error body on unrelated 400s', async () => {
  const model = `strict-${Math.random().toString(36).slice(2)}`;
  const fetchImpl: any = async () => new Response(JSON.stringify({
    error: { message: 'Prompt length exceeds: the prompt length 99 must less than the maximum input length 10' },
  }), { status: 400 });
  const r = await sendCoachRequest({ baseUrl: 'http://x/v1', apiKey: 'k', model }, 's', 'u', { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.error || '', /Prompt length exceeds/);
  assert.match(r.error || '', /HTTP 400/);
});

test('selectKeyDecisions drops legacy card-id records from the prompt payload', () => {
  const decisions = [
    // Legacy lookup-key format: card ids where counts belong (comma list and
    // oversized third segment). The coach read these as score anomalies.
    { seat: 0, decisionPath: 'analysis', adjustedFromInitial: true, initialPick: 'pair:9:74,100', afterGuards: 'pair:5:70,83', finalPick: 'pair:5:70,83' },
    { seat: 1, decisionPath: 'analysis', adjustedFromInitial: true, initialPick: 'single:2:54', afterGuards: 'single:12:23', finalPick: 'single:12:23' },
    // Current documented format: type:rank:cards.length.
    { seat: 2, decisionPath: 'analysis', adjustedFromInitial: true, initialPick: 'PASS', afterGuards: 'single:4:1', finalPick: 'single:4:1' },
    { seat: 3, decisionPath: 'analysis', initialPick: 'single:5:1', finalPick: 'single:5:1' },
  ];
  const picked = selectKeyDecisions(decisions, 4);
  assert.equal(picked.length, 2, 'only the well-formed records survive');
  assert.ok(picked.every((d: any) => !String(d.finalPick).includes(',')));
  assert.ok(picked.some((d: any) => d.afterGuards === 'single:4:1'));
});

test('selectKeyDecisions keeps bomb decisions — the type name ends in digits', () => {
  const decisions = [
    // The first regex draft ([a-z_]+) rejected bomb4/bomb5/bomb6 outright,
    // dropping every bomb decision while the prompt asked about bomb timing.
    { seat: 0, decisionPath: 'analysis', adjustedFromInitial: true, initialPick: 'PASS', afterGuards: 'bomb4:6:4', finalPick: 'bomb4:6:4' },
    { seat: 1, decisionPath: 'analysis', adjustedFromInitial: true, initialPick: 'pair:8:2', afterGuards: 'bomb5:3:5', finalPick: 'bomb5:3:5' },
    { seat: 2, decisionPath: 'analysis', initialPick: 'flush_straight:11:5', finalPick: 'flush_straight:11:5' },
    // Legacy card-id bombs stay excluded (comma list / wrong count).
    { seat: 3, decisionPath: 'analysis', adjustedFromInitial: true, initialPick: 'PASS', afterGuards: 'bomb4:6:4,15,82,95', finalPick: 'bomb4:6:4,15,82,95' },
  ];
  const picked = selectKeyDecisions(decisions, 4);
  assert.equal(picked.length, 3, 'the three well-formed bomb records survive');
  assert.ok(picked.some((d: any) => d.finalPick === 'bomb4:6:4'));
  assert.ok(picked.some((d: any) => d.finalPick === 'bomb5:3:5'));
  assert.ok(!picked.some((d: any) => String(d.finalPick).includes(',')));
});

test('buildCoachPrompt carries the linkage keys and the evidence standards', () => {
  const { system, user } = buildCoachPrompt(
    [{ room_id: 'r-1', round_number: 3, ai_difficulty: 'high', composition: 'human-ai', winner_team: 0, final_level: 5 }],
    [{ roomId: 'r-1', round: 3, actionIndex: 12, seat: 0, action: 'single:5:1', difficulty: 'high', adjustedFromInitial: false }],
  );
  // Linkage: the model must be able to tie a decision to its game record.
  assert.match(system, /room_id\+round_number/);
  assert.match(system, /roomId\/round\/actionIndex/);
  assert.match(user, /"room_id":"r-1"/);
  assert.match(user, /"roomId":"r-1","round":3,"actionIndex":12/);
  // Evidence standards: no absolute "forced" verdicts from handRanks alone,
  // and the model may return an empty issue list when evidence is thin.
  assert.match(system, /不能仅凭handRanks断言/);
  assert.match(system, /允许issues为空/);
  assert.match(system, /modelProposal/);
});

test('selectKeyDecisions reserves slots for unadjusted decisions', () => {
  // Filling the whole budget with adjusted picks hid the opposite failure
  // mode: plays where a guard should have fired but did not, so the naive
  // initial pick stood. ~30% of the budget now goes to unadjusted decisions.
  const adjusted = Array.from({ length: 10 }, (_, i) => ({
    seat: i, decisionPath: 'analysis', adjustedFromInitial: true,
    initialPick: 'PASS', afterGuards: 'single:5:1', finalPick: 'single:5:1',
  }));
  const unadjusted = Array.from({ length: 5 }, (_, i) => ({
    seat: 100 + i, decisionPath: 'analysis', adjustedFromInitial: false,
    initialPick: 'single:5:1', finalPick: 'single:5:1',
  }));
  const picked = selectKeyDecisions([...adjusted, ...unadjusted], 10);
  const unadjustedPicked = picked.filter((d: any) => d.seat >= 100);
  assert.equal(unadjustedPicked.length, 3, '30% of the budget goes to unadjusted decisions');
  assert.equal(picked.length, 10, 'the budget stays full');
});

test('buildCoachPrompt documents the pipeline stages, seat teams and suit blindness', () => {
  const { system } = buildCoachPrompt([], []);
  // Seat→team mapping lets the model tie a decision's seat to winner_team.
  assert.match(system, /seat 0\/2 属 0 队、seat 1\/3 属 1 队/);
  // The four-stage pipeline: suggestions must localize the failing stage.
  assert.match(system, /初选本身不合理/);
  assert.match(system, /护栏改坏或该拦未拦/);
  assert.match(system, /两墩精修副作用/);
  // handRanks has no suits: no flush/straight assertions from rank counts.
  assert.match(system, /handRanks不含花色/);
  assert.match(system, /同花顺介于五炸与六炸之间/);
  // handWilds is a subset of handRanks' level-rank count.
  assert.match(system, /勿重复计算/);
  // The full rules legend includes the remaining AI_POLICY_PRIORITY entries.
  assert.match(system, /finish=收官优先/);
  assert.match(system, /team_baseline=团队路线基线/);
});
