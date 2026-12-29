import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assertObservationCeilings } from './helpers/observation-counts.js';

test('receipt-only clearing retains no raw full-observation cache', async () => {
  const source = await readFile(new URL('../extension/page.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /lastFullObservation/);
});
test('reference documents popups arriving after the read and stale earlier acts', async () => {
  const source = await readFile(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
  assert.match(source, /A popup that appears after the page read is handled by the next observe or act; an act against the earlier revision returns `stale`\./);
});
test('light observation ceilings reject one extra walk for every measured command', () => {
  for (const light of [0, 1, 6, 7]) {
    assert.throws(() => assertObservationCeilings({ calls: 1, full: 1, light: light + 1 }, { calls: 1, full: 1, light }));
  }
});
