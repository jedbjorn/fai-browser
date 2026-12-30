import assert from 'node:assert/strict';
import { DETECTION_FINDINGS, unknownDetectionChecks } from './detection-findings.mjs';
import { directResult } from '../src/result.js';

export const DETECTION_TEXT = {
  name: 'Ada Lovelace-Byron',
  notes: 'Window seat, please; arriving late (after 22:00) with two bags & a stroller.',
  query: 'Flights to Oslo',
};

export function assertDetectionReceipt(response, action, { submit = false, text = '', hover = false } = {}) {
  const receipt = directResult(response?.result ?? response);
  assert.ok(['acted', 'completed'].includes(receipt.status),
    `${action.description}: ${JSON.stringify(response).slice(0, 500)}`);
  const expected = submit ? 2 : 1;
  assert.equal(receipt.did?.length, expected, `${action.description}: missing or extra action receipts`);
  // Offers describe a choice; did echoes what ran (a fill's length, never its value). Check that receipt's contract.
  const label = JSON.stringify(String(action.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 80));
  const intended = {
    navigate_allowed_url: `open ${action.url}`,
    click: `${hover ? 'hover' : 'click'} ${label}`,
    reveal: `reveal ${label}`,
    fill_supplied_text: `fill ${label} with supplied ${action.suppliedName}`,
    fill: `fill ${label} (${text.length} chars)`,
    select: `select ${JSON.stringify(action.optionLabel ?? action.value)} in ${label}`,
    scroll: 'scroll',
  }[action.type];
  assert.ok(intended, `unsupported detection action: ${action.type}`);
  assert.equal(receipt.did[0], intended, `${action.description}: receipt did another action`);
  if (submit) assert.equal(receipt.did[1], `press Enter in ${label}`);
}

/** Drive the local detector through normal agent-direct observe/act calls. The fixture posts the report on Finish. */
export async function runDetectionMatrix(client, requestId, origin, { onStep = async () => {} } = {}) {
  const detectorUrl = `${origin}/detector.html`;
  const suppliedText = DETECTION_TEXT;
  const offered = await client.observe({ requestId, allowedUrls: [detectorUrl], suppliedText });
  const go = (offered.actions ?? []).find(action => action.type === 'navigate_allowed_url' && action.url === detectorUrl);
  assert.ok(go, 'a navigate action to the local detector');
  const landed = await client.act({ requestId, revision: offered.revision, actionId: go.id, waitMs: 20_000 });
  assertDetectionReceipt(landed, go);
  let page = await client.observe({ requestId, suppliedText });
  assert.equal(page.state, 'ok', JSON.stringify(page).slice(0, 400));

  async function act(match, extra = {}, direction) {
    let actions = page.actions ?? [];
    const matches = item => Object.entries(match).every(([key, value]) => item[key] === value);
    let action = actions.find(matches);
    // Reveal changes presentation before a fresh offer is chosen. Explicit wheel scrolls remain a separate case
    // and a fallback for targets not yet discovered on a small viewport.
    for (let remaining = 12; !action && direction && remaining > 0; remaining--) {
      const reveal = actions.find(item => item.type === 'reveal' && item.label === match.label);
      if (reveal) {
        await onStep(`reveal ${match.label}`);
        const revealed = await client.act({ requestId, revision: page.revision, actionId: reveal.id, waitMs: 20_000 });
        assertDetectionReceipt(revealed, reveal);
        page = await client.observe({ requestId, suppliedText });
        actions = page.actions ?? [];
        action = actions.find(matches);
        continue;
      }
      const scroll = actions.find(item => item.type === 'scroll' && item.direction === direction);
      assert.ok(scroll, `a scroll ${direction} toward ${match.label}`);
      await onStep(`scroll ${direction} toward ${match.label}`);
      const moved = await client.act({ requestId, revision: page.revision, actionId: scroll.id, waitMs: 20_000 });
      assertDetectionReceipt(moved, scroll);
      page = await client.observe({ requestId, suppliedText });
      actions = page.actions ?? [];
      action = actions.find(matches);
    }
    assert.ok(action, `${JSON.stringify(match)} among ${JSON.stringify(actions.map(item => ({
      type: item.type, label: item.label, value: item.value, suppliedName: item.suppliedName,
    })))}`);
    await onStep(`${extra.hover ? 'hover' : action.type} ${action.label || action.direction || ''}`);
    const result = await client.act({ requestId, revision: page.revision, actionId: action.id, ...extra, waitMs: 20_000 });
    if (action.type === 'fill' && action.label === 'Cancelled edit') {
      const receipt = directResult(result?.result ?? result);
      assert.equal(receipt.status, 'needs_host', 'a refused edit is not progress');
      assert.equal(receipt.code, 'fill_not_kept');
      assert.deepEqual(receipt.did, [`fill ${JSON.stringify(action.label)} (${extra.text.length} chars)`]);
    } else assertDetectionReceipt(result, action, extra);
    page = await client.observe({ requestId, suppliedText });
    assert.equal(page.state, 'ok', JSON.stringify(page).slice(0, 400));
  }

  await act({ type: 'click', label: '+ Show details' });
  await act({ type: 'fill_supplied_text', suppliedName: 'name', label: 'Full name' });
  await act({ type: 'fill_supplied_text', suppliedName: 'notes', label: 'Notes' });
  await act({ type: 'fill', label: 'Search' }, { text: suppliedText.query, submit: true, commits: false });
  await act({ type: 'select', label: 'Sort by', value: 'price' });
  await act({ type: 'click', label: 'Hover sample' }, { hover: true }, 'down');
  await act({ type: 'fill', label: 'Sequence start' }, { text: 'abcd' }, 'down');
  for (const key of ['Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
    await onStep(`key ${key}`);
    const response = await client.act({ requestId, revision: page.revision, key, waitMs: 20_000 });
    const receipt = directResult(response?.result ?? response);
    assert.equal(receipt.status, 'acted', `named key ${key}: ${JSON.stringify(receipt)}`);
    assert.deepEqual(receipt.did, [`press ${key}`]);
    page = await client.observe({ requestId, suppliedText });
  }
  await act({ type: 'fill', label: 'Cancelled edit' }, { text: 'x' }, 'down');
  await act({ type: 'click', label: 'Shadow sample' }, {}, 'down');
  await act({ type: 'click', label: 'Frame sample' }, {}, 'down');
  page = await client.observe({ requestId, suppliedText, capture: true });
  const image = page.image ?? page.screenshot;
  assert.ok(image?.width > 0 && image?.height > 0, 'point case has screenshot dimensions');
  await onStep('point click');
  const pointed = await client.act({ requestId, revision: page.revision,
    point: { x: Math.round(image.width * 0.91), y: Math.round(image.height * 0.06) }, waitMs: 20_000 });
  const pointReceipt = directResult(pointed?.result ?? pointed);
  assert.equal(pointReceipt.status, 'acted', JSON.stringify(pointReceipt));
  assert.deepEqual(pointReceipt.did, ['click "Point sample"']);
  page = await client.observe({ requestId, suppliedText });
  await act({ type: 'scroll', direction: 'down' });
  await act({ type: 'click', label: 'Load more results' }, {}, 'down');
  await act({ type: 'click', label: 'Jump to results' }, {}, 'up');
  await act({ type: 'click', label: 'Finish detection report' }, {}, 'down');
}

/** Assert the fixture's report and return its portable capability matrix. */
export function evaluateDetection(detection, { webdriver, persistentProfile }) {
  assert.ok(detection && typeof detection === 'object', JSON.stringify(detection));
  assert.deepEqual(detection.report.flags, {}, detection.report.details.join('\n'));
  assert.equal(detection.report.baseline.status, 'loaded', 'the native Firefox baseline is available');
  assert.deepEqual(detection.report.footprint.changes.filter(change => change.owner === 'FAI'), [], 'ordinary session has a FAI descriptor footprint');
  assert.deepEqual(unknownDetectionChecks(detection.report.checks), [], 'unregistered sequence regression');
  assert.ok(detection.report.untrusted > 0, 'content-script events remain honestly untrusted');
  assert.equal(detection.report.counts.submit, 1);
  assert.deepEqual(detection.report.counts.click, {
    show: 1, name: 1, notes: 1, q: 1, go: 1, sort: 1, far: 1, section: 1, finish: 1,
    'sequence-start': 1, cancel: 1, 'shadow-button': 1, 'frame/frame-button': 1, point: 1,
  });
  assert.deepEqual(detection.report.counts.change, { name: 1, notes: 1, q: 1, sort: 1 });
  assert.equal(detection.coverage.hoverClicks, 0, 'standalone hover never presses');
  for (const type of ['pointerover', 'pointerenter', 'pointermove', 'mouseover', 'mouseenter', 'mousemove']) {
    assert.ok(detection.report.events.some(event => event.target === 'hover' && event.type === type), `hover missing ${type}`);
  }
  for (const code of ['Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
    for (const type of ['keydown', 'keyup']) assert.ok(detection.report.events.some(event => event.type === type && event.code === code && ['sequence-start', 'sequence-next'].includes(event.target)), `named key missing ${type}:${code}`);
  }
  assert.ok(detection.report.events.some(event => event.target === 'frame/frame-button' && event.type === 'click' && event.context === 'frame'));
  assert.ok(detection.report.events.some(event => event.target === 'shadow-button' && event.type === 'click' && event.observedTarget === 'shadow' && event.path.includes('shadow')));
  assert.deepEqual(detection.globals, []);
  assert.deepEqual(detection.mutations, []);
  assert.equal(detection.activation, false, 'synthetic events do not manufacture user activation');
  assert.equal(detection.webdriver, webdriver);
  assert.deepEqual(detection.values, {
    name: DETECTION_TEXT.name, notes: DETECTION_TEXT.notes, query: DETECTION_TEXT.query, sort: 'price',
    status: 'More results loaded.', hash: '#results',
  });
  return {
    event_sequences: { status: detection.report.checks.length ? 'known_gaps' : 'pass', avoidable_flags: detection.report.flags,
      findings: [...new Set(detection.report.checks.map(check => check.name))].map(name => ({ name, ...DETECTION_FINDINGS[name] })) },
    native_baseline: detection.report.baseline,
    inherent_synthetic_limits: detection.report.inherent,
    footprint: detection.report.footprint,
    action_effects: { status: 'pass', counts: detection.report.counts },
    isolated_world: { status: 'pass', fai_globals: detection.globals },
    dom_cleanliness: { status: 'pass', mutations: detection.mutations },
    trusted_events: { status: 'inherent_limit', untrusted_events: detection.report.untrusted },
    user_activation: { status: 'inherent_limit', active: detection.activation },
    navigator_webdriver: { status: webdriver ? 'marionette_harness_only' : 'pass', value: detection.webdriver },
    persistent_dev_profile: { status: persistentProfile ? 'pass' : 'later_manual_check' },
  };
}
