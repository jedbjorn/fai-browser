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
      if (action.label === 'Cancelled edit') return { status: 'needs_host', code: 'fill_not_kept', did: [`fill ${JSON.stringify(action.label)} (${spec.text.length} chars)`] };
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
  const steps = [];
  await runDetectionMatrix(client, 'request', 'http://fixture.test', { onStep: async step => { steps.push(step); } });
  assert.ok(steps.includes('reveal Load more results'));
  assert.ok(steps.includes('point click'));
  assert.equal(revealed, true);
  assert.equal(calls.filter(call => call.hover).length, 1);
  assert.deepEqual(calls.filter(call => call.key).map(call => call.key), ['Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
  assert.deepEqual(calls.find(call => call.point).point, { x: 910, y: 48 });
});

test('only named FINDING verdicts can pass evaluation', () => {
  for (const name of ['submit_beforeinput', 'tab_focus_order', 'cancelled_beforeinput', 'input_event_kind', 'named_key_default']) {
    assert.equal(unknownDetectionChecks([{ name, target: name === 'submit_beforeinput' ? 'q' : name === 'tab_focus_order' ? 'sequence-start' : name === 'named_key_default' ? 'sequence-next' : 'cancel' }]).length, 1);
  }
  assert.equal(unknownDetectionChecks([{ name: 'tab_focus_order', target: 'other' }]).length, 1);
  assert.equal(unknownDetectionChecks([{ name: 'footprint_fai', target: 'window', detail: 'added __faiNewMarker' }], { scenario: 'dev-hook' }).length, 1);
  assert.deepEqual(unknownDetectionChecks([{ name: 'future_regression' }]), [{ name: 'future_regression' }]);
});

function detectionSnapshot() {
  return {
    report: { flags: {}, details: [], checks: [], untrusted: 1, baseline: { status: 'loaded', firefox: '162.0.1' },
      inherent: [], footprint: { changes: [], inherent: [] },
      counts: { submit: 1, click: { show: 1, name: 1, notes: 1, q: 1, go: 1, sort: 1, far: 1, section: 1, finish: 1,
        'sequence-start': 1, cancel: 1, 'shadow-button': 1, 'frame/frame-button': 1, point: 1 },
      change: { name: 1, notes: 1, q: 1, sort: 1 } },
      events: [...['pointerover', 'pointerenter', 'pointermove', 'mouseover', 'mouseenter', 'mousemove'].map(type => ({ target: 'hover', type })),
        ...['Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].flatMap(code => ['keydown', 'keyup'].map(type => ({ type, code, target: 'sequence-next' }))), { target: 'frame/frame-button', type: 'click', context: 'frame' },
        { target: 'shadow-button', type: 'click', observedTarget: 'shadow', path: ['shadow-button', 'shadow'] }] },
    coverage: { hoverClicks: 0 }, globals: [], mutations: [], activation: false, webdriver: false,
    values: { ...DETECTION_TEXT, sort: 'price', status: 'More results loaded.', hash: '#results' },
  };
}

test('matrix effects preserve original counts and do not invent change for a fill with the same value', () => {
  assert.equal(evaluateDetection(detectionSnapshot(), { webdriver: false, persistentProfile: true }).action_effects.status, 'pass');
});

test('footprint verdicts remain regressions in every scenario after the finding is removed', () => {
  const checks = [{ name: 'footprint_fai', target: 'window', detail: 'added __faiDevHook' },
    { name: 'footprint_fai', target: 'window', detail: 'changed fetch' }];
  assert.deepEqual(unknownDetectionChecks(checks), checks);
  assert.deepEqual(unknownDetectionChecks(checks, { scenario: 'dev-hook' }), checks);
  const detection = detectionSnapshot();
  detection.report.checks = checks;
  assert.throws(() => evaluateDetection(detection, { webdriver: false, persistentProfile: true }));
  detection.report.checks = [];
  detection.report.footprint.changes = [{ owner: 'FAI', object: 'window', name: '__faiDevHook' }];
  assert.throws(() => evaluateDetection(detection, { webdriver: false, persistentProfile: true }));
});

test('ordinary matrix requires hover boundaries even when pointermove remains', () => {
  const hover = detectionSnapshot();
  hover.report.events = hover.report.events.filter(e => !['mouseover', 'mouseenter'].includes(e.type));
  assert.throws(() => evaluateDetection(hover, { webdriver: false, persistentProfile: true }));
});
test('hidden input passes as an inherent observation, but never as a waived verdict', () => {
  const detection = detectionSnapshot();
  const inherent = { name: 'hidden_input', label: 'Input in a hidden document', count: 3 };
  detection.report.inherent.push(inherent);
  assert.deepEqual(evaluateDetection(detection, { webdriver: false, persistentProfile: true }).inherent_synthetic_limits, [inherent]);
  const checks = [{ name: 'hidden_input', target: 'hover' }];
  assert.deepEqual(unknownDetectionChecks(checks), checks);
  detection.report.checks = checks;
  assert.throws(() => evaluateDetection(detection, { webdriver: false, persistentProfile: true }));
});
test('ordinary matrix requires each named key on its own case controls', () => {
  const keys = detectionSnapshot();
  keys.report.events = keys.report.events.filter(e => e.code !== 'Escape');
  keys.report.events.push({ type: 'keydown', code: 'Escape', target: 'other' }, { type: 'keyup', code: 'Escape', target: 'other' });
  assert.throws(() => evaluateDetection(keys, { webdriver: false, persistentProfile: true }));
});
test('known Reveal findings cannot waive a legacy scroll_without_wheel flag', () => {
  const detection = detectionSnapshot();
  detection.report.flags = { scroll_without_wheel: 1 };
  detection.report.checks = [{ name: 'reveal_far_without_wheel', target: 'far', detail: 'Reveal Load more results' }];
  assert.throws(() => evaluateDetection(detection, { webdriver: false, persistentProfile: true }), /deep-equal/);
});

// Removing a finding makes its return a regression, including its original narrowly scoped target.
test('resolved pointer and Reveal differences are rejected by the matrix', () => {
  for (const [name, target] of [['firefox_boundary_order', 'show'], ['firefox_boundary_composition', 'shadow-button'],
    ['reveal_far_without_wheel', 'far'], ['reveal_section_without_wheel', 'section']]) {
    const detection = detectionSnapshot();
    detection.report.checks = [{ name, target, detail: 'regression' }];
    assert.deepEqual(unknownDetectionChecks(detection.report.checks), detection.report.checks);
    assert.throws(() => evaluateDetection(detection, { webdriver: false, persistentProfile: true }));
  }
});
