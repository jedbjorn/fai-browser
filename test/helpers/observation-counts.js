import assert from 'node:assert/strict';

export function assertObservationCeilings(counts, expected) {
  for (const kind of ['calls', 'full', 'light']) assert.ok(counts[kind] <= expected[kind], `${kind}: ${JSON.stringify(counts)}`);
}
