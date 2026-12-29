import test from 'node:test';
import assert from 'node:assert/strict';
import { runDetectionMatrix, evaluateDetection, DETECTION_TEXT } from '../scripts/detection-matrix.mjs';
import { unknownDetectionChecks } from '../scripts/detection-findings.mjs';

test('the matrix uses Reveal, standalone hover, named keys, screenshot point, frame and shadow offers', async () => {
  let revision = 0;
  let revealed = false;
  const calls = [];
  const actions = [
    { type: 'navigate_allowed_url', url: 'http://fixture.test/detector.html' },
    ...['+ Show details', 'Hover sample', 'Shadow sample', 'Frame sample', 'Load more results', 'Jump to results', 'Finish detection report'].map(label => ({ type: 'click', label })),
    ...[['name', 'Full name'], ['notes', 'Notes']].map(([suppliedName, label]) => ({ type: 'fill_supplied_text', suppliedName, label })),
    ...['Search', 'Sequence start', 'Cancelled edit'].map(label => ({ type: 'fill', label })),
    { type: 'select', label: 'Sort by', value: 'price' }, { type: 'scroll', direction: 'down' }, { type: 'scroll', direction: 'up' },
  ].map((action, id) => ({ ...action, id: String(id) }));
  const client = {
    async observe() {
      return { state: 'ok', revision: String(++revision), screenshot: '/fixture.jpg', image: { width: 1000, height: 800 },
        actions: actions.map(action => action.label === 'Load more results' && !revealed ? { ...action, type: 'reveal' } : action) };
    },
    async act(spec) {
      calls.push(spec);
      if (spec.key) return { status: 'acted', did: [`press ${spec.key}`] };
      if (spec.point) return { status: 'acted', did: ['click "Point sample"'] };
      const action = actions.find(action => action.id === spec.actionId);
      const label = JSON.stringify(action.label);
      let did;
      if (action.label === 'Load more results' && !revealed) { revealed = true; did = `reveal ${label}`; }
      else did = {
        navigate_allowed_url: `open ${action.url}`, click: `${spec.hover ? 'hover' : 'click'} ${label}`,
        fill_supplied_text: `fill ${label} with supplied ${action.suppliedName}`, fill: `fill ${label} (${spec.text?.length} chars)`,
        select: `select ${JSON.stringify(action.value)} in ${label}`, scroll: 'scroll',
      }[action.type];
      return { status: 'acted', did: [did, ...(spec.submit ? [`press Enter in ${label}`] : [])] };
    },
  };
  await runDetectionMatrix(client, 'request', 'http://fixture.test');
  assert.equal(revealed, true);
  assert.equal(calls.filter(call => call.hover).length, 1);
  assert.deepEqual(calls.filter(call => call.key).map(call => call.key), ['Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
  assert.deepEqual(calls.find(call => call.point).point, { x: 910, y: 48 });
});

test('only named FINDING verdicts can pass evaluation', () => {
  assert.deepEqual(unknownDetectionChecks([{ name: 'tab_focus_order', target: 'sequence-start' }]), []);
  assert.equal(unknownDetectionChecks([{ name: 'tab_focus_order', target: 'other' }]).length, 1);
  assert.equal(unknownDetectionChecks([{ name: 'footprint_fai', target: 'window', detail: 'added __faiNewMarker' }]).length, 1);
  assert.deepEqual(unknownDetectionChecks([{ name: 'future_regression' }]), [{ name: 'future_regression' }]);
});

test('matrix effects preserve original counts and do not invent change for a fill with the same value', () => {
  const detection = {
    report: { flags: {}, details: [], checks: [], untrusted: 1, baseline: { status: 'loaded', firefox: '162.0.1' },
      inherent: [], footprint: { changes: [], inherent: [] },
      counts: { submit: 1, click: { show: 1, name: 1, notes: 1, q: 1, go: 1, sort: 1, far: 1, section: 1, finish: 1,
        'sequence-start': 1, cancel: 1, 'shadow-button': 1, 'frame/frame-button': 1, point: 1 },
      change: { name: 1, notes: 1, q: 1, sort: 1, cancel: 1 } },
      events: [{ target: 'hover', type: 'pointermove' }, { target: 'frame/frame-button', type: 'click', context: 'frame' },
        { target: 'shadow-button', type: 'click', observedTarget: 'shadow', path: ['shadow-button', 'shadow'] }] },
    coverage: { hoverClicks: 0 }, globals: [], mutations: [], activation: false, webdriver: false,
    values: { ...DETECTION_TEXT, sort: 'price', status: 'More results loaded.', hash: '#results' },
  };
  assert.equal(evaluateDetection(detection, { webdriver: false, persistentProfile: true }).action_effects.status, 'pass');
});
