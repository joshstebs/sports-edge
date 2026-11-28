import test from 'node:test';
import assert from 'node:assert/strict';
import { impliedProbability, removeVig } from '../src/lib/devig.js';

const closeTo = (actual: number | null, expected: number, tolerance = 1e-6) => {
  assert.ok(actual != null, 'expected a probability');
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected}, got ${actual}`);
};

test('American odds convert to implied probability', () => {
  closeTo(impliedProbability(-110), 110 / 210);
  closeTo(impliedProbability(150), 100 / 250);
  assert.equal(impliedProbability(0), null);
  assert.equal(impliedProbability(null), null);
});

test('a balanced -110/-110 market devigs to 50/50 with the book vig reported', () => {
  const market = removeVig(-110, -110);
  assert.equal(market.available, true);
  closeTo(market.a, 0.5);
  closeTo(market.b, 0.5);
  closeTo(market.overround, 220 / 210);
  closeTo(market.vigPct, 4.76);
});

test('proportional, additive and power all sum to one on an unbalanced market', () => {
  for (const method of ['proportional', 'additive', 'power'] as const) {
    const market = removeVig(-200, 170, method);
    assert.equal(market.available, true, method);
    closeTo((market.a ?? 0) + (market.b ?? 0), 1, 1e-5);
  }
});

test('the power method moves less probability onto the longshot than proportional', () => {
  const proportional = removeVig(-200, 170, 'proportional');
  const power = removeVig(-200, 170, 'power');
  assert.ok((power.a ?? 0) > (proportional.a ?? 0), 'favourite is stronger after power devig');
  assert.ok((power.b ?? 0) < (proportional.b ?? 0), 'underdog is weaker after power devig');
});

test('missing or zero prices never produce a fabricated probability', () => {
  for (const [a, b] of [[null, -110], [-110, undefined], [0, -110], [-110, 0]] as const) {
    const market = removeVig(a as number | null, b as number | null);
    assert.equal(market.available, false);
    assert.equal(market.a, null);
    assert.equal(market.b, null);
    assert.ok(market.reason);
  }
});
