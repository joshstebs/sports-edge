import assert from 'node:assert/strict';
import test from 'node:test';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { calibrationRouter } from '../src/routes/calibration.js';

type RouteLayer = {
  route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] };
};

function check(role?: 'admin' | 'tester') {
  const layers = (calibrationRouter as unknown as { stack: RouteLayer[] }).stack;
  const route = layers.find((layer) => layer.route?.path === '/refresh' && layer.route.methods.post)?.route;
  assert.ok(route, 'Missing POST /refresh');
  assert.equal(route.stack.length, 3, 'Calibration refresh must have auth, role guard and handler');
  const [authenticate, authorize] = route.stack.slice(0, 2).map((layer) => layer.handle);
  const req = { auth: role ? { userId: role + '-id', username: role, role, issuedAt: 1, expiresAt: 9999999999 } : undefined } as Request;
  let statusCode: number | undefined;
  let nextCount = 0;
  const res = { status(code: number) { statusCode = code; return this; }, json() { return this; } } as unknown as Response;
  const next = (() => { nextCount += 1; }) as NextFunction;
  authenticate(req, res, next);
  if (nextCount === 1) authorize(req, res, next);
  return { statusCode, nextCount };
}

test('manual calibration refresh (paid odds calls) is admin-only', () => {
  assert.deepEqual(check(), { statusCode: 401, nextCount: 0 });
  assert.deepEqual(check('tester'), { statusCode: 403, nextCount: 1 });
  assert.deepEqual(check('admin'), { statusCode: undefined, nextCount: 2 });
});
