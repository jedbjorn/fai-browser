import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { headlessEnv } from '../scripts/headless-env.mjs';

const source = await readFile(new URL('../extension/input.js', import.meta.url), 'utf8');
let browser;
test.before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    headless: true, env: headlessEnv(), args: ['--no-sandbox'] });
});
test.after(() => browser?.close());
async function open(t, body = '<button id="near">Near</button><button id="far" style="position:absolute;top:12300px">Far</button>') {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.setContent(`<style>body{margin:0;min-height:30000px}</style>${body}`);
  await page.addScriptTag({ content: source });
  await page.evaluate(() => {
    window.wheels = []; window.jumps = 0;
    document.addEventListener('wheel', event => wheels.push({ dy: event.deltaY, dx: event.deltaX, mode: event.deltaMode,
      composed: event.composed, bubbles: event.bubbles }), true);
    const jump = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (options) { jumps++; return jump.call(this, options); };
  });
  return page;
}
function covered(result) {
  assert.equal(result.jumps, 0, 'distance within the wheel budget needs no jump');
  assert.ok(result.wheels.length >= 7);
  assert.ok(result.wheels.every(event => event.mode === 0 && event.dx === 0 && event.composed && event.bubbles));
  const sum = result.wheels.reduce((sum, event) => sum + event.dy, 0);
  assert.ok(Math.abs(sum - result.distance) <= 1, JSON.stringify({ sum, distance: result.distance }));
  const deltas = result.wheels.map(event => Math.abs(event.dy));
  assert.ok(deltas[0] < Math.max(...deltas) && deltas.at(-1) < Math.max(...deltas), 'accelerates and settles');
  assert.ok(result.visible, 'target reached');
}

test('far Reveal and the return to a section use pixel wheels covering the entire displacement', async t => {
  const page = await open(t);
  const reveal = id => page.evaluate(async id => {
    wheels.length = 0; jumps = 0;
    const before = scrollY;
    const started = performance.now();
    await __faiInput.reveal(document.getElementById(id));
    const rect = document.getElementById(id).getBoundingClientRect();
    return { wheels, jumps, distance: scrollY - before, elapsed: performance.now() - started,
      visible: rect.top >= 0 && rect.bottom <= innerHeight };
  }, id);
  const far = await reveal('far');
  covered(far);
  assert.ok(far.elapsed < 1650, `reveal took ${far.elapsed} ms`);
  const section = await reveal('near');
  covered(section);
  assert.ok(section.elapsed < 1650, `return took ${section.elapsed} ms`);
});

test('nearer Reveal uses less pacing; hidden Reveal has no timers', async t => {
  const page = await open(t);
  const result = await page.evaluate(async () => {
    document.getElementById('far').style.top = '1400px';
    const started = performance.now();
    await __faiInput.reveal(document.getElementById('far'));
    const elapsed = performance.now() - started;
    scrollTo(0, 0);
    Object.defineProperty(document, 'hidden', { value: true });
    const timer = window.setTimeout;
    let waits = 0;
    window.setTimeout = (...args) => { waits++; return timer(...args); };
    await __faiInput.reveal(document.getElementById('far'));
    window.setTimeout = timer;
    return { elapsed, waits, visible: document.getElementById('far').getBoundingClientRect().top < innerHeight };
  });
  assert.ok(result.elapsed < 550, JSON.stringify(result));
  assert.equal(result.waits, 0);
  assert.equal(result.visible, true);
});

for (const reason of ['beyond-budget', 'cancelled', 'stuck', 'snap']) {
  test(`Reveal falls back to the existing jump when ${reason}`, async t => {
    const page = await open(t);
    const result = await page.evaluate(async reason => {
      const far = document.getElementById('far');
      if (reason === 'beyond-budget') far.style.top = '25000px';
      if (reason === 'cancelled') document.addEventListener('wheel', event => event.preventDefault(), { passive: false });
      if (reason === 'stuck') document.scrollingElement.scrollBy = () => {};
      if (reason === 'snap') {
        document.documentElement.style.scrollSnapType = 'y mandatory';
        document.getElementById('near').style.scrollSnapAlign = 'start';
      }
      await __faiInput.reveal(far);
      const rect = far.getBoundingClientRect();
      return { jumps, wheels: wheels.length, visible: rect.top >= 0 && rect.top < innerHeight };
    }, reason);
    assert.equal(result.jumps, 1);
    if (reason !== 'beyond-budget') assert.ok(result.wheels > 0);
    // Mandatory snapping with only the origin as a snap point also defeats today's native jump.
    if (reason !== 'snap') assert.equal(result.visible, true);
  });
}

test('inner scrollers, clipped targets and same-origin frame documents use the same reveal path', async t => {
  const page = await open(t, '<div id="box" style="width:220px;height:120px;overflow:auto"><div style="height:8000px"><button id="far" style="margin-top:6000px">Far</button></div></div><iframe style="position:absolute;top:9000px;width:300px;height:180px;border:0"></iframe>');
  const result = await page.evaluate(async () => {
    const box = document.getElementById('box');
    await __faiInput.reveal(document.getElementById('far'));
    const inner = { distance: box.scrollTop, jumps, wheels: [...wheels], visible: document.getElementById('far').getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom };
    wheels.length = 0; jumps = 0;
    const frame = document.querySelector('iframe');
    const doc = frame.contentDocument;
    doc.body.innerHTML = '<button id="f" style="margin-top:2000px">Frame</button>';
    doc.addEventListener('wheel', event => wheels.push({ dy: event.deltaY, mode: event.deltaMode }), true);
    await __faiInput.reveal(doc.getElementById('f'));
    return { inner, frame: { jumps, wheels: wheels.length, scrolled: doc.scrollingElement.scrollTop,
      visible: frame.getBoundingClientRect().top < innerHeight && doc.getElementById('f').getBoundingClientRect().top < frame.clientHeight } };
  });
  covered(result.inner);
  assert.equal(result.frame.jumps, 0);
  assert.ok(result.frame.wheels > 0 && result.frame.scrolled > 0);
  assert.equal(result.frame.visible, true);
});

test('trusted wheel replay and synthetic wheel fallback use the same exact delta profile', async t => {
  const page = await open(t);
  const result = await page.evaluate(async () => {
    window.batches = [];
    window.chrome = { runtime: { sendMessage: async message => {
      batches.push(message.steps);
      return { ok: false, dispatched: 0 };
    } } };
    __faiInput.configure({ trusted: true, enabled: false });
    await __faiInput.scroll(null, 1450);
    return { wheels, steps: batches.flat().filter(step => step.type === 'mouseWheel'), distance: scrollY };
  });
  assert.deepEqual(result.steps.map(step => step.deltaY), result.wheels.map(event => event.dy));
  assert.equal(result.wheels.reduce((sum, event) => sum + event.dy, 0), result.distance);
});

test('explicit Scroll reaches custom wheel handlers and loaders at native limits', async t => {
  const page = await open(t);
  const result = await page.evaluate(async () => {
    document.body.replaceChildren();
    document.body.style.minHeight = '0';
    let received = 0;
    document.addEventListener('wheel', event => { received += event.deltaY; event.preventDefault(); }, { passive: false });
    await __faiInput.scroll(null, 560);
    const custom = received;
    document.body.style.minHeight = '3000px';
    scrollTo(0, 100000);
    await __faiInput.scroll(null, 560);
    return { custom, limit: received - custom };
  });
  assert.deepEqual(result, { custom: 560, limit: 560 });
});

// Real document/frame geometry: success includes both the child's hit point and its projection through parents.
async function nested(page, sticky = false) {
  await page.evaluate(sticky => {
    document.body.innerHTML = '<iframe style="position:absolute;top:650px;left:0;width:500px;height:600px;border:0"></iframe>';
    const outer = document.querySelector('iframe');
    outer.contentDocument.body.innerHTML = '<style>body{margin:0}</style><iframe style="width:450px;height:550px;border:0"></iframe>';
    const inner = outer.contentDocument.querySelector('iframe');
    const doc = inner.contentDocument;
    doc.body.innerHTML = sticky
      ? '<style>body{margin:0}#pane{height:200px;overflow:auto;scroll-padding-top:120px}header{position:sticky;top:0;height:120px;background:white;z-index:2}button{scroll-margin-top:12px}</style><div id="pane"><header>Toolbar</header><div style="height:2000px"></div><button id="target">Target</button><div style="height:500px"></div></div>'
      : '<style>body{margin:0}</style><div style="height:2000px"></div><button id="target">Target</button><div style="height:1000px"></div>';
    window.target = doc.getElementById('target');
    window.reachable = () => {
      let node = target;
      let rect = target.getBoundingClientRect();
      let x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      for (;;) {
        const doc = node.ownerDocument;
        if (x < 0 || y < 0 || x >= doc.defaultView.innerWidth || y >= doc.defaultView.innerHeight) return false;
        const hit = doc.elementFromPoint(x, y);
        if (!hit || !(node === hit || node.contains(hit))) return false;
        const frame = doc.defaultView.frameElement;
        if (!frame) return true;
        const box = frame.getBoundingClientRect();
        x += box.left + frame.clientLeft; y += box.top + frame.clientTop;
        node = frame;
      }
    };
  }, sticky);
}

test('Reveal exposes a child target through partially visible nested frames', async t => {
  const page = await open(t);
  await nested(page);
  assert.equal(await page.evaluate(async () => { await __faiInput.reveal(target); return reachable(); }), true);
});

test('Reveal honours sticky pane padding and target margins in nested frames', async t => {
  const page = await open(t);
  await nested(page, true);
  const result = await page.evaluate(async () => {
    // First expose the containing frames so the toolbar case is independent of ancestor preparation.
    document.querySelector('iframe').scrollIntoView({ block: 'center' });
    await __faiInput.reveal(target);
    const pane = target.closest('#pane');
    return { reachable: reachable(), inset: target.getBoundingClientRect().top - pane.getBoundingClientRect().top };
  });
  assert.equal(result.reachable, true);
  assert.ok(result.inset >= 132, JSON.stringify(result));
});

test('an expired child Reveal budget still runs the jump in a real nested layout', async t => {
  const page = await open(t);
  await nested(page);
  const pageSource = await readFile(new URL('../extension/page.js', import.meta.url), 'utf8');
  // Expose the existing private helper only in this test, to pass the exhausted shared frame deadline directly.
  await page.addScriptTag({ content: pageSource.replace('globalThis.__faiPage = {', 'globalThis.__faiPage = { revealTarget,') });
  const result = await page.evaluate(async () => {
    const result = await __faiPage.revealTarget(target, Date.now() - 1);
    return { revealed: result.revealed, reachable: reachable() };
  });
  assert.deepEqual(result, { revealed: true, reachable: true });
});
