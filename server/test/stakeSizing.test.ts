import test from 'node:test';
import assert from 'node:assert/strict';
import { decimalNetOdds, kellyStake } from '../src/lib/stakeSizing.js';

const closeTo = (actual: number | null, expected: number, tolerance = 1e-6) => {
  assert.ok(actual != null, 'expected a number');
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected}, got ${actual}`);
};

test('even-money is a decimal net of 1.0', () => {
  closeTo(decimalNetOdds(100), 1);
  closeTo(decimalNetOdds(-110), 100 / 110);
  assert.equal(decimalNetOdds(0), null);
});

test('a genuine edge produces a quarter-Kelly stake inside the cap', () => {
  // p = 0.60 at +100: full Kelly = (0.6*1 - 0.4)/1 = 0.20, quarter = 0.05.
  const stake = kellyStake(0.6, 100);
  assert.equal(stake.available, true);
  closeTo(stake.fullKelly, 0.2);
  closeTo(stake.fractionalKelly, 0.05);
  closeTo(stake.stakePct, 0.02);
  assert.equal(stake.capped, true, '2% cap must reduce a 5% quarter-Kelly suggestion');
  closeTo(stake.edgePct, 10, 0.05);
});

test('a large edge is still capped so one model output cannot size a huge bet', () => {
  const stake = kellyStake(0.75, 150);
  assert.equal(stake.available, true);
  assert.ok((stake.fullKelly ?? 0) > 0.1);
  assert.equal(stake.stakePct, 0.02);
  assert.equal(stake.capped, true);
});

test('no edge means a zero stake, not an error', () => {
  // p = 0.50 at -110 is a losing proposition after the vig.
  const stake = kellyStake(0.5, -110);
  assert.equal(stake.available, true);
  assert.equal(stake.fullKelly, 0);
  assert.equal(stake.stakePct, 0);
  assert.ok((stake.edgePct ?? 0) < 0);
});

test('missing inputs fail closed with a stated reason', () => {
  for (const [probability, odds] of [[null, -110], [0.6, null], [1, 100], [0, 100], [Number.NaN, 100]] as const) {
    const stake = kellyStake(probability as number | null, odds as number | null);
    assert.equal(stake.available, false);
    assert.equal(stake.stakePct, null);
    assert.ok(stake.reason);
  }
});

test('a custom fraction and cap are honoured', () => {
  const half = kellyStake(0.6, 100, { fraction: 0.5, capPct: 0.1 });
  closeTo(half.fractionalKelly, 0.1);
  closeTo(half.stakePct, 0.1);
  assert.equal(half.capped, false);
});
