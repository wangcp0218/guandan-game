import assert from 'node:assert/strict';
import test from 'node:test';
import { DIFFICULTY_PROFILES, normalizeDifficulty, resolveDifficultyProfile } from '../engine/aiDifficulty';

test('difficulty profiles increase in search budget from low to high', () => {
  const { low, normal, high } = DIFFICULTY_PROFILES;
  assert.ok(low.budgetMs < normal.budgetMs && normal.budgetMs < high.budgetMs);
  assert.ok(low.maxSamples < normal.maxSamples && normal.maxSamples < high.maxSamples);
  // Aggression: low passes more (positive bias), high contests more (negative).
  assert.ok(low.passBias > 0);
  assert.equal(normal.passBias, 0);
  assert.ok(high.passBias < 0);
  // Low tier skips the heavy pipeline entirely; normal/high run it.
  assert.equal(low.lightweight, true);
  assert.equal(normal.lightweight, false);
  assert.equal(high.lightweight, false);
});

test('resolveDifficultyProfile defaults to normal for unknown/undefined', () => {
  assert.equal(resolveDifficultyProfile(undefined), DIFFICULTY_PROFILES.normal);
  assert.equal(resolveDifficultyProfile('normal'), DIFFICULTY_PROFILES.normal);
  assert.equal(resolveDifficultyProfile('low'), DIFFICULTY_PROFILES.low);
  assert.equal(resolveDifficultyProfile('high'), DIFFICULTY_PROFILES.high);
});

test('normalizeDifficulty keeps known tiers and falls back to normal', () => {
  assert.equal(normalizeDifficulty('low'), 'low');
  assert.equal(normalizeDifficulty('high'), 'high');
  assert.equal(normalizeDifficulty('normal'), 'normal');
  assert.equal(normalizeDifficulty('bogus'), 'normal');
  assert.equal(normalizeDifficulty(undefined), 'normal');
  assert.equal(normalizeDifficulty(123), 'normal');
});
