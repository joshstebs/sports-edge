import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agrestiCoullInterval,
  betaQuantile,
  clopperPearsonInterval,
  meanConfidenceInterval,
  regularizedIncompleteBeta,
  requiredSampleSize,
  tQuantile,
  wilsonInterval,
} from '../src/lib/analytics/intervals.js';
import {
  applyIsotonic,
  applyPlatt,
  brierScore,
  brierSkillScore,
  calibrationReport,
  calibrationSlope,
  expectedCalibrationError,
  fitIsotonic,
  fitPlatt,
  logLoss,
  reliabilityCurve,
  type LabeledPrediction,
} from '../src/lib/analytics/calibration.js';

const close = (actual: number, expected: number, tolerance: number, message?: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? ''} expected ${expected} +/- ${tolerance}, got ${actual}`);

/** Build a dataset with an exact number of wins per probability bin. */
function bin(probability: number, count: number, wins: number): LabeledPrediction[] {
  return Array.from({ length: count }, (_, index) => ({
    probability,
    outcome: (index < wins ? 1 : 0) as 0 | 1,
  }));
}

test('Wilson interval matches its closed form at p = 0.5', () => {
  const interval = wilsonInterval(50, 100);
  close(interval.low, 0.4038, 0.005, 'wilson low');
  close(interval.high, 0.5962, 0.005, 'wilson high');
  assert.equal(interval.estimate, 0.5);
  assert.equal(interval.method, 'wilson');
});

test('the zero-width Wald failure is avoided at 0/8 and 8/8', () => {
  const none = wilsonInterval(0, 8);
  const all = wilsonInterval(8, 8);
  assert.equal(none.low, 0);
  assert.ok(none.high > 0.3, '0/8 must still admit a plausible population rate');
  assert.equal(all.high, 1);
  assert.ok(all.low < 0.7, '8/8 must not be treated as a certainty');
});

test('Clopper-Pearson is exact and always wider than Wilson', () => {
  const exactZero = clopperPearsonInterval(0, 14);
  // Exact upper bound for 0/14 at 95% is 1 - 0.025^(1/14).
  close(exactZero.high, 1 - 0.025 ** (1 / 14), 0.002, 'clopper-pearson 0/14');
  assert.equal(exactZero.low, 0);

  const cp = clopperPearsonInterval(9, 14);
  const wilson = wilsonInterval(9, 14);
  assert.ok(cp.low < wilson.low, 'exact interval must be wider on the low side');
  assert.ok(cp.high > wilson.high, 'exact interval must be wider on the high side');
  assert.ok(cp.low < 9 / 14 && cp.high > 9 / 14);
});

test('Agresti-Coull stays inside the unit interval at the boundaries', () => {
  const interval = agrestiCoullInterval(0, 5);
  assert.ok(interval.low >= 0 && interval.high <= 1);
  assert.ok(interval.high > 0);
});

test('beta helpers agree on exact values', () => {
  close(regularizedIncompleteBeta(0.5, 1, 1), 0.5, 1e-6, 'I_0.5(1,1)');
  close(betaQuantile(0.5, 2, 2), 0.5, 1e-6, 'median of Beta(2,2)');
  close(betaQuantile(0.025, 1, 1), 0.025, 1e-6, 'uniform quantile');
});

test('t quantiles match published critical values', () => {
  close(tQuantile(0.975, 10), 2.228, 0.01, 't(0.975, 10)');
  close(tQuantile(0.975, 30), 2.042, 0.01, 't(0.975, 30)');
  close(tQuantile(0.975, 1000), 1.962, 0.005, 't(0.975, large df)');
});

test('mean interval uses the t distribution and widens as n shrinks', () => {
  const small = meanConfidenceInterval([1, 2, 3]);
  const large = meanConfidenceInterval([1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3]);
  assert.ok(small.low < 2 && small.high > 2);
  assert.ok(large.high - large.low < small.high - small.low, 'more data must narrow the interval');
});

test('required sample size matches the standard worst-case formula', () => {
  assert.equal(requiredSampleSize(0.05), 385);
  assert.equal(requiredSampleSize(0.1), 97);
});

test('Brier and log loss match hand-computed values', () => {
  const samples: LabeledPrediction[] = [
    { probability: 0.9, outcome: 1 },
    { probability: 0.1, outcome: 0 },
  ];
  close(brierScore(samples), 0.01, 1e-9, 'brier');
  const expectedLogLoss = -(Math.log(0.9) + Math.log(0.9)) / 2;
  close(logLoss(samples), expectedLogLoss, 1e-9, 'log loss');
});

test('Brier skill score is 1 for a perfect model and negative when worse than the reference', () => {
  const perfect: LabeledPrediction[] = [
    { probability: 0.99, outcome: 1 },
    { probability: 0.01, outcome: 0 },
  ];
  assert.ok(brierSkillScore(perfect, 0.5) > 0.98);
  const bad: LabeledPrediction[] = [
    { probability: 0.1, outcome: 1 },
    { probability: 0.9, outcome: 0 },
  ];
  assert.ok(brierSkillScore(bad, 0.5) < 0, 'a model worse than the reference must score below zero');
});

test('reliability curve and ECE expose an overconfident model', () => {
  const samples = [...bin(0.9, 100, 70), ...bin(0.1, 100, 30)];
  const curve = reliabilityCurve(samples, 10);
  const ece = expectedCalibrationError(curve);
  close(ece, 0.2, 0.02, 'ECE for a model that claims 90% and delivers 70%');
});

test('calibration slope detects overconfidence and accepts a calibrated model', () => {
  const overconfident = calibrationSlope([...bin(0.9, 100, 70), ...bin(0.1, 100, 30)]);
  assert.ok(overconfident.slope < 0.8, `expected a slope below 0.8, got ${overconfident.slope}`);

  const calibrated = calibrationSlope([...bin(0.9, 100, 90), ...bin(0.1, 100, 10)]);
  close(calibrated.slope, 1, 0.2, 'calibrated slope');
});

test('calibration report gates on sample size before judging', () => {
  const small = [...bin(0.7, 20, 14)];
  const report = calibrationReport(small, { minSample: 100 });
  assert.equal(report.verdict, 'insufficient-sample');
  assert.match(report.explanation, /at least 100/);

  const overconfident = calibrationReport([...bin(0.9, 100, 70), ...bin(0.1, 100, 30)], { minSample: 100 });
  assert.equal(overconfident.verdict, 'overconfident');
  assert.match(overconfident.explanation, /too extreme/);
});

test('Platt scaling improves log loss on an overconfident model and stays monotone', () => {
  const samples = [...bin(0.9, 100, 60), ...bin(0.6, 100, 40), ...bin(0.3, 100, 30)];
  const model = fitPlatt(samples);
  assert.equal(model.converged, true);
  assert.ok(model.logLoss <= logLoss(samples) + 1e-9, 'fitted model must not be worse than raw probabilities');

  const raw = [0.2, 0.4, 0.6, 0.8];
  const calibrated = raw.map((p) => applyPlatt(model, p));
  for (let i = 1; i < calibrated.length; i++) {
    assert.ok(calibrated[i] >= calibrated[i - 1], 'Platt output must be monotone in the raw probability');
  }
  // The model claimed 90% and delivered 60%, so the calibrated value must fall.
  assert.ok(applyPlatt(model, 0.9) < 0.9);
  assert.ok(calibrated.every((p) => p > 0 && p < 1));
});

test('isotonic regression is monotone and leaves already-calibrated data alone', () => {
  const samples = [...bin(0.2, 50, 10), ...bin(0.5, 50, 25), ...bin(0.8, 50, 40)];
  const model = fitIsotonic(samples);
  const values = model.blocks.map((block) => block.value);
  for (let i = 1; i < values.length; i++) assert.ok(values[i] >= values[i - 1], 'isotonic blocks must be non-decreasing');
  close(applyIsotonic(model, 0.5), 0.5, 0.03, 'isotonic identity on calibrated data');
  // Outside the fitted range the model is flat rather than extrapolating.
  assert.equal(applyIsotonic(model, 0.01), applyIsotonic(model, 0.2));
});
