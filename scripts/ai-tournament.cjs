#!/usr/bin/env node
/*
 * Multi-worker AI tournament evaluator for OOWSP.
 *
 * Evaluates a candidate policy against one or more baseline policies using
 * paired deals with exchanged teams, so deal luck cancels out. Reports win
 * rate / net-level delta with 95% confidence intervals (one independent sample
 * per seed×level pair) and a per-level breakdown.
 *
 * Policies are offline only (no LLM): `rules` or `local[:low|normal|high]`.
 *
 * Usage:
 *   node scripts/ai-tournament.cjs \
 *     --candidate local:high \
 *     --baseline local:low,local:normal,rules \
 *     --deals 60 --workers 4 --seed 20260101 --levels 2-14 \
 *     --out reports/ai-tournament-YYYYMMDD [--assert-min-win 0.5]
 *
 * A baseline may also be a frozen engine build for behaviour A/B testing:
 * copy server/dist/server/src/engine to a sibling dir first, then pass
 * `--baseline file:<abs-dir>:<difficulty>` (e.g. file:/x/engine-baseline:high).
 *
 * Requires a built server: `npm run build -w server` (uses server/dist/...).
 * NOTE: the local engine still uses wall-clock search budgets, so it is only
 * *seeded*, not bit-for-bit deterministic across machines. Prefer large N.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const root = path.resolve(__dirname, '..');
const engineDir = path.join(root, 'server/dist/server/src/engine');
if (!fs.existsSync(path.join(engineDir, 'ai.js'))) {
  console.error('Missing build at ' + engineDir + ' — run: npm run build -w server');
  process.exit(2);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}
function parseLevels(spec) {
  if (!spec) return Array.from({ length: 13 }, (_, i) => i + 2);
  const set = new Set();
  for (const part of String(spec).split(',')) {
    const m = part.match(/^(\d+)-(\d+)$/);
    if (m) { for (let v = Number(m[1]); v <= Number(m[2]); v++) set.add(v); }
    else set.add(Number(part));
  }
  return [...set].filter(v => v >= 2 && v <= 14).sort((a, b) => a - b);
}

const args = parseArgs(process.argv);
const candidate = String(args.candidate || 'local:high');
const baselines = String(args.baseline || 'local:low').split(',').map(s => s.trim()).filter(Boolean);
const deals = Number(args.deals || 30);
const seedBase = Number(args.seed || 20260101);
const levels = parseLevels(args.levels);
const output = path.resolve(args.out || path.join('reports', 'ai-tournament-' + new Date().toISOString().slice(0, 10)));
const assertMinWin = args['assert-min-win'] !== undefined ? Number(args['assert-min-win']) : null;
if (!Number.isInteger(deals) || deals < 1) throw new Error('Invalid --deals');
if (!Number.isFinite(seedBase)) throw new Error('Invalid --seed');

fs.mkdirSync(output, { recursive: true });
const rawPath = path.join(output, 'rounds.jsonl');
fs.writeFileSync(rawPath, '');
const started = Date.now();

function meanCI(values) {
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  if (values.length < 2) return { mean, ci95: null };
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (values.length - 1);
  const margin = 1.96 * Math.sqrt(variance / values.length);
  return { mean, ci95: [mean - margin, mean + margin] };
}
function summarize(pairs) {
  const outcomes = pairs.flatMap(p => p.outcomes);
  if (!pairs.length) return { deals: 0, rounds: 0 };
  return {
    deals: pairs.length,
    rounds: outcomes.length,
    candidateWinRate: meanCI(pairs.map(p => p.outcomes.filter(o => o.won).length / p.outcomes.length)),
    candidateMeanLevelDelta: meanCI(pairs.map(p => p.outcomes.reduce((s, o) => s + o.levelDelta, 0) / p.outcomes.length)),
    candidateDoubleWinRate: outcomes.filter(o => o.won && o.partnerRank === 2).length / outcomes.length,
    baselineDoubleWinRate: outcomes.filter(o => !o.won && o.partnerRank === 2).length / outcomes.length,
    meanActions: outcomes.reduce((s, o) => s + o.steps, 0) / outcomes.length,
  };
}

async function main() {
  const workerCount = Math.min(Number(args.workers) || os.availableParallelism(), 8);
  const workers = Array.from({ length: workerCount }, (_, workerIndex) => new Worker(
    '(' + tournamentWorker.toString() + ')()',
    { eval: true, workerData: { engineDir, candidate, baselines, seedBase, deals, levels, workerIndex, workerCount } },
  ));
  const pairs = [];
  const crashes = [];
  try {
    await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
      worker.on('message', pair => {
        if (pair.crash) {
          crashes.push(pair);
          console.error(JSON.stringify({ crash: pair.crash, level: pair.level, seed: pair.seed, baseline: pair.baseline }));
          return;
        }
        pairs.push(pair);
        fs.appendFileSync(rawPath, JSON.stringify(pair) + '\n');
        if (pairs.length % 50 === 0) console.error(JSON.stringify({ seconds: (Date.now() - started) / 1000, pairs: pairs.length }));
      });
      worker.on('error', reject);
      worker.on('exit', code => code === 0 ? resolve() : reject(new Error('Worker exit ' + code)));
    })));
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
  }
  if (pairs.length !== deals * levels.length * baselines.length) {
    const expected = deals * levels.length * baselines.length;
    if (crashes.length / expected > 0.05) {
      throw new Error(`Too many crashed games: ${crashes.length}/${expected}`);
    }
    console.error(`Note: ${crashes.length}/${expected} games crashed and were skipped.`);
  }
  pairs.sort((a, b) => a.baseline.localeCompare(b.baseline) || a.level - b.level || a.seed - b.seed);
  const byBaseline = {};
  for (const baseline of baselines) {
    const subset = pairs.filter(p => p.baseline === baseline);
    byBaseline[baseline] = {
      overall: summarize(subset),
      byLevel: levels.map(level => ({ level, ...summarize(subset.filter(p => p.level === level)) })),
    };
  }
  const result = { candidate, baselines, seedBase, deals, levels, workers: workerCount, seconds: (Date.now() - started) / 1000, byBaseline };
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(result, null, 2) + '\n');

  // Human-readable table.
  console.log(`\nCandidate: ${candidate}   (deals/level=${deals}, levels=${levels[0]}-${levels[levels.length - 1]}, workers=${workerCount}, ${result.seconds.toFixed(1)}s)`);
  for (const baseline of baselines) {
    const o = byBaseline[baseline].overall;
    const w = o.candidateWinRate;
    console.log(`  vs ${baseline.padEnd(14)} win=${(w.mean * 100).toFixed(1)}%  95%CI=[${w.ci95 ? (w.ci95[0] * 100).toFixed(1) + ',' + (w.ci95[1] * 100).toFixed(1) : 'n/a'}]  dLevel=${o.candidateMeanLevelDelta.mean.toFixed(3)}`);
  }
  console.log('Saved ' + path.join(output, 'summary.json'));

  if (assertMinWin !== null) {
    const worst = Math.min(...baselines.map(b => byBaseline[b].overall.candidateWinRate.mean));
    if (worst < assertMinWin) {
      console.error(`ASSERT FAILED: candidate min win ${(worst * 100).toFixed(1)}% < ${(assertMinWin * 100).toFixed(1)}%`);
      process.exitCode = 1;
    } else {
      console.log(`ASSERT OK: candidate min win ${(worst * 100).toFixed(1)}% >= ${(assertMinWin * 100).toFixed(1)}%`);
    }
  }
}

function tournamentWorker() {
  const { parentPort, workerData } = require('node:worker_threads');
  const path = require('node:path');
  const { engineDir, candidate, baselines, seedBase, deals, levels, workerIndex, workerCount } = workerData;
  const ai = require(path.join(engineDir, 'ai.js'));
  const ev = require(path.join(engineDir, 'aiEvaluation.js'));
  const frozenEngines = new Map();

  function makePolicy(spec, seed) {
    const parts = String(spec).split(':');
    const [mode, difficulty] = parts;
    if (mode === 'rules') return (hand, trick, free, level, ctx) => ai.findBestPlay(hand, trick, free, level, ctx);
    // `file:<abs-engine-dir>[:difficulty]` evaluates a frozen engine build
    // (copy of server/dist/server/src/engine) so behaviour changes can be
    // A/B-tested against the pre-change revision. The referee harness
    // (deals/levels) stays shared for identical setups.
    let engine = ai;
    if (mode === 'file') {
      const dir = parts[1];
      if (!dir) throw new Error('file spec needs an engine dir: file:<dir>[:difficulty]');
      if (!frozenEngines.has(dir)) frozenEngines.set(dir, require(path.join(dir, 'ai.js')));
      engine = frozenEngines.get(dir);
    } else if (mode !== 'local') {
      throw new Error('Offline tournament supports rules|local|file, got ' + spec);
    }
    const memory = new Map();
    return async (hand, trick, free, level, ctx) => {
      const seat = ctx.selfSeatIndex;
      if (difficulty === 'low' || difficulty === 'normal' || difficulty === 'high') ctx.difficulty = difficulty;
      ctx.strategyMemory = memory.get(seat);
      let plan;
      const original = Math.random;
      Math.random = ev.seededRandom(seed * 257 + (ctx.actionHistory?.length || 0) * 4 + seat);
      try {
        const action = await engine.findSmartPlay(hand, trick, free, level, ctx, undefined, p => { plan = p; }, () => {}, { useModel: false });
        if (plan) memory.set(seat, { ...plan, afterAction: (ctx.actionHistory?.length || 0) + 1,
          executed: action ? action.type + ':' + action.rank + ':' + action.cards.length : 'PASS' });
        return action;
      } finally {
        Math.random = original;
      }
    };
  }

  (async () => {
    for (let index = workerIndex; index < deals; index += workerCount) {
      for (const level of levels) {
        const seed = seedBase + (level - 2) * 100000 + index;
        const hands = ev.shuffledDeal(seed);
        for (const baseline of baselines) {
          // A single crashing game must not void the whole tournament: report
          // it and keep going, so the win-rate sample stays usable.
          let asTeam0, asTeam1;
          try {
            asTeam0 = await ev.simulatePolicyRound(hands, level, [makePolicy(candidate, seed), makePolicy(baseline, seed)]);
          } catch (error) {
            parentPort.postMessage({ level, seed, baseline, crash: String(error?.message || error).slice(0, 200) });
            continue;
          }
          try {
            asTeam1 = await ev.simulatePolicyRound(hands, level, [makePolicy(baseline, seed), makePolicy(candidate, seed)]);
          } catch (error) {
            parentPort.postMessage({ level, seed, baseline, crash: String(error?.message || error).slice(0, 200) });
            continue;
          }
          const outcomes = [
            { won: asTeam0.winnerTeam === 0, levelDelta: Math.round(asTeam0.rewardForTeam0 * 3), partnerRank: asTeam0.partnerRank, steps: asTeam0.steps },
            { won: asTeam1.winnerTeam === 1, levelDelta: -Math.round(asTeam1.rewardForTeam0 * 3), partnerRank: asTeam1.partnerRank, steps: asTeam1.steps },
          ];
          parentPort.postMessage({ level, seed, baseline, outcomes });
        }
      }
    }
  })().catch(error => { throw error; });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
