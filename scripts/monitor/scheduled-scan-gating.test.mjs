import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(
  new URL('../../.github/workflows/sportsedge-pilot-monitor.yml', import.meta.url),
  'utf8',
);

test('each security scan runs on any delivered schedule event or manual dispatch', () => {
  const steps = [
    'Scan the built frontend for exposed data (scheduled or manual)',
    'Identify dependency advisories (scheduled or manual)',
    'Analyze scoped JavaScript with REA (scheduled or manual)',
  ];
  for (const name of steps) {
    const marker = '      - name: ' + name + '\n';
    const section = workflow.split(marker)[1]?.split('\n      - name: ')[0];
    assert.ok(section, 'Missing scan step: ' + name);
    assert.match(
      section,
      /if: \$\{\{ github\.event_name == 'workflow_dispatch' \|\| github\.event_name == 'schedule' \}\}/,
      'Scheduled runs must not silently skip ' + name,
    );
  }
});

// Automatic monitoring was paused on purpose alongside the pilot pause, so the
// workflow no longer carries cron triggers. This asserts that state instead of
// the old hourly/daily redundancy: if someone re-enables the schedules they must
// do it deliberately, and the step-level `if:` gating above already covers the
// case where schedule events come back.
test('automatic schedules stay paused while manual dispatch remains available', () => {
  assert.match(
    workflow,
    /^on:\n {2}workflow_dispatch:\n/m,
    'Manual dispatch must stay available while automatic monitoring is paused',
  );
  assert.doesNotMatch(
    workflow,
    /cron:/,
    'Automatic monitoring is paused; re-enable cron triggers only deliberately',
  );
});
