// Exercise the static fixture's scorer with hostile traces too: realistic-input passes alone cannot show that
// the detector rejects cross-target borrowing, interleaved keys or a cancelled edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../fixtures/detection/detector.html', import.meta.url), 'utf8');
const scorer = html.slice(html.indexOf('  function sequenceChecks('), html.indexOf('  // Native baseline'));
const check = vm.runInNewContext(`(${scorer.trim()})`);
const event = (type, t, extra = {}) => ({ type, t, timeStamp: t, target: 'button', active: 'button', detail: 1, inputEvent: true, ...extra });
const names = events => Array.from(check(events), item => item.name);
const click = () => ['pointerover', 'pointerenter', 'pointermove', 'pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup', 'click']
  .map((type, i) => event(type, i * 30, { x: 10, y: 20, movementX: 0, movementY: 0 }));

test('a legal per-target click passes, unrelated presses cannot excuse a naked click', () => {
  assert.deepEqual(names(click()), []);
  assert.ok(names([...click().slice(0, -1), event('click', 300, { target: 'other' })]).includes('click_target_sequence'));
});
test('click release order, focus and hold are checked independently', () => {
  const reversed = click();
  [reversed[3].type, reversed[6].type] = [reversed[6].type, reversed[3].type];
  assert.ok(names(reversed).includes('click_order'));
  assert.ok(names(click().map(e => ({ ...e, active: 'other' }))).includes('click_focus'));
  assert.ok(names(click().map(e => ({ ...e, t: e.t / 100, timeStamp: e.t / 100 }))).includes('click_hold'));
});
test('keyup is matched by code even with overlapping keys', () => {
  const keys = [event('keydown', 10, { code: 'KeyA', key: 'a', location: 0 }),
    event('keydown', 40, { code: 'KeyB', key: 'b', location: 0 }),
    event('keyup', 42, { code: 'KeyA', key: 'a', location: 0 }),
    event('keyup', 80, { code: 'KeyB', key: 'b', location: 0 })];
  assert.deepEqual(names(keys), []);
  assert.ok(names([keys[2]]).includes('keyup_without_own_keydown'));
});
test('physical key location, timestamp order and clock intervals are checked', () => {
  assert.ok(names([event('keydown', 10, { code: 'ShiftLeft', location: 0 })]).includes('key_location'));
  assert.ok(names([event('focus', 10), event('blur', 20, { timeStamp: 5 })]).includes('timestamp_order'));
  assert.ok(names([event('focus', 10), event('blur', 20, { timeStamp: 500 })]).includes('timestamp_clock'));
  // A scroll event carries its frame's time: trailing the input dispatched before it, or arriving late, is native.
  for (const type of ['scroll', 'scrollend', 'selectionchange']) {
    const late = names([event('focus', 10), event(type, 20, { timeStamp: 5 }), event('blur', 400, { timeStamp: 30 })]);
    assert.ok(!late.includes('timestamp_order') && !late.includes('timestamp_clock'), type);
  }
});
test('input pairs by field and properties, and cancellation forbids input', () => {
  const before = event('beforeinput', 10, { editable: true, inputType: 'insertText', data: 'a', cancelled: false });
  const input = { ...before, type: 'input', t: 20, timeStamp: 20 };
  assert.deepEqual(names([before, input]), []);
  assert.ok(names([input]).includes('input_without_beforeinput'));
  assert.ok(names([before]).includes('beforeinput_without_input'));
  assert.ok(names([before, { ...input, target: 'other' }]).includes('input_without_beforeinput'));
  assert.ok(names([before, { ...input, data: 'b' }]).includes('input_pair'));
  assert.deepEqual(names([{ ...before, cancelled: true }]), []);
  assert.ok(names([{ ...before, cancelled: true }, input]).includes('cancelled_beforeinput'));
});
test('movement deltas and Tab focus order are checked', () => {
  const move = event('pointermove', 10, { x: 10, y: 10, movementX: 0, movementY: 0 });
  assert.deepEqual(names([move, { ...move, t: 20, timeStamp: 20, x: 20, movementX: 10 }]), []);
  assert.ok(names([move, { ...move, t: 20, timeStamp: 20, x: 20 }]).includes('movement_delta'));
  assert.ok(names([event('keydown', 10, { hidden: true, code: 'Tab', key: 'Tab', location: 0 }),
    event('keyup', 30, { code: 'Tab', key: 'Tab', location: 0 }), event('focus', 35, { target: 'next' })]).includes('tab_focus_order'));
});
const hiddenSource = html.slice(html.indexOf('  function hiddenInputLimits('), html.indexOf('  window.__detector ='));
const hiddenLimits = vm.runInNewContext(`(${hiddenSource.trim()})`);
test('hidden input is an inherent observation, while its sequence is still checked', () => {
  const move = event('pointermove', 10, { hidden: true, x: 10, y: 10, movementX: 0, movementY: 0 });
  assert.deepEqual(names([move]), []);
  assert.deepEqual(JSON.parse(JSON.stringify(hiddenLimits([move]))), [{ name: 'hidden_input', label: 'Input in a hidden document', count: 1 }]);
  assert.deepEqual(Array.from(hiddenLimits([{ ...move, hidden: false }, { ...move, type: 'blur' }, { ...move, type: 'scroll' }])), []);
  assert.ok(names([move, { ...move, t: 20, timeStamp: 20, x: 20 }]).includes('movement_delta'));
});
test('composition properties require a session on the same target', () => {
  assert.ok(names([event('input', 10, { isComposing: true })]).includes('composition_order'));
  assert.ok(names([event('compositionend', 10)]).includes('composition_order'));
  assert.deepEqual(names([event('compositionstart', 10), event('compositionupdate', 20, { isComposing: true }), event('compositionend', 30)]), []);
});
test('native editing defaults and shadow retargeting are observable verdicts', () => {
  const down = event('keydown', 10, { code: 'ArrowRight', key: 'ArrowRight', location: 0, selection: 0, selectionEnd: 0, value: 'abcd' });
  assert.ok(names([down, { ...down, type: 'keyup', t: 40, timeStamp: 40 }]).includes('named_key_default'));
  assert.deepEqual(names([down, { ...down, type: 'keyup', t: 40, timeStamp: 40, selection: 1 }]), []);
  assert.ok(names([event('pointerover', 10, { target: 'shadow-button', listener: 'window', observedTarget: 'shadow-button', path: [] })]).includes('shadow_retargeting'));
});

const native = JSON.parse(await readFile(new URL('../fixtures/detection/native-firefox.json', import.meta.url), 'utf8'));
const compareSource = html.slice(html.indexOf('  function compareBaseline('), html.indexOf('  // Own descriptors'));
const compare = vm.runInNewContext(`(${compareSource.trim()})`);
test('native replay has only the documented unpaced Marionette chord holds, with no order or boundary false positives', () => {
  assert.equal(native.firefox, '162.0.1');
  assert.equal(native.report.untrusted, 0);
  assert.ok(native.report.events.length > 1000);
  const replay = Array.from(check(native.report.events, native), item => ({ ...item }));
  assert.deepEqual(replay.map(item => [item.name, item.target, item.detail]), [
    ['key_hold', 'key-start', 'KeyA held less than 5 ms'],
    ['key_hold', 'key-start', 'ControlLeft held less than 5 ms'],
  ]);
  assert.deepEqual(Array.from(compare(native.report.events, native)), []);
});
test('native baseline comparison rejects changed boundary order, absent events and shadow composition', () => {
  const sample = native.cases.find(sample => sample.name === 'click');
  const source = native.report.events.slice(sample.start, sample.end).filter(event => event.target === 'show');
  assert.deepEqual(Array.from(compare(source, native)), []);
  const changed = source.map(event => ({ ...event }));
  const move = changed.findIndex(event => event.type === 'pointermove');
  const over = changed.findIndex(event => event.type === 'mouseover');
  [changed[move], changed[over]] = [changed[over], changed[move]];
  assert.ok(Array.from(compare(changed, native)).some(check => check.name === 'firefox_click_order'));
  assert.ok(Array.from(compare(source.filter(event => event.type !== 'pointerup'), native)).some(check => check.name === 'firefox_event_presence'));
  const boundary = native.report.events.find(event => event.type === 'pointerenter' && event.target === 'shadow-button');
  assert.ok(Array.from(compare([{ ...boundary, composed: true }], native)).some(check => check.name === 'firefox_boundary_composition'));
});
test('a repeated naked click cannot reuse a consumed press, or a departed target hover', () => {
  assert.ok(names([...click(), event('click', 400)]).includes('click_target_sequence'));
  const left = click();
  left.splice(3, 0, event('pointerout', 80, { relatedTarget: 'other' }));
  assert.ok(names(left).includes('click_target_sequence'));
  assert.ok(names([event('click', 10, { detail: 0 })]).includes('click_target_sequence'));
});
test('focus events must update the active control, and movement must contain numeric coordinates and deltas', () => {
  assert.ok(names([event('focus', 10, { focusable: true, active: 'other' })]).includes('focus_target'));
  assert.ok(names([event('pointermove', 10)]).includes('movement_properties'));
});
test('Tab focus after keyup is detected beyond a time cutoff, but a later independent click is not borrowed', () => {
  const down = event('keydown', 10, { code: 'Tab', key: 'Tab', location: 0 });
  const up = event('keyup', 50, { code: 'Tab', key: 'Tab', location: 0 });
  const focus = event('focus', 400, { target: 'next', active: 'next' });
  assert.ok(names([down, up, focus]).includes('tab_focus_order'));
  assert.ok(!names([down, up, event('pointerdown', 350), focus]).includes('tab_focus_order'));
  assert.ok(!names([{ ...down, cancelled: true }, up, focus]).includes('tab_focus_order'));
});
test('native presence rejects dropped hover boundaries even when pointermove remains', () => {
  const hover = native.report.events.filter(e => !(e.target === 'hover' && ['mouseover', 'mouseenter'].includes(e.type)));
  assert.ok(Array.from(compare(hover, native)).some(e => e.name === 'firefox_event_presence' && e.target === 'hover'));
});
test('native presence rejects a whole missing named-key pair', () => {
  const keys = native.report.events.filter(e => e.code !== 'Escape');
  assert.ok(Array.from(compare(keys, native)).some(e => e.name === 'firefox_event_presence' && e.detail.includes('Escape')));
});
test('clicks allow slight movement during the hold but still require an approach before pressing', () => {
  const events = click();
  events.splice(6, 0, event('pointermove', 165, { x: 11, y: 20, movementX: 1, movementY: 0 }));
  for (const e of events) if (e.t > 165) e.x = 11;
  assert.deepEqual(names(events), []);
  assert.ok(names(events.filter(e => e.type !== 'pointermove' || e.t === 165)).includes('click_target_sequence'));
});

const scrollSource = html.slice(html.indexOf('  function scrollVerdicts('), html.indexOf('  function sequenceChecks('));
const scrolls = vm.runInNewContext(`(${scrollSource.trim()})`);
const scrollTrace = gap => [
  { type: 'click', target: 'point', t: 0 },
  { type: 'wheel', context: 'top', target: 'point', deltaY: 100, deltaMode: 0, t: 10 },
  { type: 'scroll', context: 'top', scrollDocument: true, scrollY: 100, t: 20 },
  { type: 'scroll', context: 'top', scrollDocument: true, scrollY: 2929, scrollLanding: 'far', t: 20 + gap },
  { type: 'click', target: 'far', t: 1000 },
  { type: 'scroll', context: 'top', scrollDocument: true, scrollY: 88, scrollLanding: 'section', t: 1500 },
];
test('Reveal jumps are observable findings whether the preceding wheel is recent or older than 400 ms', () => {
  for (const gap of [100, 600]) assert.deepEqual(Array.from(scrolls(scrollTrace(gap)), item => item.name),
    ['reveal_far_without_wheel', 'reveal_section_without_wheel']);
});
test('Reveal attribution never excuses a legacy scroll or displacement explained by wheels', () => {
  const legacy = scrollTrace(600).filter(e => e.target !== 'point');
  assert.ok(Array.from(scrolls(legacy)).some(e => e.name === 'scroll_without_wheel'));
  const wheel = scrollTrace(600).slice(0, 4);
  wheel[1].deltaY = 3000;
  assert.ok(!Array.from(scrolls(wheel)).some(e => e.name.startsWith('reveal_')));
});
