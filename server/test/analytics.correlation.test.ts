import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bivariateNormalCdf,
  classifyDependency,
  copulaJointProbability,
  estimateDependency,
  independentJointProbability,
  jointProbabilityBounds,
  parlayCorrelationReport,
  pearsonCorrelation,
  phiFromBinary,
  type ParlayLeg,
} from '../src/lib/analytics/correlation.js';

const close = (actual: number, expected: number, tolerance: number, message?: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? ''} expected ${expected} +/- ${tolerance}, got ${actual}`);

function leg(overrides: Partial<ParlayLeg> & Pick<ParlayLeg, 'id' | 'market'>): ParlayLeg {
  return {
    eventId: 'game-1',
    sport: 'mlb',
    side: 'over',
    probability: 0.5,
    ...overrides,
  };
}

test('Pearson and phi correlations match hand calculations', () => {
  close(pearsonCorrelation([1, 2, 3], [2, 4, 6]), 1, 1e-12);
  close(pearsonCorrelation([1, 2, 3], [6, 4, 2]), -1, 1e-12);
  // 30 both, 10 only A, 10 only B, 50 neither.
  const a: (0 | 1)[] = [...Array(40).fill(1), ...Array(60).fill(0)] as (0 | 1)[];
  const b: (0 | 1)[] = [...Array(30).fill(1), ...Array(10).fill(0), ...Array(10).fill(1), ...Array(50).fill(0)] as (0 | 1)[];
  close(phiFromBinary(a, b).phi, (30 * 50 - 10 * 10) / Math.sqrt(40 * 60 * 40 * 60), 1e-9);
});

test('Frechet bounds bracket any possible dependence', () => {
  const bounds = jointProbabilityBounds(0.7, 0.8);
  close(bounds.low, 0.5, 1e-12, 'max(0, pA+pB-1)');
  close(bounds.high, 0.7, 1e-12, 'min(pA,pB)');
  const independent = independentJointProbability(0.7, 0.8);
  assert.ok(independent >= bounds.low && independent <= bounds.high, 'independence lives inside the bounds');
});

test('bivariate normal CDF behaves at the known anchor points', () => {
  close(bivariateNormalCdf(0, 0, 0), 0.25, 1e-7, 'independent quadrants');
  // Analytic anchor for the origin: 1/4 + arcsin(rho) / (2*pi).
  for (const rho of [0.5, -0.99, 0.99]) {
    close(bivariateNormalCdf(0, 0, rho), 0.25 + Math.asin(rho) / (2 * Math.PI), 0.005, `origin at rho=${rho}`);
  }
  // Symmetry of the joint distribution.
  close(bivariateNormalCdf(-1.2, -0.4, 0.3), bivariateNormalCdf(-0.4, -1.2, 0.3), 1e-6, 'argument symmetry');
});

test('copula joint probability stays inside Frechet bounds for any rho', () => {
  for (const rho of [-0.9, -0.4, 0, 0.4, 0.9]) {
    const result = copulaJointProbability(0.6, 0.55, rho);
    assert.ok(result.joint >= result.bounds.low - 1e-6, `lower bound violated at rho=${rho}`);
    assert.ok(result.joint <= result.bounds.high + 1e-6, `upper bound violated at rho=${rho}`);
    assert.equal(result.rho, rho, 'the assumed correlation is always reported');
  }
  const positive = copulaJointProbability(0.6, 0.55, 0.6);
  const independent = copulaJointProbability(0.6, 0.55, 0);
  assert.ok(positive.joint > independent.joint, 'positive dependence raises the joint probability');
});

test('structural dependency rules classify each relationship', () => {
  const duplicate = classifyDependency(
    leg({ id: 'a', market: 'totalBases', playerId: 'p1' }),
    leg({ id: 'b', market: 'totalBases', playerId: 'p1' }),
  );
  assert.equal(duplicate.kind, 'duplicate');

  const opposing = classifyDependency(
    leg({ id: 'a', market: 'totalBases', playerId: 'p1', side: 'over' }),
    leg({ id: 'b', market: 'totalBases', playerId: 'p1', side: 'under' }),
  );
  assert.equal(opposing.kind, 'opposing');
  assert.equal(opposing.direction, -1);

  const implication = classifyDependency(
    leg({ id: 'a', market: 'homeRuns', playerId: 'p1', probability: 0.3 }),
    leg({ id: 'b', market: 'hits', playerId: 'p1', probability: 0.8 }),
  );
  assert.equal(implication.kind, 'logical-implication');
  close(implication.impliedJoint ?? 0, 0.3, 1e-12, 'a home run implies a hit');

  const shared = classifyDependency(
    leg({ id: 'a', market: 'points', team: 'TOR', playerId: 'p1' }),
    leg({ id: 'b', market: 'rebounds', team: 'TOR', playerId: 'p2' }),
  );
  assert.equal(shared.kind, 'shared-driver');

  const unknown = classifyDependency(
    leg({ id: 'a', market: 'points', playerId: 'p1' }),
    leg({ id: 'b', market: 'assists', playerId: 'p2' }),
  );
  assert.equal(unknown.kind, 'same-game-unknown');
  assert.equal(unknown.direction, 0, 'no direction is invented for an unrecognised pair');

  const independent = classifyDependency(
    leg({ id: 'a', market: 'points', eventId: 'game-1' }),
    leg({ id: 'b', market: 'points', eventId: 'game-2' }),
  );
  assert.equal(independent.kind, 'independent');
});

test('duplicate legs block a slip, correlated same-game legs warn', () => {
  const duplicate = parlayCorrelationReport([
    leg({ id: 'a', market: 'totalBases', playerId: 'p1' }),
    leg({ id: 'b', market: 'totalBases', playerId: 'p1' }),
  ]);
  assert.equal(duplicate.level, 'blocking');
  assert.ok(duplicate.warnings.some((warning) => warning.includes('Duplicate')));

  const correlated = parlayCorrelationReport([
    leg({ id: 'a', market: 'points', playerId: 'p1' }),
    leg({ id: 'b', market: 'assists', playerId: 'p2' }),
  ]);
  assert.equal(correlated.level, 'warning');
  assert.equal(correlated.requiresCorrelationPricing, true);
  assert.match(correlated.explanation, /assumes independence/);
  assert.ok(correlated.bounds.width >= 0);

  const separate = parlayCorrelationReport([
    leg({ id: 'a', market: 'points', eventId: 'game-1' }),
    leg({ id: 'b', market: 'points', eventId: 'game-2' }),
  ]);
  assert.equal(separate.level, 'none');
  assert.equal(separate.requiresCorrelationPricing, false);
});

test('empirical dependency needs a real sample before it is usable', () => {
  const thin = estimateDependency([1, 0, 1, 0, 1, 0], [1, 0, 1, 0, 1, 0]);
  assert.equal(thin.usable, false);
  assert.match(thin.explanation, /too few/);

  const a = Array.from({ length: 60 }, (_, index) => (index % 2 === 0 ? 1 : 0)) as (0 | 1)[];
  const b = Array.from({ length: 60 }, (_, index) => (index % 2 === 0 ? 1 : 0)) as (0 | 1)[];
  const thick = estimateDependency(a, b);
  assert.equal(thick.usable, true);
  close(thick.phi, 1, 1e-9, 'identical series are perfectly dependent');
});
