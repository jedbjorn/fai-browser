// The Approve gate in extension/page.js on real pages (headless Chromium): the page rules on several distinct,
// site-neutral markups (a checkout path, an order summary total, a payment field, a commit dialog, credential actions
// and an eye toggle), and the dispatch-time recheck: a gated control runs only with an approval whose target, class
// and label hash match what the page script reads itself; the worker's settings can turn the credential ask off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { headlessEnv } from '../scripts/headless-env.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const PAGE_SCRIPT = new URL('../extension/page.js', import.meta.url).pathname;
const FULL = ['navigate', 'controls', 'submit_safe', 'submit', 'delete', 'consent_accept'];
const REVERSIBLE = ['navigate', 'controls'];
const TESTING = [...FULL, 'sign_in', 'purchase'];

let browser;
test.before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true,
    env: headlessEnv(), args: ['--no-sandbox'] });
});
test.after(async () => browser?.close());

const doc = body => `<!doctype html><html><head><meta charset="utf-8"><title>T</title></head><body>${body}
<script>window.clicked = []; document.addEventListener('click', e => { const b = e.target.closest('button'); if (b) clicked.push(b.textContent.trim() || b.getAttribute('aria-label')); }, true);</script></body></html>`;

async function load(t, path, body) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  t.after(() => page.close());
  await page.route('https://shop.test/**', route => route.fulfill({ contentType: 'text/html', body: doc(body) }));
  await page.goto(`https://shop.test${path}`);
  await page.addScriptTag({ path: PAGE_SCRIPT });
  return page;
}

const observe = (page, allow = FULL) => page.evaluate(a => globalThis.__faiPage.observe({ allow: a }), allow);
const byLabel = (observation, label) => observation.controls.find(control => control.label === label);

const keyAction = (page, action, revision, allow = FULL) => page.evaluate(([a, r, caps]) => __faiPage.execute(a, r,
  { quietMs: 10, capMs: 50 }, [], [], caps).then(() => ({ ok: true }), error => ({ code: error.code, message: error.message })),
  [action, revision, allow]);

const OPT_IN = '<label><input type="checkbox" name="optin"> Email me offers and the newsletter</label>';
const NAME = '<label>Name <input value="Example"></label>';
const CARD = '<label>Card number <input autocomplete="cc-number"></label>';
const PURCHASE_FORMS = [
  ['checkout-contact Continue', '/checkout', 'id="checkout-contact"', NAME, 'Continue'],
  ['checkout-contact Confirm', '/checkout', 'id="checkout-contact"', NAME, 'Confirm'],
  ['newsletter checkbox Confirm', '/checkout', 'id="order"', NAME + OPT_IN, 'Confirm'],
  ['newsletter checkbox order summary', '/basket', '', '<h2>Order summary</h2><p>Total $42.00</p>' + NAME + OPT_IN, 'Continue'],
  ['newsletter checkbox Place order', '/checkout', 'id="order"', NAME + OPT_IN, 'Place order'],
  ['newsletter checkbox card', '/checkout', 'id="order"', NAME + CARD + OPT_IN, 'Confirm'],
  ['newsletter checkbox action', '/cart', 'action="/checkout/complete"', NAME + OPT_IN, 'Continue'],
  ['plain checkout control', '/checkout', 'id="order"', NAME, 'Confirm'],
  ...['contact-information', 'contact_details', 'order-newsletter', 'contact', 'newsletter'].map(id =>
    [id, '/checkout', `id="${id}"`, NAME, 'Continue']),
  ...['checkout-contact', 'contact-information', 'contact_details', 'order-newsletter'].map(id =>
    [id + ' footer', '/checkout', `id="${id}"`, NAME, 'Continue', 'footer']),
  ['contact_information name', '/checkout', 'name="contact_information"', NAME, 'Continue', 'footer'],
  ['contact-information aria-label', '/checkout', 'aria-label="contact-information"', NAME, 'Continue', 'aside'],
  ['newsletter shape in main', '/checkout', 'id="newsletter"', '<label>Name <input type="email" value="Example"></label>', 'Continue'],
  ['name and address opt-in', '/checkout', '', NAME + '<label>Address <input name="address"></label>' + OPT_IN, 'Confirm'],
  ['footer name and address opt-in', '/checkout', '', NAME + '<label>Address <input name="address"></label>' + OPT_IN, 'Continue', 'footer'],
  ['card opt-in without order name', '/checkout', '', NAME + CARD + OPT_IN, 'Confirm'],
  ['contact order id', '/checkout', 'id="contact"', NAME + '<input type="hidden" name="order_id">', 'Continue'],
  ['newsletter cart total', '/checkout', 'id="newsletter"', NAME + '<input type="hidden" name="cart_total">', 'Continue'],
  ['footer contact payment', '/checkout', 'id="contact"', NAME + CARD, 'Continue', 'footer'],
  ['search payment', '/checkout', 'role="search"', NAME + CARD, 'Continue'],
  ['filter order number', '/checkout', 'id="filter"', NAME + '<input type="hidden" name="order_number">', 'Continue'],
  ['contact purchase label', '/checkout', 'id="contact"', NAME, 'Pay now', 'aside'],
  ['contact action', '/cart', 'id="contact" action="/checkout/complete"', NAME, 'Continue', 'nav'],
  ['contact text in checkout', '/checkout', '', '<h2>Contact us</h2>' + NAME, 'Continue'],
  ['feedback text in checkout', '/checkout', '', '<h2>Send feedback</h2>' + NAME, 'Continue'],
  ['buttonless checkout-named form', '/checkout', 'id="checkout-contact"', NAME, null],
];

// Readable same-origin frames use the top document's approved origin and the same classification code.
async function loadPurchaseForm(t, path, body, framed) {
  if (!framed) return load(t, path, body);
  const page = await load(t, path, '<iframe src="/form" style="width:100%;height:700px"></iframe>');
  await page.frames()[1].setContent(doc(body));
  return page;
}

for (const framed of [false, true]) {
  for (const [name, path, attrs, fields, label, region = 'main'] of PURCHASE_FORMS) {
    test(`purchase evidence wins: ${name}${framed ? ' in same-origin frame' : ''}`, async t => {
      const body = `<${region}><form ${attrs} onsubmit="event.preventDefault();window.sent=true">${fields}${label ? `<button>${label}</button>` : ''}</form></${region}>`;
      const page = await loadPurchaseForm(t, path, body, framed);
      const o = await observe(page);
      const field = byLabel(o, 'Name');
      assert.equal(field.enter, 'purchase', 'observation guards Enter');
      if (label) {
        const button = byLabel(o, label);
        assert.equal(button.risk, 'purchase', 'observation guards click');
        assert.notEqual(button.region, 'navigation');
        assert.equal((await execute(page, button.id, o.revision)).code, 'blocked_risky');
      }
      assert.equal((await keyAction(page, { type: 'submit_field', target: field.id }, o.revision)).code, 'blocked_risky');
      const target = framed ? page.frames()[1] : page;
      assert.equal(await target.evaluate(() => window.sent === true), false);
      assert.deepEqual(await target.evaluate(() => clicked), []);
    });
  }
}

// Approve once is for the purchase itself. A routine form on a checkout, cart, billing or order page keeps the class
// its own button has, as in 0.13.0, so the user is not asked about a coupon or an address.
const ROUTINE_FORMS = [
  ['coupon Apply', '/checkout', 'id="coupon"', '<label>Name <input name="coupon" value="SAVE"></label>', 'Apply'],
  ['gift message Save', '/checkout', '', '<label>Name <textarea name="gift">hi</textarea></label>', 'Save'],
  ['estimate shipping', '/checkout', '', '<label>Name <input name="zip" value="12345"></label>', 'Estimate shipping'],
  ['address Save', '/checkout', '', NAME + '<input name="address" value="1 St">', 'Save address'],
  ['company Save on billing settings', '/settings/billing', '', NAME, 'Save'],
  ['order note Save', '/order/123', '', '<label>Name <textarea name="note">x</textarea></label>', 'Save note'],
  ['pricing calculator', '/plans', '', '<label>Name <input name="seats" value="5"></label>', 'Calculate'],
  ['buttonless field without purchase signals', '/checkout', 'id="contact-information"', NAME, null],
];
for (const [name, path, attrs, fields, label] of ROUTINE_FORMS) {
  test(`routine form on a purchase page keeps its own class: ${name}`, async t => {
    const page = await load(t, path, `<main><h1>Checkout</h1><form ${attrs} onsubmit="event.preventDefault();window.sent=true">${fields}${label ? `<button>${label}</button>` : ''}</form></main>`);
    const o = await observe(page);
    if (!label) return assert.equal(byLabel(o, 'Name').enter, 'submit');
    const button = byLabel(o, label);
    assert.equal(button.risk, 'submit');
    assert.equal((await execute(page, button.id, o.revision)).ok, true);
    assert.equal(await page.evaluate(() => window.sent === true), true);
  });
}

for (const framed of [false, true]) {
  for (const type of ['click', 'submit_field']) {
    test(`finalActivation rechecks every purchase form for ${type}${framed ? ' in same-origin frame' : ''}`, async t => {
      for (const [name, path, attrs, fields, label, region = 'main'] of PURCHASE_FORMS) {
        await t.test(name, async t => {
          // Keep the activated nodes and their labels: only the surrounding form facts arrive during input.
          const page = await loadPurchaseForm(t, path, `<footer><form id="contact" onsubmit="event.preventDefault();window.sent=true">${NAME}<button>Continue</button></form></footer>`, framed);
          const o = await observe(page);
          assert.equal(byLabel(o, 'Name').enter, 'submit', name);
          const target = framed ? page.frames()[1] : page;
          await page.evaluate(({ attrs, fields, region, label }) => {
            const mutate = el => {
              const document = el.ownerDocument;
              const form = document.querySelector('form');
              const field = form.querySelector('input');
              const button = form.querySelector('button');
              const template = document.createElement('template');
              template.innerHTML = `<form ${attrs}>${fields}</form>`;
              const replacement = template.content.firstChild;
              for (const attr of Array.from(form.attributes)) if (attr.name !== 'onsubmit') form.removeAttribute(attr.name);
              for (const attr of replacement.attributes) form.setAttribute(attr.name, attr.value);
              replacement.querySelector('input').replaceWith(field);
              form.replaceChildren(...replacement.childNodes, button);
              if (label && label !== 'Continue') {
                const other = document.createElement('button');
                other.textContent = label;
                form.append(other);
              }
              const landmark = document.createElement(region);
              form.parentElement.replaceWith(landmark);
              landmark.append(form);
            };
            // These hooks run after execute's fresh observation, immediately before the final activation check.
            globalThis.__faiInput = { enabled: true, stats: () => ({ ms: 0 }),
              click: async (el, { beforeActivation }) => { mutate(el); beforeActivation(); el.click(); return {}; },
              enter: async (el, submit, validate) => { mutate(el); el.focus(); await validate(); submit(); },
            };
          }, { attrs, fields, region, label });
          const control = byLabel(o, type === 'click' ? 'Continue' : 'Name');
          const r = await keyAction(page, { type, target: control.id }, o.revision);
          assert.equal(r.code, 'blocked_risky', name);
          assert.equal(await target.evaluate(() => window.sent === true), false, name);
          assert.deepEqual(await target.evaluate(() => clicked), [], name);
          await page.close();
        });
      }
    });
  }
}

const ORDINARY_FORMS = [
  ...['Sign up', 'Continue'].map(label => ['newsletter ' + label, 'footer', 'id="newsletter"',
    '<label>Email <input type="email" value="example"></label><input type="checkbox"><input type="hidden">', label, 'Email']),
  ['newsletter text', 'footer', '', '<p>Join our newsletter</p><label>Email <input type="email" value="example"></label>', 'Continue', 'Email'],
  ...['footer'].map(region => ['contact ' + region, region, 'id="contact"',
    NAME + '<label>Email <input type="email"></label><label>Message <textarea></textarea></label>', 'Continue', 'Name']),
  ...['main', 'footer', 'aside'].flatMap(region => [
    ['search ' + region, region, 'role="search"', '<label>Query <input type="search" value="example"></label>', 'Search', 'Query'],
    ['filter ' + region, region, 'id="filter"', '<label>Category <input type="search" value="example"></label><select aria-label="Sort"><option>Recent</option></select>', 'Filter', 'Category'],
  ]),
];

for (const framed of [false, true]) {
  for (const [name, region, attrs, fields, label, fieldLabel] of ORDINARY_FORMS) {
    test(`plainly ordinary on checkout: ${name}${framed ? ' in same-origin frame' : ''}`, async t => {
      const page = await loadPurchaseForm(t, '/checkout', `<h1>Checkout</h1><${region}><form ${attrs} novalidate onsubmit="event.preventDefault();window.sent=(window.sent||0)+1">${fields}<button>${label}</button></form></${region}>`, framed);
      let o = await observe(page);
      const button = byLabel(o, label);
      assert.notEqual(button.risk, 'purchase');
      assert.equal(button.region, 'navigation');
      assert.notEqual(byLabel(o, fieldLabel).enter, 'purchase');
      assert.deepEqual(await execute(page, button.id, o.revision), { ok: true });
      o = await observe(page);
      assert.deepEqual(await keyAction(page, { type: 'submit_field', target: byLabel(o, fieldLabel).id }, o.revision), { ok: true });
      const target = framed ? page.frames()[1] : page;
      assert.equal(await target.evaluate(() => window.sent), 2);
    });
  }
}

test('Enter uses the default button purchase and credential gates, including at dispatch', async t => {
  for (const [path, heading, button, expected] of [
    ['/checkout', '', 'Confirm', 'purchase'],
    ['/basket', '<h2>Order summary</h2><p>Total $42.00</p>', 'Continue', 'purchase'],
    ['/settings', '', 'Create API key', 'secret'],
  ]) {
    const page = await load(t, path, `${heading}<form onsubmit="event.preventDefault()"><label>Name <input value="Example"></label><button>${button}</button></form>`);
    const observation = await observe(page);
    const field = byLabel(observation, 'Name');
    assert.equal(field.enter, expected, button);
    const result = await keyAction(page, { type: 'submit_field', target: field.id }, observation.revision);
    assert.equal(result.code, 'blocked_risky', button);
    assert.match(result.message, /Click.*button/i);
    assert.deepEqual(await page.evaluate(() => clicked), []);
  }
  const page = await load(t, '/settings', '<form onsubmit="event.preventDefault()"><label>Name <input value="Example"></label><button>Continue</button></form>');
  const observation = await observe(page);
  assert.equal(byLabel(observation, 'Name').enter, 'submit');
  // The text and button have not changed: a late checkout context must still stop the old Enter.
  await page.evaluate(() => __faiPage.useContext({ purchase: true }));
  const result = await keyAction(page, { type: 'submit_field', target: byLabel(observation, 'Name').id }, observation.revision);
  assert.equal(result.code, 'blocked_risky');
  assert.deepEqual(await page.evaluate(() => clicked), []);
});

test('Space on a focused credential control points to its approved click, even at testing', async t => {
  for (const label of ['Reveal key', 'Show password']) {
    const page = await load(t, '/settings', `<button>${label}</button>`);
    const observation = await observe(page, TESTING);
    await page.locator('button').focus();
    const result = await keyAction(page, { type: 'press', key: 'Space' }, observation.revision, TESTING);
    assert.equal(result.code, 'blocked_risky', label);
    assert.match(result.message, /Click.*control/i);
    assert.deepEqual(await page.evaluate(() => clicked), []);
    await page.evaluate(() => __faiPage.useGates({ secret: false }));
    assert.deepEqual(await keyAction(page, { type: 'press', key: 'Space' }, observation.revision, TESTING), { ok: true });
  }
});

test('Enter in a credential form is withheld even at testing while its credential ask is on', async t => {
  const page = await load(t, '/settings', '<form onsubmit="event.preventDefault()"><label>Name <input value="Example"></label><button>Create API key</button></form>');
  const observation = await observe(page, TESTING);
  const field = byLabel(observation, 'Name');
  assert.equal(field.enter, 'secret');
  const result = await keyAction(page, { type: 'submit_field', target: field.id }, observation.revision, TESTING);
  assert.equal(result.code, 'blocked_risky');
  assert.match(result.message, /Click.*button/i);
  assert.deepEqual(await page.evaluate(() => clicked), []);
});

test('Enter in search and ordinary forms keeps its class and dispatches as before', async t => {
  for (const [body, expected] of [
    ['<label>Search <input type="search" value="cats"></label><button>Search</button>', 'submit_safe'],
    ['<label>Name <input value="Example"></label><button>Send</button>', 'submit'],
  ]) {
    const page = await load(t, '/contact', `<form onsubmit="event.preventDefault(); window.submits = (window.submits || 0) + 1; window.submitter = event.submitter?.textContent ?? null">${body}</form>`);
    const observation = await observe(page);
    const field = observation.controls.find(control => control.role === 'textbox');
    assert.equal(field.enter, expected);
    const result = await keyAction(page, { type: 'submit_field', target: field.id }, observation.revision);
    assert.deepEqual(result, { ok: true });
    assert.equal(await page.evaluate(() => window.submits), 1);
    assert.ok(await page.evaluate(() => window.submitter), 'the submission is bound to the checked button');
  }
  const search = await load(t, '/checkout', '<form role="search"><label>Search <input type="search" value="cats"></label><button>Search</button></form>');
  assert.equal(byLabel(await observe(search), 'Search').enter, 'submit_safe', 'checkout navigation keeps search');
  const credential = await load(t, '/settings', '<form onsubmit="event.preventDefault()"><label>Name <input value="Example"></label><button>Create API key</button></form>');
  await credential.evaluate(() => __faiPage.useGates({ secret: false }));
  const observation = await observe(credential);
  const field = byLabel(observation, 'Name');
  assert.equal(field.enter, 'submit');
  assert.deepEqual(await keyAction(credential, { type: 'submit_field', target: field.id }, observation.revision), { ok: true });
});

function execute(page, target, revision, { allow = FULL, approval = null } = {}) {
  return page.evaluate(([t, r, a, ap]) => globalThis.__faiPage.execute({ type: 'click', target: t }, r, { quietMs: 10, capMs: 50 },
    [], [], a, undefined, [], ap).then(() => ({ ok: true }), error => ({ code: error.code, message: error.message })), [target, revision, allow, approval]);
}

test('purchase page by path: commit-like buttons are purchases; other buttons, steppers, back-outs and links are not', async t => {
  const page = await load(t, '/shop/checkout', `<h1>Checkout</h1><button>Apply coupon</button><button>Place order</button>
    <button aria-label="Increase quantity">+</button><button>Back</button><a href="/help">Help</a>`);
  const observation = await observe(page);
  assert.notEqual(byLabel(observation, 'Apply coupon').risk, 'purchase', 'not commit-like, no checkout region');
  assert.equal(byLabel(observation, 'Apply coupon').gate, undefined);
  assert.equal(byLabel(observation, 'Place order').risk, 'purchase');
  assert.notEqual(byLabel(observation, 'Increase quantity').risk, 'purchase');
  assert.notEqual(byLabel(observation, 'Back').risk, 'purchase');
  assert.equal(byLabel(observation, 'Help').risk, 'navigation');
});

test('purchase page narrowed: the payment form and a checkout-named region are purchases; nav, search, saves and publishes are not', async t => {
  // A payment field makes the page a purchase page; only its own form (and commit-like labels) count.
  const form = await load(t, '/account/settings', `<nav><button>Search</button><button>Next</button></nav>
    <form role="search"><input type="search" name="q"><button>Submit</button></form>
    <form id="pay"><label>Card number <input autocomplete="cc-number"></label><button type="button">Apply</button></form>
    <form id="profile"><label>Name <input name="display"></label><button type="button">Save</button><button type="button">Publish</button></form>`);
  const first = await observe(form);
  assert.equal(byLabel(first, 'Apply').risk, 'purchase', 'inside the payment form');
  assert.equal(byLabel(first, 'Apply').region, 'checkout');
  for (const label of ['Save', 'Publish']) assert.notEqual(byLabel(first, label).risk, 'purchase', label);
  assert.notEqual(byLabel(first, 'Search').risk, 'purchase', 'navigation stays');
  assert.notEqual(byLabel(first, 'Next').risk, 'purchase', 'a commit-like label in navigation stays');
  assert.notEqual(byLabel(first, 'Submit').risk, 'purchase', 'a search form stays');
  assert.equal(byLabel(first, 'Next').region, 'navigation');
  // A container named checkout (class words), on a purchase path given as a file stem.
  const region = await load(t, '/store/billing.html', `<section class="checkoutPanel"><button>Gift options</button></section>
    <aside><button>Share cart</button><button>Continue</button></aside>`);
  const second = await observe(region);
  assert.equal(byLabel(second, 'Gift options').risk, 'purchase', 'inside a region named checkout');
  assert.notEqual(byLabel(second, 'Share cart').risk, 'purchase');
  assert.equal(byLabel(second, 'Continue').risk, 'purchase', 'commit-like');
  // Not a purchase page: nothing changes.
  const plain = await load(t, '/blog/orders-of-magnitude', `<button>Continue</button>`);
  assert.notEqual(byLabel(await observe(plain), 'Continue').risk, 'purchase');
});

test('purchase page by an order summary total, and by a payment field', async t => {
  const summary = await load(t, '/basket', `<h2>Order summary</h2><p>Items (2)</p><p>€19,90</p><button>Continue</button>`);
  assert.equal(byLabel(await observe(summary), 'Continue').risk, 'purchase');
  const field = await load(t, '/donate', `<label>Card number <input autocomplete="cc-number"></label><button>Next</button>`);
  assert.equal(byLabel(await observe(field), 'Next').risk, 'purchase');
  const plain = await load(t, '/orders', `<p>Order 112-1, total $41.99.</p><button>Track package</button>`);
  assert.equal(byLabel(await observe(plain), 'Track package').risk, 'reversible', 'an order history line is no summary');
});

test('purchaseContext includes direct shadow text at observation and final activation', async t => {
  for (const delayed of [false, true]) {
    for (const type of ['click', 'submit_field']) {
      const page = await load(t, '/basket', '<div id="summary"></div><form><label>Name <input value="Example"></label><button>Continue</button></form>');
      await page.evaluate(delayed => {
        const summary = document.querySelector('#summary').attachShadow({ mode: 'open' });
        const reveal = () => { summary.textContent = 'Order summary\nTotal $42.00'; };
        if (!delayed) reveal();
        else globalThis.__faiInput = { enabled: true, stats: () => ({ ms: 0 }),
          click: async (el, { beforeActivation }) => { reveal(); beforeActivation(); el.click(); return {}; },
          enter: async (el, submit, validate) => { el.focus(); reveal(); await validate(); submit(); },
        };
      }, delayed);
      const o = await observe(page);
      if (!delayed) {
        assert.equal(byLabel(o, 'Continue').risk, 'purchase');
        assert.equal(byLabel(o, 'Name').enter, 'purchase');
      }
      const target = byLabel(o, type === 'click' ? 'Continue' : 'Name');
      assert.equal((await keyAction(page, { type, target: target.id }, o.revision)).code, 'blocked_risky');
      assert.deepEqual(await page.evaluate(() => clicked), []);
      await page.close();
    }
  }
});

test('a newsletter Subscribe control preserves other names and credential gates', async t => {
  for (const title of ['Sign in', 'Delete account', 'Create API key']) {
    const page = await load(t, '/checkout', `<footer><form id="newsletter"><label>Email <input type="email" value="Example"></label><button title="${title}">Subscribe</button></form></footer>`);
    const o = await observe(page, REVERSIBLE);
    const button = byLabel(o, 'Subscribe');
    assert.ok(button.risk === 'purchase' || button.gate === 'secret', title);
    const field = byLabel(o, 'Email');
    assert.ok(['purchase', 'secret'].includes(field.enter), title);
    assert.equal((await execute(page, button.id, o.revision, { allow: REVERSIBLE })).code, 'blocked_risky');
    assert.equal((await keyAction(page, { type: 'submit_field', target: field.id }, o.revision, REVERSIBLE)).code, 'blocked_risky');
    assert.deepEqual(await page.evaluate(() => clicked), []);
    await page.close();
  }
});

test('commit dialog: its committing button is a delete, its back-out is not; a picker dialog is untouched', async t => {
  const page = await load(t, '/settings', `<div role="alertdialog" aria-modal="true"><p>Are you sure? This cannot be undone.</p>
    <button>Yes</button><button>Cancel</button></div><div role="dialog"><p>Pick a date</p><button>Done</button></div>`);
  const observation = await observe(page, REVERSIBLE);
  assert.equal(byLabel(observation, 'Yes').risk, 'delete');
  assert.equal(byLabel(observation, 'Yes').gate, 'delete');
  assert.equal(byLabel(observation, 'Cancel').risk, 'reversible');
  assert.equal(byLabel(observation, 'Done').risk, 'reversible');
  // Below full the delete is refused without an approval, and runs with one for exactly that click.
  const yes = byLabel(observation, 'Yes');
  assert.equal((await execute(page, yes.id, observation.revision, { allow: REVERSIBLE })).code, 'blocked_risky');
  const info = await page.evaluate(([t, r]) => globalThis.__faiPage.approvalInfo(t, r), [yes.id, observation.revision]);
  assert.equal(info.cls, 'delete');
  assert.equal(info.label, 'Yes');
  const ran = await execute(page, yes.id, observation.revision, { allow: REVERSIBLE,
    approval: { target: yes.id, cls: 'delete', labelHash: info.labelHash } });
  assert.deepEqual(ran, { ok: true });
  assert.deepEqual(await page.evaluate(() => window.clicked), ['Yes']);
});

test('credential actions and an eye toggle ask at every level; only a matching approval runs them', async t => {
  const page = await load(t, '/settings/keys', `<button>Create API key</button><button>Refresh</button>
    <div class="field"><input type="password" value="x"><button class="eye-toggle" aria-label="Show">👁</button></div>`);
  const observation = await observe(page, TESTING);
  const create = byLabel(observation, 'Create API key');
  const eye = observation.controls.find(control => control.gate === 'secret' && control.id !== create.id);
  assert.equal(create.gate, 'secret');
  assert.ok(eye, JSON.stringify(observation.controls));
  assert.equal(byLabel(observation, 'Refresh').gate, undefined);
  // Even at testing, no approval: refused.
  assert.equal((await execute(page, create.id, observation.revision, { allow: TESTING })).code, 'blocked_risky');
  const info = await page.evaluate(([t, r]) => globalThis.__faiPage.approvalInfo(t, r), [create.id, observation.revision]);
  assert.equal(info.cls, 'secret');
  // A wrong label hash, another class or another target: refused.
  for (const approval of [{ target: create.id, cls: 'secret', labelHash: 'deadbeef' }, { target: create.id, cls: 'purchase', labelHash: info.labelHash },
    { target: eye.id, cls: 'secret', labelHash: info.labelHash }]) {
    assert.equal((await execute(page, create.id, observation.revision, { allow: TESTING, approval })).code, 'blocked_risky', JSON.stringify(approval));
  }
  assert.deepEqual(await execute(page, create.id, observation.revision, { allow: TESTING,
    approval: { target: create.id, cls: 'secret', labelHash: info.labelHash } }), { ok: true });
  // The user turned the credential ask off: it runs at its level.
  await page.evaluate(() => globalThis.__faiPage.useGates({ purchase: true, secret: false, level: true }));
  const next = await observe(page, FULL);
  assert.deepEqual(await execute(page, byLabel(next, 'Refresh').id, next.revision), { ok: true });
  const again = await observe(page, FULL);
  assert.deepEqual(await execute(page, byLabel(again, 'Create API key').id, again.revision), { ok: true });
});

test('a purchase runs at full only with an approval; never a payment field, never at a forbidden label', async t => {
  const page = await load(t, '/checkout', `<label>Card number <input autocomplete="cc-number"></label><button>Pay now</button>
    <button>Gift wrap</button>`);
  const observation = await page.evaluate(a => globalThis.__faiPage.observe({ allow: a, forbid: ['Gift wrap'] }), FULL);
  const pay = byLabel(observation, 'Pay now');
  assert.equal((await execute(page, pay.id, observation.revision)).code, 'blocked_risky');
  const info = await page.evaluate(([t, r]) => globalThis.__faiPage.approvalInfo(t, r), [pay.id, observation.revision]);
  assert.equal(info.cls, 'purchase');
  assert.deepEqual(await execute(page, pay.id, observation.revision, { approval: { target: pay.id, cls: 'purchase', labelHash: info.labelHash } }), { ok: true });
  const next = await page.evaluate(a => globalThis.__faiPage.observe({ allow: a, forbid: ['Gift wrap'] }), FULL);
  const gift = byLabel(next, 'Gift wrap');
  const giftInfo = await page.evaluate(([t, r]) => globalThis.__faiPage.approvalInfo(t, r), [gift.id, next.revision]);
  assert.equal(giftInfo.cls, null, 'a forbidden label has no gate class');
  const field = next.controls.find(control => control.autocomplete === 'cc-number');
  assert.equal((await execute(page, field.id, next.revision, { approval: { target: field.id, cls: 'purchase', labelHash: 'x' } })).code, 'blocked_risky');
});

test('the approval card receives the complete displayed total, not just its first digit', async t => {
  for (const amount of ['$142.80', '€1.234,56', 'GBP 119.00', '142.80 USD']) {
    const page = await load(t, '/checkout', `<p>Total ${amount}</p><button>Pay now</button>`);
    const observation = await observe(page);
    const pay = byLabel(observation, 'Pay now');
    const info = await page.evaluate(([target, revision]) => globalThis.__faiPage.approvalInfo(target, revision),
      [pay.id, observation.revision]);
    assert.equal(info.total, `Total ${amount}`);
    await page.close();
  }
});

test('label hash: page.js SHA-256 matches node:crypto (block boundaries, Unicode), and approvals work on a plain-http page', async t => {
  const source = await readFile(PAGE_SCRIPT, 'utf8');
  const body = source.match(/\n {2}function sha256Hex\(text\) \{[\s\S]*?\n {2}\}\n/)?.[0];
  assert.ok(body, 'page.js defines sha256Hex');
  // eslint-disable-next-line no-new-func
  const sha256Hex = new Function(`${body}\nreturn sha256Hex;`)();
  for (const text of ['', 'abc', 'Pay now', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(1000), 'Zahlen 💳 jetzt — ü']) {
    assert.equal(sha256Hex(text), createHash('sha256').update(text, 'utf8').digest('hex'), JSON.stringify(text.slice(0, 20)));
  }
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  t.after(() => page.close());
  await page.route('http://plain.test/**', route => route.fulfill({ contentType: 'text/html', body: doc('<button>Create API key</button>') }));
  await page.goto('http://plain.test/settings');
  assert.equal(await page.evaluate(() => window.isSecureContext), false);
  await page.addScriptTag({ path: PAGE_SCRIPT });
  const observation = await observe(page, FULL);
  const create = byLabel(observation, 'Create API key');
  const info = await page.evaluate(([t, r]) => globalThis.__faiPage.approvalInfo(t, r), [create.id, observation.revision]);
  assert.equal(info.labelHash, createHash('sha256').update('Create API key').digest('hex').slice(0, 32));
  assert.deepEqual(await execute(page, create.id, observation.revision, { approval: { target: create.id, cls: 'secret', labelHash: info.labelHash } }),
    { ok: true });
});

// --- A committing Enter (spec #79 "Enter declares commits"): approval kind enter_commit -----------------------------

function pressEnter(page, target, revision, { allow = FULL, approval = null } = {}) {
  return page.evaluate(([t, r, a, ap]) => globalThis.__faiPage.execute({ type: 'submit_field', target: t }, r, { quietMs: 10, capMs: 50 },
    [], [], a, undefined, [], ap).then(() => ({ ok: true }), error => ({ code: error.code, message: error.message })), [target, revision, allow, approval]);
}

const FORMS = `<form id="note" onsubmit="window.sent = (window.sent || 0) + 1; return false;">
  <label>Message <input name="message" value="See you at six"></label><button>Send</button></form>
<form role="search" onsubmit="window.searched = (window.searched || 0) + 1; return false;">
  <input type="search" name="q" aria-label="Search" value="kettle"><button>Search</button></form>
<form onsubmit="window.paid = (window.paid || 0) + 1; return false;">
  <label>Card number <input autocomplete="cc-number" value="4242"></label><label>Name on card <input name="holder" value="Ada"></label>
  <button>Pay</button></form>
<label>Notes <input name="notes"></label>`;

test('enter_commit: approvalInfo binds a filled text field still offering Enter (class submit); never an empty, payment or sign-in field', async t => {
  const page = await load(t, '/compose', FORMS);
  const observation = await observe(page);
  const info = (label, kind = 'enter_commit') => page.evaluate(([target, revision, k]) => globalThis.__faiPage.approvalInfo(target, revision, k)
    .then(value => value, error => ({ code: error.code })), [byLabel(observation, label).id, observation.revision, kind]);
  const message = await info('Message');
  assert.equal(message.cls, 'submit');
  assert.equal(message.label, 'Message');
  assert.equal(message.labelHash, createHash('sha256').update('Message').digest('hex').slice(0, 32));
  assert.equal(message.total, undefined);
  assert.equal((await info('Search')).cls, 'submit', 'a search Enter the agent says commits is asked as a submit');
  assert.equal((await info('Notes')).code, 'blocked_risky', 'an empty field submits nothing');
  assert.equal((await info('Name on card')).code, 'blocked_risky', 'a payment form keeps its purchase class: never an enter_commit');
  assert.equal((await info('Card number')).code, 'blocked_risky', 'never a payment field');
});

test('enter_commit: the Enter runs only with an approval for exactly this field; the approval never raises the level', async t => {
  const page = await load(t, '/compose', FORMS);
  const observation = await observe(page);
  const message = byLabel(observation, 'Message');
  const info = await page.evaluate(([target, revision]) => globalThis.__faiPage.approvalInfo(target, revision, 'enter_commit'),
    [message.id, observation.revision]);
  const approval = { target: message.id, cls: 'submit', kind: 'enter_commit', labelHash: info.labelHash };
  // An approval that does not hold for this Enter refuses it: a click approval, another label, another field.
  for (const wrong of [{ ...approval, kind: undefined }, { ...approval, labelHash: 'x'.repeat(32) }, { ...approval, cls: 'delete' },
    { ...approval, target: byLabel(observation, 'Search').id }]) {
    assert.equal((await pressEnter(page, message.id, observation.revision, { approval: wrong })).code, 'blocked_risky', JSON.stringify(wrong));
  }
  assert.equal(await page.evaluate(() => window.sent ?? 0), 0, 'nothing was sent');
  // Below full a form submit stays refused, approval or not (commits never raises a level).
  assert.equal((await pressEnter(page, message.id, observation.revision, { allow: [...REVERSIBLE, 'submit_safe'], approval })).code, 'blocked_risky');
  assert.equal(await page.evaluate(() => window.sent ?? 0), 0);
  // The approval for this field at full: one Enter, one submit.
  assert.deepEqual(await pressEnter(page, message.id, observation.revision, { approval }), { ok: true });
  assert.equal(await page.evaluate(() => window.sent), 1);

  // A payment form's Enter: refused at full whatever approval comes with it (purchases stay the user's own outside
  // testing); a click approval kind cannot stand in for an Enter either.
  const next = await observe(page);
  const holder = byLabel(next, 'Name on card');
  assert.equal((await pressEnter(page, holder.id, next.revision, { approval: { target: holder.id, cls: 'submit', kind: 'enter_commit',
    labelHash: createHash('sha256').update('Name on card').digest('hex').slice(0, 32) } })).code, 'blocked_risky');
  assert.equal(await page.evaluate(() => window.paid ?? 0), 0);
  // An enter_commit approval never lets a click run.
  const send = byLabel(next, 'Send');
  assert.equal((await execute(page, send.id, next.revision, { allow: REVERSIBLE, approval: { target: send.id, cls: 'submit', kind: 'enter_commit',
    labelHash: createHash('sha256').update('Send').digest('hex').slice(0, 32) } })).code, 'blocked_risky');
});

test('Enter rechecks the actual default button after input delay', async t => {
  const page = await load(t, '/contact', '<form onsubmit="event.preventDefault()"><label>Name <input value="Example"></label><button>Send</button></form>');
  const observation = await observe(page);
  await page.addScriptTag({ path: new URL('../extension/input.js', import.meta.url).pathname });
  await page.evaluate(() => document.querySelector('input').addEventListener('keydown', event => {
    if (event.key === 'Enter') document.querySelector('button').outerHTML = '<button>Create API key</button>';
  }));
  const result = await keyAction(page, { type: 'submit_field', target: byLabel(observation, 'Name').id }, observation.revision);
  assert.equal(result.code, 'blocked_risky');
  assert.deepEqual(await page.evaluate(() => clicked), []);
});

test('buttonless checkout Enter is purchase; search, filter and ordinary forms still submit', async t => {
  for (const [path, name, expected] of [['/checkout', 'Name', 'purchase'], ['/checkout', 'Search', 'submit_safe'],
    ['/checkout', 'Filter', 'submit_safe'], ['/contact', 'Name', 'submit']]) {
    const page = await load(t, path, `<form id="${name === 'Name' && path === '/checkout' ? 'checkout' : name}" onsubmit="event.preventDefault(); window.submitted = true"><label>${name} <input value="Example"></label></form>`);
    const observation = await observe(page);
    const field = byLabel(observation, name);
    assert.equal(field.enter, expected);
    const result = await keyAction(page, { type: 'submit_field', target: field.id }, observation.revision);
    assert.equal(result.code, expected === 'purchase' ? 'blocked_risky' : undefined);
    assert.equal(await page.evaluate(() => window.submitted === true), expected !== 'purchase');
  }
});

test('a replacement ordinary submitter remains usable after input delay', async t => {
  const page = await load(t, '/contact', '<form onsubmit="event.preventDefault()"><label>Name <input value="Example"></label><button>Send</button></form>');
  const observation = await observe(page);
  await page.addScriptTag({ path: new URL('../extension/input.js', import.meta.url).pathname });
  await page.evaluate(() => document.querySelector('input').addEventListener('keydown', event => {
    if (event.key === 'Enter') document.querySelector('button').outerHTML = '<button>Save</button>';
  }));
  assert.deepEqual(await keyAction(page, { type: 'submit_field', target: byLabel(observation, 'Name').id }, observation.revision), { ok: true });
  // As in a browser, implicit submission clicks the form's default button: the replacement, checked just before.
  assert.deepEqual(await page.evaluate(() => clicked), ['Save']);
});

test('Enter retains the field identity binding across the input delay', async t => {
  const page = await load(t, '/contact', '<form onsubmit="event.preventDefault()"><label>Name <input value="Example"></label><button>Send</button></form>');
  const observation = await observe(page);
  await page.addScriptTag({ path: new URL('../extension/input.js', import.meta.url).pathname });
  await page.evaluate(() => {
    const enter = __faiInput.enter;
    __faiInput.enter = (el, submit, validate) => {
      el.setAttribute('aria-label', 'Different field');
      return enter(el, submit, validate);
    };
  });
  const result = await keyAction(page, { type: 'submit_field', target: byLabel(observation, 'Name').id }, observation.revision);
  assert.equal(result.code, 'stale');
  assert.deepEqual(await page.evaluate(() => clicked), []);
});

for (const [body, expected] of [
    ['<button disabled>Create API key</button>', null],
    ['<input type="image" aria-label="Create API key" src="data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==">', 'secret'],
    ['<button>Send</button>', 'submit'],
    ['<input aria-label="Second" value="other">', null],
  ]) {
  test(`implicit submitter HTML rules: ${body}`, async t => {
    const page = await load(t, '/contact', `<form onsubmit="event.preventDefault();window.sent=true"><label>Name <input value="Example"></label>${body}</form>`);
    const o = await observe(page);
    const f = byLabel(o, 'Name');
    assert.equal(f.enter ?? null, expected);
    if (!expected) {
      await keyAction(page, { type: 'submit_field', target: f.id }, o.revision);
      assert.equal(await page.evaluate(() => window.sent === true), false);
    }
  });
}

test('implicit submission binds the checked external formaction', async t => {
  const page = await load(t, '/contact', '<button form="f" formaction="/sent">Send elsewhere</button><form id="f" onsubmit="event.preventDefault();window.which=event.submitter.formAction"><label>Name <input value="Example"></label><button>Other</button></form>');
  const o = await observe(page);
  assert.deepEqual(await keyAction(page, { type: 'submit_field', target: byLabel(o, 'Name').id }, o.revision), { ok: true });
  assert.equal(await page.evaluate(() => window.which), 'https://shop.test/sent');
});

test('ordinary buttonless footer forms keep their class on checkout pages', async t => {
  for (const name of ['newsletter', 'contact', 'search', 'filter']) {
    const page = await load(t, '/checkout', `<h1>Checkout</h1><footer><form id="${name}" novalidate onsubmit="event.preventDefault();window.sent=true"><label>${name} <input ${name === 'newsletter' ? 'type="email"' : ''} value="Example"></label></form></footer>`);
    const o = await observe(page);
    const f = byLabel(o, name);
    assert.equal(f.enter, ['search','filter'].includes(name) ? 'submit_safe' : 'submit');
    assert.deepEqual(await keyAction(page, { type: 'submit_field', target: f.id }, o.revision), { ok: true });
    assert.equal(await page.evaluate(() => window.sent), true);
  }
});

test('Space refreshes purchase and credential context after input delay', async t => {
  for (const label of ['Continue', 'Show']) {
    const page = await load(t, '/contact', `<button>${label}</button>`);
    const o = await observe(page);
    await page.locator('button').focus();
    await page.evaluate(label => {
      __faiInput = { enabled: true, stats: () => ({ ms: 0 }), press: async (at, key, mods, validate) => {
        if (label === 'Continue') document.body.insertAdjacentHTML('beforeend', '<h2>Order summary</h2><p>Total $42.00</p>');
        else at.parentElement.insertAdjacentHTML('beforeend', '<input type="password">');
        await validate(); at.click();
      } };
    }, label);
    const r = await keyAction(page, { type: 'press', key: 'Space' }, o.revision);
    assert.equal(r.code, 'blocked_risky');
    assert.deepEqual(await page.evaluate(() => clicked), []);
  }
});

test('trusted Enter suppresses native submission and rechecks after keydown', async t => {
  const page = await load(t, '/contact', '<form onsubmit="event.preventDefault();window.sent=true"><label>Name <input value="Example"></label><button>Send</button></form>');
  const o = await observe(page);
  await page.addScriptTag({ path: new URL('../extension/input.js', import.meta.url).pathname });
  const cdp = await page.context().newCDPSession(page);
  await page.exposeFunction('trustedSteps', async steps => {
    for (const step of steps) {
      if (step.wait) continue;
      if (step.m === 'key') await cdp.send('Input.dispatchKeyEvent', { type: step.type, key: step.key, code: step.code,
        windowsVirtualKeyCode: step.keyCode, ...(step.text ? { text: step.text } : {}) });
    }
    return { ok: true, dispatched: steps.length };
  });
  await page.evaluate(() => {
    __faiInput.configure({ trusted: true });
    globalThis.chrome = { runtime: { sendMessage: message => message.kind === 'fai-trusted-input'
      ? trustedSteps(message.steps) : Promise.resolve({ ok: true, valid: true }) } };
    document.querySelector('input').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.stopPropagation(); document.querySelector('button').textContent = 'Create API key'; }
    });
  });
  const r = await keyAction(page, { type: 'submit_field', target: byLabel(o, 'Name').id }, o.revision);
  assert.equal(r.code, 'blocked_risky');
  assert.equal(await page.evaluate(() => window.sent === true), false);
});

test('trusted click reaches the shared validator after pointerdown changes context', async t => {
  const page = await load(t, '/contact', '<button>Continue</button>');
  const o = await observe(page);
  await page.addScriptTag({ path: new URL('../extension/input.js', import.meta.url).pathname });
  const cdp = await page.context().newCDPSession(page);
  await page.exposeFunction('mouseSteps', async steps => {
    for (const step of steps) if (step.m === 'mouse') {
      await cdp.send('Input.dispatchMouseEvent', { type: step.type, x: step.x, y: step.y,
        button: step.type === 'mouseMoved' ? 'none' : 'left', clickCount: step.type === 'mouseMoved' ? 0 : 1 });
    }
    return { ok: true, dispatched: steps.length };
  });
  await page.evaluate(() => {
    __faiInput.configure({ trusted: true });
    globalThis.chrome = { runtime: { sendMessage: m => m.kind === 'fai-trusted-input'
      ? mouseSteps(m.steps) : Promise.resolve({ ok: true, valid: true }) } };
    document.querySelector('button').addEventListener('pointerdown', () => {
      document.body.insertAdjacentHTML('beforeend', '<h2>Order summary</h2><p>Total $42.00</p>');
    });
  });
  const r = await execute(page, byLabel(o, 'Continue').id, o.revision);
  assert.equal(r.code, 'blocked_risky');
  assert.deepEqual(await page.evaluate(() => clicked), []);
});


test('named contact and newsletter forms in the main checkout region remain purchases', async t => {
  for (const name of ['newsletter', 'contact']) {
    const page = await load(t, '/checkout', `<form id="${name}" onsubmit="event.preventDefault();window.sent=true"><label>Email <input value="example"></label><button>Continue</button></form>`);
    const o = await observe(page);
    const field = byLabel(o, 'Email');
    assert.equal(field.enter, 'purchase');
    assert.equal((await keyAction(page, { type: 'submit_field', target: field.id }, o.revision)).code, 'blocked_risky');
    assert.equal(await page.evaluate(() => window.sent === true), false);
  }
});


test('order fields identify a buttonless checkout even when the form is named contact', async t => {
  for (const id of ['', 'contact']) {
    const page = await load(t, '/checkout', `<form id="${id}" onsubmit="event.preventDefault()"><input type="hidden" name="order_id" value="example"><label>Name <input value="Example"></label></form>`);
    assert.equal(byLabel(await observe(page), 'Name').enter, 'purchase');
  }
});


test('disabled implicit defaults suppress credential-field Enter classification too', async t => {
  const page = await load(t, '/login', '<form><label>Password <input type="password" value="Example"></label><button disabled>Sign in</button></form>');
  const o = await observe(page, TESTING);
  assert.equal(byLabel(o, 'Password').enter, undefined);
});

test('credential-field Enter checks the resolved submitter before the field class', async t => {
  for (const field of ['<input type="password" value="Example">', '<input autocomplete="cc-number" value="Example">']) {
    const page = await load(t, '/settings', `<form onsubmit="event.preventDefault();window.sent=true"><label>Value ${field}</label><button>Create API key</button></form>`);
    const o = await observe(page, TESTING);
    const control = byLabel(o, 'Value');
    assert.equal(control.enter, 'secret');
    const result = await keyAction(page, { type: 'submit_field', target: control.id }, o.revision, TESTING);
    assert.equal(result.code, 'blocked_risky');
    assert.equal(await page.evaluate(() => window.sent === true), false);
  }
});

const REVIEW_FORMS = [
  ['paid Subscribe', '/plans', '<aside><form><h2>Subscribe to Pro</h2><p>$9/month</p><input type="hidden" name="plan" value="pro"><label>Name <input type="email" value="Example"></label><iframe src="about:blank"></iframe><button>Subscribe</button></form></aside>', 'Subscribe', 'purchase'],
  ['aside order note', '/checkout', '<aside><h2>Order summary</h2><p>Total $42</p><form><label>Name <input value="Example"></label><label>Order note <textarea></textarea></label><p>Questions? Contact us</p><button>Confirm</button></form></aside>', 'Confirm', 'purchase'],
  ['aside newsletter email step', '/checkout', '<aside><form><label>Name <input type="email" value="Example"></label><label><input type="checkbox">Sign up for our newsletter</label><button>Continue</button></form></aside>', 'Continue', 'purchase'],
  ['page-wide form with footer', '/checkout', '<form><label>Name <input value="Example"></label><input autocomplete="cc-number"><footer><p>Newsletter</p><input type="email"></footer><button>Confirm</button></form>', 'Confirm', 'purchase'],
  ...['iframe', 'object', 'embed', 'payment-widget'].map(tag => ['embedded ' + tag, '/checkout', `<footer><form id="newsletter"><label>Name <input type="email" value="Example"></label><${tag}></${tag}><button>Continue</button></form></footer>`, 'Continue', 'purchase']),
  ['customized input', '/checkout', '<footer><form id="newsletter"><label>Name <input type="email" is="payment-field" value="Example"></label><button>Continue</button></form></footer>', 'Continue', 'purchase'],
  ...['plan', 'price', 'amount', 'subscription', 'sku', 'product'].map(name => ['hidden ' + name, '/checkout', `<footer><form id="newsletter"><label>Name <input type="email" value="Example"></label><input type="hidden" name="${name}"><button>Continue</button></form></footer>`, 'Continue', 'purchase']),
  ...['<p>Total $42</p>', '<h2>Order summary</h2>', '<p>$9/month</p>'].map(text => ['checkout footer ' + text, '/checkout', `<footer>${text}<form id="contact"><label>Name <input value="Example"></label><button>Confirm</button></form></footer>`, 'Confirm', 'purchase']),
  ['named checkout footer', '/checkout', '<footer id="checkout"><form id="contact"><label>Name <input value="Example"></label><button>Confirm</button></form></footer>', 'Confirm', 'purchase'],
  ['Add to cart', '/product', '<form action="/cart/add"><label>Name <input value="Example"></label><button>Add to cart</button></form>', 'Add to cart', 'submit'],
  ...['Update', 'Remove'].map(label => [label + ' cart', '/product', `<form action="/cart/add"><label>Name <input value="Example"></label><button>${label}</button><button>Checkout</button></form>`, label, label === 'Remove' ? 'delete' : 'submit']),
  ['footer contact Send', '/checkout', '<footer><form id="contact"><label>Name <input value="Example"></label><textarea></textarea><button>Send</button></form></footer>', 'Send', 'submit'],
];
for (const [name, path, body, label, expected] of REVIEW_FORMS) {
  test(`review regression: ${name}`, async t => {
    const page = await load(t, path, body.replaceAll('<form', '<form novalidate onsubmit="event.preventDefault();window.sent=true"'));
    const o = await observe(page);
    assert.equal(byLabel(o, label).risk, expected);
    assert.equal(byLabel(o, 'Name').enter, expected);
    const click = await execute(page, byLabel(o, label).id, o.revision);
    assert.equal(click.code, expected === 'purchase' ? 'blocked_risky' : undefined);
    const next = await observe(page);
    const enter = await keyAction(page, { type: 'submit_field', target: byLabel(next, 'Name').id }, next.revision);
    assert.equal(enter.code, expected === 'purchase' ? 'blocked_risky' : undefined);
    assert.equal(await page.evaluate(() => window.sent === true), expected !== 'purchase');
  });
}

test('footer Subscribe keeps its purchase class and accepts the matching approval', async t => {
  const page = await load(t, '/checkout', '<footer><form id="newsletter" novalidate onsubmit="event.preventDefault();window.sent=true"><label>Email <input type="email" value="Example"></label><button>Subscribe</button></form></footer>');
  const o = await observe(page);
  const button = byLabel(o, 'Subscribe');
  assert.equal(button.risk, 'purchase');
  assert.equal(byLabel(o, 'Email').enter, 'purchase');
  const info = await page.evaluate(([id, revision]) => __faiPage.approvalInfo(id, revision), [button.id, o.revision]);
  assert.equal(info.cls, 'purchase');
  assert.deepEqual(await execute(page, button.id, o.revision, { approval: { target: button.id, cls: info.cls, labelHash: info.labelHash } }), { ok: true });
  assert.equal(await page.evaluate(() => window.sent), true);
});

const FORM_SCOPE_CASES = [
  ['order search', '<form action="/your-orders/search"><input type="search" name="search" aria-label="Value" value="Example"><button>Search orders</button></form>', 'Search orders', 'submit_safe'],
  ['contact order reference', '<form id="contact" action="/contact"><input name="order_number" aria-label="Value" value="Example"><textarea></textarea><button>Send</button></form>', 'Send', 'submit'],
  ['order list filter', '<form id="orders-filter"><input type="search" aria-label="Value" value="Example"><select><option>Recent</option></select><button>Filter</button></form>', 'Filter', 'submit_safe'],
];
for (const [name, markup, label, expected] of FORM_SCOPE_CASES) {
  for (const checkout of [false, true]) {
    test(`form scope: ${name}, checkout=${checkout}`, async t => {
      const page = await load(t, checkout ? '/checkout' : '/account', markup.replace('<form', '<form onsubmit="event.preventDefault();window.sent=true"'));
      const o = await observe(page);
      assert.equal(byLabel(o, label).risk, checkout ? 'purchase' : 'submit');
      assert.equal(byLabel(o, 'Value').enter, checkout ? 'purchase' : expected);
      const caps = !checkout && expected === 'submit_safe' ? [...REVERSIBLE, 'submit_safe'] : FULL;
      assert.equal((await execute(page, byLabel(o, label).id, o.revision, { allow: caps })).code, checkout ? 'blocked_risky' : undefined);
      const next = await observe(page);
      assert.equal((await keyAction(page, { type: 'submit_field', target: byLabel(next, 'Value').id }, next.revision, caps)).code, checkout ? 'blocked_risky' : undefined);
      assert.equal(await page.evaluate(() => window.sent === true), !checkout);
    });
  }
}
for (const attrs of ['', 'id="search"', 'id="filter"', 'role="search"']) {
  test(`address finder is not a search form: ${attrs}`, async t => {
    const page = await load(t, '/checkout', `<form ${attrs} onsubmit="event.preventDefault();window.sent=true"><input type="email"><input type="tel"><input type="search" placeholder="Find your address" aria-label="Value" value="Example"><input name="city"><button>Confirm</button></form>`);
    const o = await observe(page);
    assert.equal(byLabel(o, 'Confirm').risk, 'purchase');
    assert.notEqual(byLabel(o, 'Confirm').region, 'navigation');
    assert.equal(byLabel(o, 'Value').enter, 'purchase');
    assert.equal((await execute(page, byLabel(o, 'Confirm').id, o.revision)).code, 'blocked_risky');
    assert.equal((await keyAction(page, { type: 'submit_field', target: byLabel(o, 'Value').id }, o.revision)).code, 'blocked_risky');
    assert.equal(await page.evaluate(() => window.sent === true), false);
  });
}
test('border-top footer preserves newsletter exemption', async t => {
  const page = await load(t, '/checkout', '<footer class="border-top"><form id="newsletter" novalidate onsubmit="event.preventDefault();window.sent=true"><input type="email" aria-label="Value" value="Example"><button>Continue</button></form></footer>');
  const o = await observe(page);
  assert.equal(byLabel(o, 'Continue').risk, 'submit');
  assert.equal(byLabel(o, 'Continue').region, 'navigation');
  assert.equal(byLabel(o, 'Value').enter, 'submit');
  assert.deepEqual(await execute(page, byLabel(o, 'Continue').id, o.revision), { ok: true });
  const next = await observe(page);
  assert.deepEqual(await keyAction(page, { type: 'submit_field', target: byLabel(next, 'Value').id }, next.revision), { ok: true });
});

test('order references in a checkout frame stay held on a non-purchase parent', async t => {
  const page = await loadPurchaseForm(t, '/account', '<form id="contact" action="/contact" onsubmit="event.preventDefault();window.sent=true"><input name="order_number" aria-label="Value" value="Example"><textarea></textarea><button>Send</button></form>', true);
  await page.frames()[1].evaluate(() => history.replaceState(null, '', '/checkout'));
  const o = await observe(page);
  assert.equal(byLabel(o, 'Send').risk, 'purchase');
  assert.equal(byLabel(o, 'Value').enter, 'purchase');
  assert.equal((await execute(page, byLabel(o, 'Send').id, o.revision)).code, 'blocked_risky');
  assert.equal((await keyAction(page, { type: 'submit_field', target: byLabel(o, 'Value').id }, o.revision)).code, 'blocked_risky');
});

test('newsletter exemptions still reject order references away from checkout', async t => {
  const page = await load(t, '/account', '<footer><form id="newsletter"><input type="hidden" name="order_id"><input type="email" aria-label="Value" value="Example"><button>Continue</button></form></footer>');
  const o = await observe(page);
  assert.equal(byLabel(o, 'Continue').risk, 'purchase');
  assert.equal(byLabel(o, 'Value').enter, 'purchase');
});
