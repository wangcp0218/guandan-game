import type { AiDifficulty } from '../../../shared/types';

/**
 * Pure-local difficulty profiles. Every tier runs the same local decision
 * pipeline (`findSmartPlay` with `useModel=false`); tiers only change how much
 * search/simulation budget is spent and how eager the AI is to contest.
 *
 * - `budgetMs` / `maxSamples`: passed to `analyzeDecision` (endgame rollout).
 * - `forecastMs`: budget for the one-trick `forecastTrick` estimate.
 * - `planningMs` / `twoTricks`: two-trick forecast window (heavy; high only).
 * - `passBias`: added to the PASS score. Positive => passes more (weaker /
 *   less aggressive); negative => contests more (stronger / more aggressive).
 */
export interface DifficultyProfile {
  budgetMs: number;
  maxSamples: number;
  forecastMs: number;
  planningMs: number;
  twoTricks: boolean;
  passBias: number;
  /** Monte-Carlo sample caps for the one-trick forecast and the two-trick
   * planner. The wall-clock deadline stays the binding constraint; the cap
   * only stops unbounded sampling when time remains. The old hardcoded 8
   * left the high-tier budgets largely unused (high variance, coarse
   * gain thresholds). */
  forecastSamples: number;
  twoTrickSamples: number;
  /** When true the tier skips the heavy analysis/rollout pipeline entirely and
   * plays the fast heuristic — the cheapest, weakest tier. */
  lightweight: boolean;
}

export const DIFFICULTY_PROFILES: Record<AiDifficulty, DifficultyProfile> = {
  low: {
    budgetMs: 40, maxSamples: 12, forecastMs: 30, planningMs: 0, twoTricks: false, passBias: 120,
    forecastSamples: 8, twoTrickSamples: 8, lightweight: true,
  },
  normal: {
    budgetMs: 800, maxSamples: 256, forecastMs: 150, planningMs: 800, twoTricks: false, passBias: 0,
    forecastSamples: 8, twoTrickSamples: 8, lightweight: false,
  },
  high: {
    budgetMs: 1500, maxSamples: 384, forecastMs: 250, planningMs: 1500, twoTricks: true, passBias: -60,
    forecastSamples: 32, twoTrickSamples: 24, lightweight: false,
  },
};

export function resolveDifficultyProfile(difficulty: AiDifficulty | undefined): DifficultyProfile {
  return DIFFICULTY_PROFILES[difficulty ?? 'normal'] ?? DIFFICULTY_PROFILES.normal;
}

export function normalizeDifficulty(value: unknown): AiDifficulty {
  return value === 'low' || value === 'high' ? value : 'normal';
}
