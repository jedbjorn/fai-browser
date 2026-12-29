// Boundary routing measured with native Firefox 162.0.1 Marionette actions, including document-local coordinates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { headlessEnv } from '../scripts/headless-env.mjs';

const source = (await readFile(new URL('../extension/input.js', import.meta.url), 'utf8'))
  .replace('motion: { plan: clickPlan, seeded },', 'moveTo, setCursor: point => { cursor = point; }, motion: { plan: clickPlan, seeded },');
let browser;
test.before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    headless: true, env: headlessEnv(), args: ['--no-sandbox'] });
});
test.after(() => browser?.close());

async function open(t) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.setContent(`<style>body{margin:0}#a{position:fixed;inset:0;width:100%;height:100%}#host,iframe{position:absolute;left:400px;top:200px;width:200px;height:160px;border:0}</style><button id="a">A</button>`);
  await page.addScriptTag({ content: source });
  await page.evaluate(() => {
    __faiInput.configure({ enabled: false });
    window.events = [];
    window.watch = (root, context) => {
      for (const type of ['pointerout', 'pointerleave', 'pointerover', 'pointerenter', 'pointermove',
        'mouseout', 'mouseleave', 'mouseover', 'mouseenter', 'mousemove']) {
        root.addEventListener(type, event => events.push({ context, type, target: event.target.id || event.target.nodeName,
          related: event.relatedTarget?.id || event.relatedTarget?.nodeName || null,
          composed: event.composed, bubbles: event.bubbles, x: event.clientX, y: event.clientY, screenX: event.screenX, screenY: event.screenY }), true);
      }
    };
    watch(document, 'top');
  });
  return page;
}

const names = events => events.map(event => `${event.context}:${event.type}:${event.target}`);

test('Firefox first movement and control exit put pointermove between pointer and mouse boundaries', async t => {
  const page = await open(t);
  const first = await page.evaluate(async () => {
    await __faiInput.moveTo(document, 60, 60);
    return events.filter(event => event.x === events[0].x && event.y === events[0].y);
  });
  assert.deepEqual(names(first), ['top:pointerover:a', 'top:pointerenter:HTML', 'top:pointerenter:BODY',
    'top:pointerenter:a', 'top:pointermove:a', 'top:mouseover:a', 'top:mouseenter:HTML',
    'top:mouseenter:BODY', 'top:mouseenter:a', 'top:mousemove:a']);
  const exit = await page.evaluate(async () => {
    const b = document.createElement('button');
    b.id = 'b'; b.style.cssText = 'position:fixed;left:100px;top:0;width:100px;height:100px'; document.body.append(b);
    events.length = 0;
    __faiInput.setCursor({ x: 119, y: 40 });
    await __faiInput.moveTo(document, 120, 40);
    return events;
  });
  assert.deepEqual(names(exit), ['top:pointerout:a', 'top:pointerleave:a', 'top:pointerover:b', 'top:pointerenter:b',
    'top:pointermove:b', 'top:mouseout:a', 'top:mouseleave:a', 'top:mouseover:b', 'top:mouseenter:b', 'top:mousemove:b']);
});

test('Firefox frame entry and exit route boundaries through the frame with local coordinates', async t => {
  const page = await open(t);
  const result = await page.evaluate(async () => {
    await __faiInput.moveTo(document, 60, 60);
    const frame = document.createElement('iframe'); document.body.append(frame);
    const doc = frame.contentDocument;
    doc.body.innerHTML = '<style>body{margin:0}button{width:200px;height:160px}</style><button id="f">F</button>';
    watch(doc, 'frame');
    events.length = 0;
    __faiInput.setCursor({ x: 439, y: 240 });
    await __faiInput.moveTo(doc, 40, 40);
    const entry = events.splice(0);
    __faiInput.setCursor({ x: 59, y: 60 });
    await __faiInput.moveTo(document, 60, 60);
    return { entry, exit: events };
  });
  assert.deepEqual(names(result.entry), ['top:pointerout:a', 'top:pointerleave:a', 'top:pointerover:IFRAME', 'top:pointerenter:IFRAME',
    'frame:pointerover:f', 'frame:pointerenter:HTML', 'frame:pointerenter:BODY', 'frame:pointerenter:f', 'frame:pointermove:f',
    'top:mouseout:a', 'top:mouseleave:a', 'top:mouseover:IFRAME', 'top:mouseenter:IFRAME',
    'frame:mouseover:f', 'frame:mouseenter:HTML', 'frame:mouseenter:BODY', 'frame:mouseenter:f', 'frame:mousemove:f']);
  assert.deepEqual(names(result.exit), ['frame:pointerout:f', 'frame:pointerleave:f', 'frame:pointerleave:BODY', 'frame:pointerleave:HTML',
    'top:pointerout:IFRAME', 'top:pointerleave:IFRAME', 'top:pointerover:a', 'top:pointerenter:a', 'top:pointermove:a',
    'frame:mouseout:f', 'frame:mouseleave:f', 'frame:mouseleave:BODY', 'frame:mouseleave:HTML',
    'top:mouseout:IFRAME', 'top:mouseleave:IFRAME', 'top:mouseover:a', 'top:mouseenter:a', 'top:mousemove:a']);
  assert.ok(result.entry.filter(event => event.context === 'frame').every(event => event.x === 40 && event.y === 40));
  assert.ok(result.exit.filter(event => event.context === 'frame').every(event => event.x === -340 && event.y === -140));
});

for (const layout of ['nested-shadow', 'shadow-in-frame', 'frame-in-shadow', 'nested-frame-shadow']) {
  test(`Firefox enter/leave stay local and visit each node once (${layout})`, async t => {
    const page = await open(t);
    const result = await page.evaluate(async layout => {
      await __faiInput.moveTo(document, 60, 60);
      let root = document;
      let doc = document;
      let context = 'top';
      const entered = [];
      const addShadow = id => {
        const host = doc.createElement('div'); host.id = id;
        host.style.cssText = root === document ? 'position:absolute;left:400px;top:200px;width:200px;height:160px' : 'width:200px;height:160px';
        (root.body || root).append(host);
        entered.push(`${context}:${id}`);
        root = host.attachShadow({ mode: 'open' });
        context += '/shadow'; watch(root, context);
      };
      const addFrame = id => {
        const frame = doc.createElement('iframe'); frame.id = id;
        frame.style.cssText = root === document ? 'position:absolute;left:400px;top:200px;width:200px;height:160px;border:0' : 'position:static;display:block;width:200px;height:160px;border:0';
        (root.body || root).append(frame);
        entered.push(`${context}:${id}`);
        doc = frame.contentDocument;
        doc.body.style.margin = '0';
        root = doc; context += '/frame'; watch(root, context);
        entered.push(`${context}:HTML`, `${context}:BODY`);
      };
      if (layout === 'nested-shadow') { addShadow('host'); addShadow('nested'); }
      if (layout === 'shadow-in-frame') { addFrame('frame'); addShadow('host'); }
      if (layout === 'frame-in-shadow') { addShadow('host'); addFrame('frame'); }
      if (layout === 'nested-frame-shadow') { addFrame('frame'); addFrame('nested'); addShadow('host'); }
      const button = doc.createElement('button'); button.id = 's';
      button.style.cssText = 'display:block;width:200px;height:160px'; (root.body || root).append(button);
      entered.push(`${context}:s`);
      const rect = button.getBoundingClientRect();
      const x = rect.left + 40, y = rect.top + 40;
      // Set only the path's origin, keeping the previous hovered target from the actual first movement.
      events.length = 0;
      const offset = layout === 'nested-shadow' ? { x: 0, y: 0 } : { x: 400, y: 200 };
      __faiInput.setCursor({ x: x + offset.x - 1, y: y + offset.y });
      await __faiInput.moveTo(doc, x, y);
      const entry = events.splice(0);
      __faiInput.setCursor({ x: 59, y: 60 });
      await __faiInput.moveTo(document, 60, 60);
      return { entry, exit: events, entered };
    }, layout);
    for (const [phase, suffix] of [['entry', 'enter'], ['exit', 'leave']]) {
      const events = result[phase];
      const expected = phase === 'entry' ? result.entered : [...result.entered].reverse();
      for (const prefix of ['pointer', 'mouse']) {
        const boundaries = events.filter(event => event.type === prefix + suffix && event.target !== 'a');
        assert.deepEqual(boundaries.map(event => `${event.context}:${event.target}`), expected);
        assert.ok(boundaries.every(event => event.composed === false && event.bubbles === false));
      }
      assert.ok(events.filter(event => !/enter|leave/.test(event.type)).every(event => event.composed && event.bubbles));
    }
  });
}

test('a top-document movement sample over a frame reaches the same-origin content beneath it', async t => {
  const page = await open(t);
  const events = await page.evaluate(async () => {
    await __faiInput.moveTo(document, 60, 60);
    const frame = document.createElement('iframe'); document.body.append(frame);
    frame.contentDocument.body.innerHTML = '<style>body{margin:0}button{width:200px;height:160px}</style><button id="f">F</button>';
    watch(frame.contentDocument, 'frame');
    events.length = 0;
    __faiInput.setCursor({ x: 439, y: 240 });
    await __faiInput.moveTo(document, 440, 240);
    return events;
  });
  assert.deepEqual(events.filter(event => /move$/.test(event.type)).map(event => [event.context, event.type, event.target, event.x, event.y]),
    [['frame', 'pointermove', 'f', 40, 40], ['frame', 'mousemove', 'f', 40, 40]]);
  assert.ok(events.some(event => event.context === 'top' && event.type === 'pointerenter' && event.target === 'IFRAME'));
});


test('fractional frame placement keeps top coordinates integral, pointer locals fractional and mouse locals rounded', async t => {
  const page = await open(t);
  const result = await page.evaluate(async () => {
    await __faiInput.moveTo(document, 60, 60);
    const frame = document.createElement('iframe');
    frame.style.left = '400.4px'; frame.style.top = '200.2px'; document.body.append(frame);
    const doc = frame.contentDocument;
    doc.body.innerHTML = '<style>body{margin:0}button{width:200px;height:160px}</style><button id="f">F</button>';
    watch(doc, 'frame');
    const rect = frame.getBoundingClientRect();
    events.length = 0;
    __faiInput.setCursor({ x: rect.left + 39, y: rect.top + 40 });
    await __faiInput.moveTo(doc, 40, 40);
    const entry = events.splice(0);
    __faiInput.setCursor({ x: 59, y: 60 });
    await __faiInput.moveTo(document, 60, 60);
    return { entry, exit: events, pointer: { x: Math.round(rect.left + 40) - rect.left, y: Math.round(rect.top + 40) - rect.top } };
  });
  const top = [...result.entry, ...result.exit].filter(event => event.context === 'top');
  assert.ok(top.every(event => Number.isInteger(event.x) && Number.isInteger(event.y)));
  assert.equal(new Set(top.map(event => `${event.screenX - event.x},${event.screenY - event.y}`)).size, 1);
  const pointer = result.entry.find(event => event.context === 'frame' && event.type === 'pointermove');
  assert.ok(Math.abs(pointer.x - result.pointer.x) < 0.0001 && Math.abs(pointer.y - result.pointer.y) < 0.0001);
  const mouse = result.entry.find(event => event.context === 'frame' && event.type === 'mousemove');
  assert.deepEqual([mouse.x, mouse.y], [Math.round(result.pointer.x), Math.round(result.pointer.y)]);
  assert.equal(pointer.screenX, mouse.screenX);
  assert.equal(pointer.screenY, mouse.screenY);
});
