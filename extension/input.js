// Realistic synthetic input for page.js: injected into the same isolated world right before it (background.js
// executeScript files ['input.js', 'page.js']), once per document. page.js decides what may run (targets, guardrails,
// navigation checks); this file only decides how the input looks to the page: the event sequences a mouse, a keyboard
// and a wheel produce, with their coordinates, modifiers and human timing, instead of el.click() (a lone click with
// pointerId -1 at 0,0), a value set with no key events, or an instant 70% scroll.
//
// What it cannot change: every event dispatched from a content script has isTrusted false, and nothing here gives a
// page transient user activation. See docs/REFERENCE.md "Detection".
//
// Nothing is written to the page: no DOM attributes, styles, globals in the page's own world (this runs in the
// extension's isolated world), console output or storage. Without this file page.js falls back to its plain input.
(() => {
  if (globalThis.__faiInput) return;

  const config = {
    enabled: true,
    // Think time before each action (ms, a jittered draw between the two).
    think: [15, 70],
    // Typing: characters typed key by key while the planned rhythm stays within this much time (a whole value within
    // RHYTHM.slack of it is typed in full) and up to this many characters, the rest inserted in one piece (as a paste
    // does). The budget covers what a form field usually takes (an address, a query, a name: about 60 characters are
    // typed whole), so the rhythm runs to the end of the value instead of stopping after its first groups; only long
    // text ends in an insertion. A fill stays well inside the daemon's command timeout and trusted-input.js's bounds
    // (TRUSTED_MAX_STEPS, TRUSTED_MAX_UNTIL_MS).
    typeBudgetMs: 6000,
    maxTyped: 80,
    // The typist's speed for this session (RHYTHM): the worker sends one seed per lease, so every document of a task
    // types at the same pace; 0 means a seed of this document's own.
    rhythmSeed: 0,
    // Test hooks: a seed for the per-key draws (0: Math.random), and the chance of a slip per letter (null: RHYTHM's).
    keySeed: 0,
    slipRate: null,
    // A reveal wheels up to this many CSS pixels within 1.5 s; farther targets keep the instant fallback.
    revealMaxPx: 12000,
    // Trusted input (the worker's chrome.debugger replay, trusted-input.js): set by the worker per call, only when
    // the user turned it on in a build that has the permission.
    trusted: false,
  };
  const totals = { actions: 0, ms: 0 };

  // The pointer, in top-document viewport coordinates, and the element it is over (the last over/enter target).
  let cursor = null;
  let hovered = null;
  // A field typed into whose change event is due: fired when focus leaves it (a later click or fill) or on Enter,
  // as the browser fires it for a user's typing; never for a value set without typing.
  let pending = null;

  const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  const FOCUSABLE = 'a[href],area[href],button,input,select,textarea,iframe,summary,[tabindex],[contenteditable]';

  const random = (low, high) => low + Math.random() * (high - low);
  // A bell-shaped draw around `mean` (sum of three uniforms), never below `floor`.
  const jitter = (mean, spread, floor = 0) => Math.max(floor, mean + (Math.random() + Math.random() + Math.random() - 1.5) * spread);
  // Timers in a hidden tab are throttled to one a second; there is no one to look human to there, so no waits.
  const pause = ms => (!config.enabled || ms <= 0 || document.hidden
    ? Promise.resolve()
    : new Promise(resolve => setTimeout(resolve, Math.round(ms))));

  function think() {
    return pause(random(config.think[0], config.think[1]));
  }

  function viewOf(node) {
    return node?.ownerDocument?.defaultView ?? window;
  }

  function composedParent(node) {
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const parent = node.parentNode;
    return parent && parent.nodeType === 11 ? parent.host ?? null : null;
  }

  function within(node, el) {
    for (let n = node; n; n = composedParent(n)) if (n === el) return true;
    return false;
  }

  function deepActive(doc) {
    let active = doc.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  function deepHit(doc, x, y) {
    let hit = doc.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const root = hit.shadowRoot;
      const inner = root.elementFromPoint(x, y);
      const next = inner && inner !== hit ? inner : root.elementsFromPoint?.(x, y).find(node => node !== hit && root.contains(node));
      if (!next || next === hit) break;
      hit = next;
    }
    return hit;
  }

  // Where a document's viewport sits in the top document's viewport (a same-origin frame's content box).
  function frameOffset(doc) {
    let x = 0;
    let y = 0;
    let view = doc.defaultView;
    for (let depth = 0; view && depth < 10; depth++) {
      let frame = null;
      try {
        frame = view.frameElement;
      } catch {
        frame = null;
      }
      if (!frame) break;
      const rect = frame.getBoundingClientRect();
      const style = frame.ownerDocument.defaultView.getComputedStyle(frame);
      x += rect.left + frame.clientLeft + (parseFloat(style.paddingLeft) || 0);
      y += rect.top + frame.clientTop + (parseFloat(style.paddingTop) || 0);
      view = frame.ownerDocument.defaultView;
    }
    return { x, y };
  }

  // Screen coordinates for a top-viewport point: the window's position plus the browser's own frame and toolbars.
  function screenOf(x, y) {
    const side = Math.max(0, Math.round((outerWidth - innerWidth) / 2));
    const top = Math.max(0, outerHeight - innerHeight - side);
    return { screenX: Math.round(screenX + side + x), screenY: Math.round(screenY + top + y) };
  }

  // A coordinate as a mouse reports it: whole CSS pixels at 1x, device-pixel steps on a high-density screen.
  function px(value) {
    const ratio = devicePixelRatio || 1;
    return ratio > 1 ? Math.round(value * ratio) / ratio : Math.round(value);
  }

  function mouseInit(view, x, y, extra = {}) {
    const offset = frameOffset(view.document);
    return {
      bubbles: true, cancelable: true, composed: true, view, detail: 0,
      clientX: x, clientY: y, ...screenOf(x + offset.x, y + offset.y),
      button: 0, buttons: 0, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, relatedTarget: null,
      ...extra,
    };
  }

  function pointerInit(init, extra = {}) {
    return {
      ...init, detail: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1,
      pressure: init.buttons ? 0.5 : 0, tangentialPressure: 0, tiltX: 0, tiltY: 0, twist: 0, ...extra,
    };
  }

  function fire(target, type, Kind, init) {
    const view = viewOf(target);
    const Constructor = view[Kind] ?? globalThis[Kind];
    return target.dispatchEvent(new Constructor(type, init));
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Pointer
  // ---------------------------------------------------------------------------------------------------------------

  function chain(node) {
    const list = [];
    for (let n = node; n;) {
      list.push(n);
      const parent = composedParent(n);
      // A frame is hovered in its parent document while the pointer is over its content document.
      try { n = parent ?? n.ownerDocument.defaultView.frameElement; }
      catch { n = parent; }
    }
    return list;
  }

  // Firefox sends pointer boundaries, pointermove, mouse boundaries, then mousemove. Each containing document
  // keeps its own hovered target (the frame element in its parent), with coordinates local to that document.
  function hoverTo(next, view, x, y, movement = {}) {
    const start = frameOffset(view.document);
    const topX = px(x + start.x);
    const topY = px(y + start.y);
    // A path planned in the parent viewport may pass over a frame between its endpoints. Native movement reaches
    // that frame's content too; its border remains a parent-document target.
    for (let depth = 0; next && depth < 10; depth++) {
      let child = null;
      try {
        child = next.contentDocument;
        if (child?.defaultView.origin !== view.origin) child = null;
      } catch { child = null; }
      if (!child?.defaultView || !child.documentElement) break;
      const inner = frameOffset(child);
      const localX = topX - inner.x, localY = topY - inner.y;
      if (localX < 0 || localY < 0 || localX >= child.defaultView.innerWidth || localY >= child.defaultView.innerHeight) break;
      next = deepHit(child, localX, localY) ?? child.documentElement;
      view = child.defaultView;
      x = localX;
      y = localY;
    }
    const prev = hovered?.isConnected ? hovered : null;
    const prevChain = prev ? chain(prev) : [];
    const nextChain = next ? chain(next) : [];
    const targets = nodes => {
      const docs = new Map();
      for (const node of nodes) if (!docs.has(node.ownerDocument)) docs.set(node.ownerDocument, node);
      return docs;
    };
    const before = targets(prevChain);
    const after = targets(nextChain);
    const local = (doc, relatedTarget, mouse) => {
      const origin = frameOffset(doc);
      const clientX = topX - origin.x;
      const clientY = topY - origin.y;
      // Firefox retains subpixels on pointer events in a fractionally positioned frame, rounds mouse clients,
      // and reports the same screen point in every containing document.
      return mouseInit(doc.defaultView, mouse ? Math.round(clientX) : clientX, mouse ? Math.round(clientY) : clientY,
        { relatedTarget, ...screenOf(topX, topY) });
    };
    const quiet = { bubbles: false, cancelable: false, composed: false };
    for (const [Kind, wrap] of [['PointerEvent', pointerInit], ['MouseEvent', init => init]]) {
      const mouse = Kind === 'MouseEvent';
      const prefix = mouse ? 'mouse' : 'pointer';
      for (const [doc, target] of before) {
        if (target === after.get(doc)) continue;
        const out = local(doc, after.get(doc) ?? null, mouse);
        fire(target, `${prefix}out`, Kind, wrap(out));
        for (const node of prevChain.filter(node => node.ownerDocument === doc && !nextChain.includes(node))) {
          fire(node, `${prefix}leave`, Kind, wrap({ ...out, ...quiet }));
        }
      }
      for (const [doc, target] of [...after].reverse()) {
        if (target === before.get(doc)) continue;
        const over = local(doc, before.get(doc) ?? null, mouse);
        fire(target, `${prefix}over`, Kind, wrap(over));
        for (const node of nextChain.filter(node => node.ownerDocument === doc && !prevChain.includes(node)).reverse()) {
          fire(node, `${prefix}enter`, Kind, wrap({ ...over, ...quiet }));
        }
      }
      if (next) {
        const init = { ...local(view.document, null, mouse), ...movement };
        fire(next, `${prefix}move`, Kind, wrap(init));
      }
    }
    hovered = next;
  }

  // Where the pointer starts in a document it has not moved in yet: resting somewhere a few hundred pixels from the
  // target, inside the viewport.
  function restingPoint(view, x, y) {
    const angle = random(0, Math.PI * 2);
    const distance = random(150, 380);
    return {
      x: Math.min(view.innerWidth - 2, Math.max(1, x + Math.cos(angle) * distance)),
      y: Math.min(view.innerHeight - 2, Math.max(1, y + Math.sin(angle) * distance)),
    };
  }

  // The points of a pointer path to (x, y) in `doc`'s viewport: from where the pointer is (or a resting point) along a
  // slightly curved, decelerating line, with the gap after each point; the last point is exactly (x, y).
  function pathTo(doc, x, y) {
    const view = doc.defaultView;
    const offset = frameOffset(doc);
    let start = cursor ? { x: cursor.x - offset.x, y: cursor.y - offset.y } : restingPoint(view, x, y);
    if (start.x < 0 || start.y < 0 || start.x >= view.innerWidth || start.y >= view.innerHeight) start = restingPoint(view, x, y);
    const dx = x - start.x;
    const dy = y - start.y;
    const distance = Math.hypot(dx, dy);
    const steps = distance < 3 ? 1 : Math.min(7, Math.max(3, Math.round(distance / 110)));
    const bow = (Math.random() - 0.5) * Math.min(60, distance * 0.2);
    const nx = distance ? -dy / distance : 0;
    const ny = distance ? dx / distance : 0;
    const points = [];
    let last = { x: px(start.x), y: px(start.y) };
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const eased = 1 - (1 - t) ** 2.4;
      const curve = Math.sin(Math.PI * t) * bow;
      let sx = i === steps ? x : start.x + dx * eased + nx * curve + random(-1, 1);
      let sy = i === steps ? y : start.y + dy * eased + ny * curve + random(-1, 1);
      sx = px(Math.min(view.innerWidth - 1, Math.max(0, sx)));
      sy = px(Math.min(view.innerHeight - 1, Math.max(0, sy)));
      points.push({ x: sx, y: sy, movementX: Math.round(sx - last.x), movementY: Math.round(sy - last.y), gap: i < steps ? jitter(13, 8, 6) : 0 });
      last = { x: sx, y: sy };
    }
    return { points, offset };
  }

  // Moves the pointer to (x, y) in `doc`'s viewport (pathTo): pointermove and mousemove at each point (with
  // movementX/Y), and the boundary events wherever the element under it changes.
  async function moveTo(doc, x, y) {
    const view = doc.defaultView;
    const { points, offset } = pathTo(doc, x, y);
    for (const point of points) {
      const hit = deepHit(doc, point.x, point.y) ?? doc.documentElement;
      hoverTo(hit, view, point.x, point.y, { movementX: point.movementX, movementY: point.movementY });
      cursor = { x: point.x + offset.x, y: point.y + offset.y };
      if (point.gap) await pause(point.gap);
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Trusted input: the same sequences as steps for the worker to replay through chrome.debugger (trusted-input.js),
  // in top-viewport coordinates. Each call resolves { ok, dispatched }; nothing dispatched means the caller's own
  // events go out instead (the setting off, a build without the permission, Firefox, an attach Chrome refused).
  // ---------------------------------------------------------------------------------------------------------------

  // `deadline` (ms from the first step): past it the worker presses no more keys, releases what is held and says
  // `late`.
  async function sendTrusted(steps, { deadline } = {}) {
    if (!config.trusted || document.hidden || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return { ok: false, dispatched: 0 };
    let reply;
    try {
      reply = await chrome.runtime.sendMessage({
        kind: 'fai-trusted-input', steps, viewport: { width: innerWidth, height: innerHeight },
        ...(Number.isFinite(deadline) ? { deadline: Math.round(deadline) } : {}),
      });
    } catch {
      return { ok: false, dispatched: 0, uncertain: true };
    }
    // Revoked authority is not a transport refusal. Abort the input action rather than replaying any pointer,
    // keyboard or text steps synthetically after Stop, cancellation, or an expired automatic stage.
    if (reply?.cancelled === true) throw Object.assign(new Error('Trusted input authority expired or was cancelled'), { code: 'target_unavailable' });
    return reply && typeof reply.dispatched === 'number' ? reply : { ok: false, dispatched: 0, uncertain: true };
  }

  function trustedMoves(doc, x, y) {
    const { points, offset } = pathTo(doc, x, y);
    const steps = [];
    for (const point of points) {
      steps.push({ m: 'mouse', type: 'mouseMoved', x: point.x + offset.x, y: point.y + offset.y });
      if (point.gap) steps.push({ wait: Math.round(point.gap) });
    }
    return { steps, end: { x: points.at(-1).x + offset.x, y: points.at(-1).y + offset.y } };
  }

  // Explicit link clicks have their own bounded motor profile. The constants are product tuning, not measured
  // universal human timings. Other pointer users (typing focus, hover and wheel positioning) keep pathTo's profile.
  function clickPlan(start, end, fragment, draw = Math.random) {
    const between = (low, high) => low + draw() * (high - low);
    const clamp = (low, high, value) => Math.min(high, Math.max(low, value));
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const distance = Math.hypot(dx, dy);
    const width = Math.max(8, Math.min(fragment?.width || 8, fragment?.height || 8));
    const preparation = Math.round(between(15, 35));
    const variation = between(0.92, 1.08);
    const travel = distance < 1 ? 0 : Math.round(clamp(80, 260,
      clamp(80, 260, 40 + 45 * Math.log2(1 + distance / width)) * variation));
    const hover = Math.round(between(20, 50));
    const hold = Math.round(between(55, 95));
    const count = travel ? Math.max(2, Math.ceil(travel / 16)) : 1;
    const bow = between(-1, 1) * Math.min(24, distance * 0.06);
    const points = [];
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      const eased = t ** 3 * (10 + t * (-15 + 6 * t));
      const bend = Math.sin(Math.PI * eased) * bow;
      points.push({
        x: i === count ? end.x : start.x + dx * eased - (distance ? dy / distance : 0) * bend,
        y: i === count ? end.y : start.y + dy * eased + (distance ? dx / distance : 0) * bend,
        at: Math.round(travel * t),
      });
    }
    return { preparation, travel, hover, hold, total: preparation + travel + hover + hold, points };
  }

  // Worker timers remain usable when the task window is minimized. They do not activate the tab or require the
  // debugger. An absent worker is supported only for visible standalone input fixtures; hidden input fails closed.
  async function clickPause(ms) {
    if (!config.enabled || ms <= 0) return true;
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      try {
        const reply = await chrome.runtime.sendMessage({ kind: 'fai-click-delay', ms: Math.min(450, Math.ceil(ms)) });
        return reply?.ok === true && reply?.paced === true;
      } catch {
        return false;
      }
    }
    if (document.hidden) return false;
    await pause(ms);
    return !document.hidden;
  }

  async function clickMotion(doc, plan, offset, trusted) {
    const view = doc.defaultView;
    const points = plan.points.map(point => ({ ...point,
      x: px(Math.min(view.innerWidth - 1, Math.max(0, point.x))),
      y: px(Math.min(view.innerHeight - 1, Math.max(0, point.y))),
    }));
    if (trusted) {
      const steps = [];
      for (const point of points) {
        steps.push({ until: point.at }, { m: 'mouse', type: 'mouseMoved', x: point.x + offset.x, y: point.y + offset.y });
      }
      const reply = await sendTrusted(steps);
      if (reply.uncertain) return { ok: false, trusted: true };
      if (reply.dispatched) {
        if (!reply.ok) return { ok: false, trusted: true };
        const end = points.at(-1);
        cursor = { x: end.x + offset.x, y: end.y + offset.y };
        return { ok: true, trusted: true };
      }
    }
    const started = performance.now();
    for (const point of points) {
      // Absolute deadlines account for time spent in handlers/transport instead of adding the interval again.
      if (!(await clickPause(Math.max(0, point.at - (performance.now() - started))))) return { ok: false };
      const { x, y } = point;
      const previous = cursor ? { x: cursor.x - offset.x, y: cursor.y - offset.y } : { x, y };
      const hit = deepHit(doc, x, y) ?? doc.documentElement;
      hoverTo(hit, view, x, y, { movementX: Math.round(x - previous.x), movementY: Math.round(y - previous.y) });
      cursor = { x: x + offset.x, y: y + offset.y };
    }
    return { ok: true, trusted: false };
  }

  function visibleRect(el) {
    const view = viewOf(el);
    const rect = el.getBoundingClientRect();
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, view.innerWidth);
    const bottom = Math.min(rect.bottom, view.innerHeight);
    if (right - left < 1 || bottom - top < 1) return null;
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  }

  // A point a person would aim at: near the middle of the element's visible part. A covered element has no point.
  function aimAt(el) {
    const doc = el.ownerDocument;
    const rect = visibleRect(el);
    if (rect) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const spread = attempt < 7 ? 0.32 : 0;
        const fx = 0.5 + (Math.random() + Math.random() - 1) * spread;
        const fy = 0.5 + (Math.random() + Math.random() - 1) * spread;
        const x = px(rect.left + rect.width * fx);
        const y = px(rect.top + rect.height * fy);
        if (x < rect.left || y < rect.top || x >= rect.right || y >= rect.bottom) continue;
        const hit = deepHit(doc, x, y);
        if (hit && within(hit, el)) return { x, y };
      }
    }
    return null;
  }

  function disabled(el) {
    try {
      return Boolean(el.matches?.(':disabled'));
    } catch {
      return false;
    }
  }

  // The change event a user's typing earns when the field loses focus (or on Enter), fired once.
  function commitPending(nextFocus) {
    if (!pending || pending.el === nextFocus) return;
    const { el, start } = pending;
    pending = null;
    if (el.isConnected && el.value !== start) fire(el, 'change', 'Event', { bubbles: true, cancelable: false });
  }

  // A typed field that loses focus some other way (the page moves focus, the user clicks elsewhere) gets its change
  // then, as the browser gives a user's typing. One capture listener per window, in this isolated world only.
  const blurWatched = new WeakSet();
  function watchBlur(view) {
    if (blurWatched.has(view)) return;
    blurWatched.add(view);
    view.addEventListener('blur', event => {
      if (pending && event.target === pending.el) commitPending(null);
    }, { capture: true });
  }

  // A press's default action: focus to the nearest focusable element under it, or, on nothing focusable, off the
  // focused element (the page sees its blur), as a mouse button does.
  function pressFocus(target) {
    let node = target;
    while (node && !(node.matches?.(FOCUSABLE) && !disabled(node) && node.getAttribute?.('contenteditable') !== 'false')) {
      node = composedParent(node);
    }
    const doc = target.ownerDocument;
    const active = deepActive(doc);
    if (node) {
      if (node !== active) {
        commitPending(node);
        // focusVisible false: a mouse press shows no focus ring on a button (a text field shows its own regardless).
        node.focus({ preventScroll: true, focusVisible: false });
      }
      return;
    }
    if (active && active !== doc.body && active !== doc.documentElement) {
      commitPending(null);
      active.blur();
    }
  }

  // A reveal shares one wheel deadline across ancestor scrollers and same-origin frames. Hidden documents keep
  // the instant path; unsupported axes, excessive distance and wheels that do not reveal the target still jump.
  async function reveal(el, { block = 'center', inline = 'nearest', deadline = Date.now() + 1500 } = {}) {
    const view = viewOf(el);
    const doc = el.ownerDocument;
    const jump = () => el.scrollIntoView({ block, inline, behavior: 'instant' });
    const bounds = node => {
      const owner = node.ownerDocument;
      const win = owner.defaultView;
      const area = { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight };
      const padding = (style, edge, size) => {
        const value = style[edge];
        return (parseFloat(value) || 0) * (value.endsWith('%') ? size / 100 : 1);
      };
      for (let parent = composedParent(node); parent; parent = composedParent(parent)) {
        const style = win.getComputedStyle(parent);
        const root = parent === owner.scrollingElement;
        const box = root ? { left: 0, top: 0 } : parent.getBoundingClientRect();
        const width = root ? win.innerWidth : parent.clientWidth;
        const height = root ? win.innerHeight : parent.clientHeight;
        const left = box.left + (root ? 0 : parent.clientLeft);
        const top = box.top + (root ? 0 : parent.clientTop);
        if (root || /auto|scroll|overlay|hidden|clip/.test(style.overflowX)) {
          area.left = Math.max(area.left, left + padding(style, 'scrollPaddingLeft', width));
          area.right = Math.min(area.right, left + width - padding(style, 'scrollPaddingRight', width));
        }
        if (root || /auto|scroll|overlay|hidden|clip/.test(style.overflowY)) {
          area.top = Math.max(area.top, top + padding(style, 'scrollPaddingTop', height));
          area.bottom = Math.min(area.bottom, top + height - padding(style, 'scrollPaddingBottom', height));
        }
      }
      return area;
    };
    const inView = () => {
      const rect = el.getBoundingClientRect();
      const style = view.getComputedStyle(el);
      let left = rect.left - (parseFloat(style.scrollMarginLeft) || 0);
      let right = rect.right + (parseFloat(style.scrollMarginRight) || 0);
      let top = rect.top - (parseFloat(style.scrollMarginTop) || 0);
      let bottom = rect.bottom + (parseFloat(style.scrollMarginBottom) || 0);
      let node = el;
      for (;;) {
        const area = bounds(node);
        if (bottom <= area.top || top >= area.bottom || right <= area.left || left >= area.right) return false;
        if (bottom - top <= area.bottom - area.top && (top < area.top - 1 || bottom > area.bottom + 1)) return false;
        if (right - left <= area.right - area.left && (left < area.left - 1 || right > area.right + 1)) return false;
        let parent = null;
        try { parent = node.ownerDocument.defaultView.frameElement; } catch { /* inaccessible parent */ }
        if (!parent) break;
        const offset = frameOffset(node.ownerDocument);
        const origin = frameOffset(parent.ownerDocument);
        left += offset.x - origin.x;
        right += offset.x - origin.x;
        top += offset.y - origin.y;
        bottom += offset.y - origin.y;
        node = parent;
      }
      // Rectangle overlap alone accepts controls behind sticky headers. Use the click's own hit test, then
      // check that point through every containing frame, where a parent overlay can cover the child too.
      const point = aimAt(el);
      if (!point) return false;
      let x = point.x, y = point.y;
      node = el;
      for (;;) {
        const owner = node.ownerDocument;
        if (x < 0 || y < 0 || x >= owner.defaultView.innerWidth || y >= owner.defaultView.innerHeight) return false;
        const hit = deepHit(owner, x, y);
        if (!hit || !within(hit, node)) return false;
        let parent = null;
        try { parent = owner.defaultView.frameElement; } catch { /* inaccessible parent */ }
        if (!parent) return true;
        const offset = frameOffset(owner);
        const origin = frameOffset(parent.ownerDocument);
        x += offset.x - origin.x;
        y += offset.y - origin.y;
        node = parent;
      }
    };
    // A child can be in its own viewport while its containing frame is off screen. Only the parent lookup may
    // fail across origins; errors from an authorized input call, including cancellation, must reach its caller.
    let frame = null;
    try { frame = view.frameElement; } catch { /* inaccessible parent */ }
    if (document.hidden) {
      if (!inView()) jump();
      if (frame) await reveal(frame, { block, inline, deadline });
      return;
    }
    const scroller = innerScroller(el);
    if (scroller) await reveal(scroller, { block, inline, deadline });
    else if (frame) await reveal(frame, { block, inline, deadline });
    if (inView()) return;
    const area = bounds(el);
    if (area && Date.now() < deadline) {
      const rect = el.getBoundingClientRect();
      const element = scroller ?? doc.scrollingElement ?? doc.documentElement;
      const before = scrollPosition(element);
      const maximum = Math.max(0, element.scrollHeight - (scroller ? element.clientHeight : view.innerHeight));
      const style = view.getComputedStyle(el);
      const middle = (rect.top - (parseFloat(style.scrollMarginTop) || 0) + rect.bottom + (parseFloat(style.scrollMarginBottom) || 0)) / 2;
      const dy = Math.min(maximum - before, Math.max(-before, middle - (area.top + area.bottom) / 2));
      const horizontal = rect.right > area.left && rect.left < area.right;
      if (horizontal && Math.abs(dy) <= config.revealMaxPx) {
        await wheel(scroller ?? doc.scrollingElement ?? doc.documentElement, dy, { deadline, revealing: true });
      }
    }
    if (!inView()) jump();
  }

  function innerScroller(el) {
    const doc = el.ownerDocument;
    const view = viewOf(el);
    for (let node = composedParent(el); node && node !== doc.body && node !== doc.documentElement; node = composedParent(node)) {
      if (node.scrollHeight > node.clientHeight + 1 && /^(?:auto|scroll|overlay)$/.test(view.getComputedStyle(node).overflowY)) return node;
    }
    return null;
  }

  /**
   * A mouse click on `el`: think, scroll it into view if needed, move the pointer to a point on it, hover, press
   * (pointerdown, mousedown, focus), hold, release (pointerup, mouseup), click. `point` (top-viewport coordinates)
   * presses there instead of an aimed point (a point click); `stillValid()` is asked right before the press and a
   * false answer stops before anything but hover happened. The click itself is the last event and nothing is awaited
   * after it, so the caller's navigation and submit listeners see what it started. A press the page cancels
   * (pointerdown) drops the compatibility mouse events; a mousedown it cancels keeps focus where it is; a target the
   * press removed or disabled gets no click, as with a real mouse.
   * Resolves { clicked, stale, ms }.
   */
  async function click(el, { beforeActivation = null, point = null, fragment = null, explicitClick = false, stillValid = () => true, think: withThink = true } = {}) {
    const started = performance.now();
    if (!explicitClick && withThink) await think();
    if (!explicitClick && !point) await reveal(el);
    if (!el.isConnected) return finish(started, { clicked: false, stale: true });
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    let x;
    let y;
    if (point) {
      const offset = frameOffset(doc);
      x = point.x - offset.x;
      y = point.y - offset.y;
    } else {
      const aimed = aimAt(el);
      if (!aimed) return finish(started, { clicked: false, unavailable: true });
      ({ x, y } = aimed);
    }
    let plan = null;
    let trustedMoved = false;
    if (explicitClick) {
      const offset = frameOffset(doc);
      let start = cursor ? { x: cursor.x - offset.x, y: cursor.y - offset.y } : restingPoint(view, x, y);
      if (start.x < 0 || start.y < 0 || start.x >= view.innerWidth || start.y >= view.innerHeight) start = restingPoint(view, x, y);
      plan = clickPlan(start, { x, y }, fragment);
      if (!(await clickPause(plan.preparation))) return finish(started, { clicked: false, unavailable: true });
      if (!el.isConnected || !(await stillValid())) return finish(started, { clicked: false, stale: true });
      const moved = await clickMotion(doc, plan, offset, config.trusted);
      if (!moved.ok) return finish(started, { clicked: false, unavailable: true });
      trustedMoved = moved.trusted;
      if (!el.isConnected || !(await stillValid())) return finish(started, { clicked: false, stale: true });
      if (!(await clickPause(plan.hover))) return finish(started, { clicked: false, unavailable: true });
    } else if (config.trusted) {
      const moves = trustedMoves(doc, x, y);
      const moved = await sendTrusted(moves.steps);
      if (moved.uncertain) return finish(started, { clicked: false, unavailable: true });
      if (moved.dispatched) {
        if (!moved.ok) return finish(started, { clicked: false, unavailable: true });
        cursor = moves.end;
        await pause(jitter(35, 25, 8));
        trustedMoved = true;
      }
    }
    if (!explicitClick && !trustedMoved) {
      await moveTo(doc, x, y);
      await pause(jitter(35, 25, 8));
    }
    if (!el.isConnected || !(await stillValid())) return finish(started, { clicked: false, stale: true });
    // What is under the pointer now (a hover may have changed the layout); only ever the element or inside it.
    const hit = deepHit(doc, x, y);
    if (!hit || !within(hit, el) || disabled(el) || disabled(hit)) return finish(started, { clicked: false, unavailable: true });
    if (trustedMoved) {
      const offset = frameOffset(doc);
      const hold = plan?.hold ?? Math.round(jitter(70, 30, 25));
      let activationError = null;
      const guardClick = event => {
        try {
          if (!event.composedPath().includes(el)) throw new Error('The click target changed');
          beforeActivation();
        } catch (error) { event.preventDefault(); event.stopImmediatePropagation(); activationError = error; }
      };
      if (beforeActivation) view.addEventListener('click', guardClick, true);
      let pressed;
      try { pressed = await sendTrusted([
        { m: 'mouse', type: 'mousePressed', x: x + offset.x, y: y + offset.y },
        explicitClick ? { until: hold } : { wait: hold },
        { m: 'mouse', type: 'mouseReleased', x: x + offset.x, y: y + offset.y },
      ]);
      } finally { if (beforeActivation) view.removeEventListener('click', guardClick, true); }
      if (activationError) throw activationError;
      // A partial trusted press is never replayed synthetically. The worker attempts a matching release on failure.
      if (pressed.dispatched || pressed.uncertain) return finish(started, { clicked: pressed.ok === true, trusted: true,
        ...(plan ? { plannedMs: plan.total } : {}), ...(!pressed.ok ? { unavailable: true } : {}) });
      // A refused trusted press may have spent time attaching. Revalidate before taking the synthetic path.
      if (!el.isConnected || !(await stillValid()) || deepHit(doc, x, y) !== hit) return finish(started, { clicked: false, stale: true });
    }
    const target = hit;
    const down = mouseInit(view, x, y, { buttons: 1, detail: 1 });
    const pointerOk = fire(target, 'pointerdown', 'PointerEvent', pointerInit(down));
    const mouseOk = pointerOk ? fire(target, 'mousedown', 'MouseEvent', down) : true;
    if (mouseOk && target.isConnected) pressFocus(target);
    let paced = true;
    if (plan) paced = await clickPause(plan.hold);
    else await pause(jitter(70, 30, 25));
    const up = mouseInit(view, x, y, { buttons: 0, detail: 1 });
    const release = target.isConnected ? target : el;
    if (release.isConnected) {
      fire(release, 'pointerup', 'PointerEvent', pointerInit(up));
      if (pointerOk) fire(release, 'mouseup', 'MouseEvent', up);
    }
    if (!paced || !release.isConnected || disabled(release) || disabled(el)) return finish(started, { clicked: false, ...(!paced ? { unavailable: true } : {}) });
    beforeActivation?.();
    fire(release, 'click', 'PointerEvent', pointerInit(up, { detail: 1 }));
    return finish(started, { clicked: true, ...(plan ? { plannedMs: plan.total } : {}) });
  }

  function finish(started, result) {
    const ms = Math.round(performance.now() - started);
    totals.actions++;
    totals.ms += ms;
    return { ...result, ms };
  }

  /**
   * The click a key press produces on a control (Enter's implicit submission on a form's default button): no pointer,
   * so pointerId -1 and no coordinates, as the browser reports a keyboard-initiated click. Returns whether the page
   * let it proceed.
   */
  function keyboardClick(el) {
    return fire(el, 'click', 'PointerEvent', {
      bubbles: true, cancelable: true, composed: true, view: viewOf(el), detail: 0,
      pointerId: -1, pointerType: '', isPrimary: false, width: 1, height: 1, pressure: 0,
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Keyboard
  // ---------------------------------------------------------------------------------------------------------------

  // US layout: the physical key and keyCode of each printable ASCII character, and whether it needs Shift.
  const PLAIN = {
    ' ': ['Space', 32], '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221],
    '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190],
    '/': ['Slash', 191], '`': ['Backquote', 192],
  };
  const SHIFTED = {
    '!': ['Digit1', 49], '@': ['Digit2', 50], '#': ['Digit3', 51], $: ['Digit4', 52], '%': ['Digit5', 53],
    '^': ['Digit6', 54], '&': ['Digit7', 55], '*': ['Digit8', 56], '(': ['Digit9', 57], ')': ['Digit0', 48],
    _: ['Minus', 189], '+': ['Equal', 187], '{': ['BracketLeft', 219], '}': ['BracketRight', 221],
    '|': ['Backslash', 220], ':': ['Semicolon', 186], '"': ['Quote', 222], '<': ['Comma', 188], '>': ['Period', 190],
    '?': ['Slash', 191], '~': ['Backquote', 192],
  };
  const NAMED = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13, charCode: 13 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27, charCode: 0 },
    Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, charCode: 0, location: 1 },
    Control: { key: 'Control', code: 'ControlLeft', keyCode: 17, charCode: 0, location: 1 },
    Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, charCode: 0, location: 1 },
    // The keys a host may press (src/runtime.js pressKey): focus, scrolling and list navigation.
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9, charCode: 0 },
    Space: { key: ' ', code: 'Space', keyCode: 32, charCode: 32 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, charCode: 0 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, charCode: 0 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, charCode: 0 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, charCode: 0 },
    Home: { key: 'Home', code: 'Home', keyCode: 36, charCode: 0 },
    End: { key: 'End', code: 'End', keyCode: 35, charCode: 0 },
    PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33, charCode: 0 },
    PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34, charCode: 0 },
  };

  function keyFor(ch) {
    const point = ch.codePointAt(0);
    if (ch === '\n') return { ...NAMED.Enter, shift: false };
    if (/^[a-z]$/.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, keyCode: point - 32, charCode: point, shift: false };
    if (/^[A-Z]$/.test(ch)) return { key: ch, code: `Key${ch}`, keyCode: point, charCode: point, shift: true };
    if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: point, charCode: point, shift: false };
    if (PLAIN[ch]) return { key: ch, code: PLAIN[ch][0], keyCode: PLAIN[ch][1], charCode: point, shift: false };
    if (SHIFTED[ch]) return { key: ch, code: SHIFTED[ch][0], keyCode: SHIFTED[ch][1], charCode: point, shift: true };
    // Outside the US layout (accents, other scripts): the character as the key, no physical key code.
    return { key: ch, code: '', keyCode: 0, charCode: point, shift: false };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Typing rhythm: when each key of a fill goes down and comes up, planned before the first key (pure: no DOM, no
  // timers, `random` injectable so test/typing-rhythm.test.js runs it seeded). Shaped on keystroke studies of fast
  // typists rather than a steady metronome:
  // - a typist per session (config.rhythmSeed, one per lease): the median keydown-to-keydown interval (IKI) and key
  //   hold, drawn once, so pace differs between tasks and stays put within one;
  // - keys in groups (bursts): 3, 4 or 5 characters drawn per group, now and then a lone character (never two in a
  //   row), quick and even inside a group and a pause of its own before the next (chooseGroups); a group ends where a
  //   natural break (a word start, a symbol or punctuation, a change of Shift or between letters and digits) is
  //   within that 3-5 reach, else at the drawn size, so an unbroken string still comes in 3s, 4s and 5s;
  // - log-normal (right-skewed) intervals around that median, scaled by context: common English bigrams and a change
  //   of hand are quicker; the same finger on another key, Shift, digits, symbols and keys outside the US layout
  //   slower; a new word and the key after punctuation later. Inside a group the spread is narrow and the context
  //   damped (slight irregularity, no pause-like gap); the pause before a group is a right-skewed draw of its own,
  //   scaled by the typist's pace, so the large variation lives between groups;
  // - rare hesitations (a group's pause now and then 250-550 ms instead, at most 600 ms per fill);
  // - holds log-normal on their own, so a key can still be down when the next goes down (rollover), never across a
  //   Shift change, on the same key twice, or for Enter, Backspace and keys outside the US layout; at most two keys
  //   down; where a key must be up first, a flight time of its own before the next goes down;
  // - every bound is a truncated draw or a per-key random margin, never a clamp: no time shows up exactly at a limit;
  // - now and then (slips: letters only, outside secrets and fields where a wrong key could do harm) a neighbouring
  //   key, a beat to notice it, Backspace and the right key; a quarter of the time one more key goes in first, so two
  //   Backspaces and both keys again.
  // A secret (fill_secret, a password field) is planned blind: every draw from its length alone (no context, no slips,
  // no rollover, groups and pauses drawn without looking at a character, a Shift slot drawn for every key whether used
  // or not), so neither the time a fill took, nor how much was typed, nor where it paused says more than its length.
  // ---------------------------------------------------------------------------------------------------------------

  const RHYTHM = {
    iki: [75, 108], // session median IKI range (ms, log-uniform): with the context factors about 95-120 WPM overall
    hold: [62, 92], // session median hold range (ms, log-uniform)
    ikiSigma: 0.3,
    holdSigma: 0.22,
    ikiMin: 35, // intervals and holds are drawn within these (truncated: redrawn, never clamped)
    ikiMax: 650,
    holdMin: 30,
    holdMax: 180,
    flight: [12, 14, 0.55], // keyup to the next keydown where the key must be up first: floor + log-normal(median, sigma)
    pad: [10, 0.55], // a per-key margin over `sep` and holdMin wherever events are pushed apart: log-normal (median, sigma),
    // so its density rises from zero (mode about 7 ms) instead of stepping up at a floor
    // Groups (bursts): characters per group, drawn uniformly per group; the chance a group is a lone character
    // instead (about one group in 17; never two in a row, never the first; the last group too, split off a last group
    // of 4 or 5); values shorter than groupMinValue are one group, with no pause.
    group: [3, 5],
    groupSingle: 0.06,
    groupMinValue: 5,
    // Inside a group: interval factor, the log-normal sigma of an interval (ikiSigma elsewhere), and the power the
    // context factor is damped to (1.35 for Shift is 1.35 ** 0.5 = 1.16 there), so gaps stay close to each other.
    inGroup: 0.72,
    inGroupSigma: 0.12,
    inGroupContext: 0.5,
    // The pause before a group, added to that key's own interval: log-normal, in multiples of the session's median
    // IKI: [median, sigma, low, high] (truncated: redrawn, never clamped).
    groupPause: [1.2, 0.45, 0.6, 5],
    bigram: 0.8,
    alternate: 0.88,
    sameFinger: 1.3,
    sameKey: 1.05,
    shift: 1.35,
    shiftRun: 1.1,
    digit: 1.25,
    digitRun: 1.1,
    symbol: 1.25,
    foreign: 1.4,
    enter: 1.6,
    wordStart: 1.3,
    afterPunctuation: 1.5,
    floor: 0.62, // lowest combined context factor
    hesitation: 0.05, // chance per group start that its pause is a hesitation instead (about 1% of keys)
    hesitationMs: [250, 550],
    hesitationCap: 600, // most hesitation per fill
    lead: 45, // median Shift lead before its key (ms); inGroupLead inside a group, where a Shift change is quicker
    inGroupLead: 28,
    sep: 8, // least time between two key events
    blindIkiMin: 45,
    // Inside a group of a blind plan (no rollover there, so each key waits for the one before to come up): the hold
    // against the session's, and the median of the flight's log-normal part (ms; `flight` elsewhere), so the wait
    // does not swallow the quicker interval of a group.
    blindInGroupHold: 0.6,
    blindInGroupFlight: 4,
    shiftAt: [0.3, 0.7], // where a blind plan's Shift sits in the gap before its key
    slack: 1.4, // a whole value is typed when its plan is within budget * slack
    fullChars: 14, // a value this short is always typed in full (without hesitations and slips when they do not fit)
    slip: 1 / 45, // chance of a slip per eligible letter: about one per 60 characters typed
    slipMinLength: 6,
    slipMax: [1, 2], // most slips per fill: under 40 characters, from 40
    slipLate: 0.25, // one more key goes in before the slip is noticed
    notice: [150, 350, 240], // the beat before the Backspace: truncated log-normal (low, high, median)
    back: 1.1, // Backspace's own interval factor; a second one comes quicker
    backRun: 0.85,
    retype: 1.2, // the right key after Backspace
  };

  // Common English bigrams (letters, either case): the hands know them.
  const BIGRAMS = new Set(('th he in er an re on at en nd ti es or te of ed is it al ar st to nt ng se ha as ou io le ve co '
    + 'me de hi ri ro ic ne ea ra ce li ch ll be ma si om ur').split(' '));
  // Touch-typing fingers on a US keyboard, by physical key: hand (L/R) and finger 0-3 (pinky to index).
  const FINGERS = {};
  for (const [finger, codes] of Object.entries({
    L0: 'Backquote Digit1 KeyQ KeyA KeyZ', L1: 'Digit2 KeyW KeyS KeyX', L2: 'Digit3 KeyE KeyD KeyC',
    L3: 'Digit4 Digit5 KeyR KeyT KeyF KeyG KeyV KeyB', R3: 'Digit6 Digit7 KeyY KeyU KeyH KeyJ KeyN KeyM',
    R2: 'Digit8 KeyI KeyK Comma', R1: 'Digit9 KeyO KeyL Period',
    R0: 'Digit0 Minus Equal KeyP BracketLeft BracketRight Backslash Semicolon Quote Slash Backspace',
  })) for (const code of codes.split(' ')) FINGERS[code] = finger;
  const PUNCTUATION = /^[.,;:!?)]$/;
  // The letters next to each letter on a QWERTY keyboard: the keys a slip lands on.
  const NEIGHBOURS = {
    q: 'wa', w: 'qeas', e: 'wrsd', r: 'etdf', t: 'ryfg', y: 'tugh', u: 'yihj', i: 'uojk', o: 'ipkl', p: 'ol',
    a: 'qwsz', s: 'awedxz', d: 'serfcx', f: 'drtgvc', g: 'ftyhbv', h: 'gyujnb', j: 'huikmn', k: 'jiolm', l: 'kop',
    z: 'asx', x: 'zsdc', c: 'xdfv', v: 'cfgb', b: 'vghn', n: 'bhjm', m: 'njk',
  };
  const BACKSPACE = { key: 'Backspace', code: 'Backspace', keyCode: 8, charCode: 0 };

  // A small seeded generator (mulberry32): the session's draws, and the tests' per-key draws.
  function seeded(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** The typist of a session: median IKI and hold (ms), drawn once from `seed`. */
  function rhythmSession(seed) {
    const draw = seeded(seed || 1);
    const logUniform = ([low, high]) => low * (high / low) ** draw();
    return { iki: logUniform(RHYTHM.iki), hold: logUniform(RHYTHM.hold) };
  }

  function describeKey(ch) {
    if (ch === '\b') return { ch, shift: false, kind: 'back', id: 'Backspace', finger: 'R0', hand: 'R' };
    const key = keyFor(ch);
    const kind = ch === ' ' ? 'space' : ch === '\n' ? 'enter' : /^[a-z]$/i.test(ch) ? 'letter' : /^[0-9]$/.test(ch) ? 'digit'
      : key.code ? 'symbol' : 'foreign';
    const finger = FINGERS[key.code] ?? null;
    return { ch, shift: key.shift, kind, id: key.code || ch, finger, hand: finger?.[0] ?? null };
  }

  // How much slower (above 1) or quicker this key comes after `prev`. At a group's start (`groupStart`) a word start
  // and the key after punctuation are not slowed: the group's pause is that break.
  function contextFactor(prev, key, groupStart = false) {
    if (!prev) return 1;
    if (key.kind === 'back') return prev.kind === 'back' ? RHYTHM.backRun : RHYTHM.back;
    let f = prev.kind === 'back' ? RHYTHM.retype : 1;
    if (key.kind === 'letter' && prev.kind === 'letter' && BIGRAMS.has((prev.ch + key.ch).toLowerCase())) f *= RHYTHM.bigram;
    if (prev.hand && key.hand) {
      if (prev.id === key.id) f *= RHYTHM.sameKey;
      else if (prev.finger === key.finger) f *= RHYTHM.sameFinger;
      else if (prev.hand !== key.hand) f *= RHYTHM.alternate;
    }
    if (key.shift) f *= prev.shift ? RHYTHM.shiftRun : RHYTHM.shift;
    if (key.kind === 'digit') f *= prev.kind === 'digit' ? RHYTHM.digitRun : RHYTHM.digit;
    if (key.kind === 'symbol') f *= RHYTHM.symbol;
    if (key.kind === 'foreign') f *= RHYTHM.foreign;
    if (key.kind === 'enter' || prev.kind === 'enter') f *= RHYTHM.enter;
    if (!groupStart && prev.kind === 'space' && key.kind !== 'space') f *= RHYTHM.wordStart;
    if (!groupStart && PUNCTUATION.test(prev.ch)) f *= RHYTHM.afterPunctuation;
    return Math.max(RHYTHM.floor, f);
  }

  // A natural place for a group to start: at `key` after `prev`, where the kind of key changes (a word start, a
  // symbol or punctuation, a letter after a digit) or Shift goes down (a capital after a small letter; not the small
  // letter after a capital, which stays with it), except before a space (the space goes with its word).
  const naturalBreak = (prev, key) => key.kind !== 'space' && (prev.kind !== key.kind || (key.shift && !prev.shift));

  // Where groups start (character indices, 0 first). Each group draws its size uniformly from RHYTHM.group, or with
  // RHYTHM.groupSingle is a lone character (never the first group, never right after another, and only where 3 or
  // more characters follow it); a multi-character group ends at the natural break within its 3-5 reach nearest its
  // drawn size that leaves 3 or more characters (`blind`: never looked for). The tail is balanced: a group that would
  // leave 1 or 2 characters takes them when it stays within 5, else ends early so 3 are left (6 characters are 3+3,
  // 7 are 3+4 or 4+3), so no group has 2 characters; a last group of 4 or 5 is split into 3 or 4 and a lone last
  // character as often as a lone character comes elsewhere. Values shorter than RHYTHM.groupMinValue are one group.
  // Blind, no draw looks at a character, so a secret's groups (and every draw after them) depend on its length alone.
  function chooseGroups(keys, random, blind) {
    const n = keys.length;
    if (!n) return [];
    const starts = [0];
    if (n < RHYTHM.groupMinValue) return starts;
    const [low, high] = RHYTHM.group;
    let start = 0;
    let single = false;
    for (;;) {
      const rest = n - start;
      const lone = !single && start > 0 && rest > low && random() < RHYTHM.groupSingle;
      const drawn = low + Math.floor(random() * (high - low + 1));
      let size = lone ? 1 : drawn;
      if (!lone) {
        if (!blind && size < rest) {
          let best = null;
          for (let b = start + low; b <= Math.min(start + high, n - low); b++) {
            if (naturalBreak(keys[b - 1], keys[b]) && (best === null || Math.abs(b - start - drawn) < Math.abs(best - start - drawn))) best = b;
          }
          if (best !== null) size = best - start;
        }
        const left = rest - size;
        if (left > 0 && left < low) size = rest <= high ? rest : rest - low;
      }
      if (size >= rest) {
        if (rest > low && random() < RHYTHM.groupSingle) starts.push(n - 1);
        return starts;
      }
      start += size;
      single = lone;
      starts.push(start);
    }
  }

  // Where slips go: { index -> { wrong, late } }, on letters away from both ends, at most slipMax per fill. A late
  // notice (one more key in before the Backspaces) only when that key does not start a group, so a correction is never
  // split by a group's pause.
  function chooseSlips(keys, random, rate, groupStarts = new Set()) {
    const slips = new Map();
    if (keys.length < RHYTHM.slipMinLength || !(rate > 0)) return slips;
    const most = keys.length >= 40 ? RHYTHM.slipMax[1] : RHYTHM.slipMax[0];
    for (let i = 1; i < keys.length - 1 && slips.size < most; i++) {
      const lower = keys[i].ch.toLowerCase();
      if (keys[i].kind !== 'letter' || !NEIGHBOURS[lower] || random() >= rate) continue;
      const late = random() < RHYTHM.slipLate && i + 2 < keys.length && keys[i + 1].kind === 'letter' && !groupStarts.has(i + 1);
      const options = NEIGHBOURS[lower];
      const wrong = options[Math.floor(random() * options.length)];
      slips.set(i, { wrong: keys[i].ch === lower ? wrong : wrong.toUpperCase(), late });
      i += late ? 3 : 2;
    }
    return slips;
  }

  // The keystrokes of a plan: each key once, or for a slip the wrong key, Backspace and the right key again.
  // { key, ch, index (the character it types; none for Backspace), wrong?, back?, notice? }
  function strokesOf(keys, slips = new Map()) {
    const strokes = [];
    const back = describeKey('\b');
    const plain = index => ({ key: keys[index], ch: keys[index].ch, index });
    for (let i = 0; i < keys.length; i++) {
      const slip = slips.get(i);
      if (!slip) {
        strokes.push(plain(i));
        continue;
      }
      strokes.push({ key: describeKey(slip.wrong), ch: slip.wrong, index: i, wrong: true, slip: true });
      if (slip.late) strokes.push({ ...plain(i + 1), wrong: true });
      strokes.push({ key: back, ch: '\b', back: true, notice: true });
      if (slip.late) strokes.push({ key: back, ch: '\b', back: true });
      strokes.push(plain(i));
      if (slip.late) strokes.push(plain(++i));
    }
    return strokes;
  }

  // The random part of a plan, stroke by stroke: interval before it, the pause before a group (and any hesitation
  // that would replace it), hold, Shift lead, flight, the margins where events are pushed apart, and the blind Shift
  // slot. A group starts at the first stroke of its first character (the wrong key, for a slip there);
  // a Backspace and the right key again belong to the group they correct.
  function rhythmDraws(strokes, session, random, blind, groupStarts = new Set()) {
    const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    // A log-normal draw kept within [low, high] by drawing again (no pile-up at a bound).
    const logNormal = (median, sigma, low, high) => {
      for (let tries = 0; tries < 16; tries++) {
        const value = median * Math.exp(sigma * normal());
        if (value >= low && value <= high) return value;
      }
      return low + random() * (high - low);
    };
    const pad = () => logNormal(RHYTHM.pad[0], RHYTHM.pad[1], 0, 90);
    const out = { iki: [], pause: [], extra: [], start: [], hold: [], lead: [], flight: [], pad: [], shiftAt: [], groups: [], begin: 0, tail: 0, shiftEnd: 0 };
    const [pauseMedian, pauseSigma, pauseLow, pauseHigh] = RHYTHM.groupPause;
    const seen = new Set();
    let hesitated = 0;
    for (let i = 0; i < strokes.length; i++) {
      const stroke = strokes[i];
      const key = stroke.key;
      const prev = strokes[i - 1]?.key;
      const first = !stroke.back && !seen.has(stroke.index);
      if (!stroke.back) seen.add(stroke.index);
      const groupStart = i === 0 || (first && groupStarts.has(stroke.index));
      // At a group's start the pause marks the break, so a word start or the key after punctuation is not slowed
      // on top of it.
      let f = blind ? 1 : contextFactor(prev, key, groupStart);
      let sigma = RHYTHM.ikiSigma;
      if (groupStart) {
        out.groups.push(i);
      } else {
        f = f ** RHYTHM.inGroupContext * RHYTHM.inGroup;
        sigma = RHYTHM.inGroupSigma;
      }
      const median = session.iki * f;
      let iki = i === 0 ? 0 : logNormal(median, sigma, Math.min(blind ? RHYTHM.blindIkiMin : RHYTHM.ikiMin, median * 0.6), RHYTHM.ikiMax);
      if (stroke.notice) iki += logNormal(RHYTHM.notice[2], 0.3, RHYTHM.notice[0], RHYTHM.notice[1]);
      let pause = 0;
      let extra = 0;
      if (groupStart && i > 0) {
        pause = logNormal(session.iki * pauseMedian, pauseSigma, session.iki * pauseLow, session.iki * pauseHigh);
        // Now and then a hesitation instead of the pause, when it fits what is left of the cap (one that does not is
        // not taken: no time cut short at a limit).
        if (random() < RHYTHM.hesitation) {
          const [low, high] = RHYTHM.hesitationMs;
          const ms = low + random() * (high - low);
          if (hesitated + ms <= RHYTHM.hesitationCap) {
            extra = ms;
            hesitated += ms;
          }
        }
      }
      out.iki.push(iki);
      out.pause.push(pause);
      out.extra.push(extra);
      out.start.push(groupStart);
      const space = !blind && key.kind === 'space' ? 0.9 : 1;
      // A blind plan has no rollover, so each key waits for the one before to come up: inside a group its holds are
      // shorter (the same draw for every key), or the wait would swallow the quicker interval there.
      const shorter = blind && !groupStart ? RHYTHM.blindInGroupHold : 1;
      out.hold.push(logNormal(session.hold * space * shorter, RHYTHM.holdSigma, RHYTHM.holdMin, RHYTHM.holdMax));
      out.lead.push(groupStart ? logNormal(RHYTHM.lead, 0.3, 20, 90) : logNormal(RHYTHM.inGroupLead, 0.3, 14, 60));
      out.flight.push(RHYTHM.flight[0] + logNormal(shorter < 1 ? RHYTHM.blindInGroupFlight : RHYTHM.flight[1], RHYTHM.flight[2], 0, 120));
      out.pad.push({ two: pad(), order: pad(), gap: pad(), mod: pad(), hold: pad() });
      out.shiftAt.push(RHYTHM.shiftAt[0] + random() * (RHYTHM.shiftAt[1] - RHYTHM.shiftAt[0]));
    }
    out.begin = logNormal(RHYTHM.lead, 0.3, 30, 90);
    out.tail = logNormal(42, 0.3, 30, 75);
    out.shiftEnd = RHYTHM.shiftAt[0] + random() * (RHYTHM.shiftAt[1] - RHYTHM.shiftAt[0]);
    return out;
  }

  const rollable = key => key.kind !== 'enter' && key.kind !== 'foreign' && key.kind !== 'back';
  // The pause before stroke i on top of its interval: a group's own pause, or the hesitation that replaces it (never
  // both); without `hesitate`, always the group's own.
  const pauseBefore = (d, i, hesitate) => (hesitate && d.extra[i] > 0 ? d.extra[i] : d.pause[i]);

  // The events of the first `count` strokes: { at, type: 'down'|'up'|'shift', index? (stroke), on? }, in time order
  // from 0. `hesitate` false lays them out without the hesitations (each group keeps its pause).
  function rhythmLayout(strokes, d, count, hesitate = true) {
    const { sep } = RHYTHM;
    const events = [];
    let shift = false;
    let last = null; // the previous key: { index, key, down, up (tentative until the next key is placed) }
    let lastUp = -Infinity; // the key before it, already up
    for (let i = 0; i < count; i++) {
      const key = strokes[i].key;
      const pad = d.pad[i];
      const holdFloor = last ? last.down + RHYTHM.holdMin + pad.hold : 0;
      // At most two keys down: the one before the previous is up before this one goes down.
      let down = Math.max(i === 0 ? 0 : last.down + d.iki[i] + pauseBefore(d, i, hesitate), lastUp + sep + pad.two);
      const change = key.shift !== shift;
      let mod = change ? down - d.lead[i] : null;
      if (last) {
        last.up = Math.max(last.up, lastUp + sep + pad.order);
        const releaseFirst = change || last.key.id === key.id || !rollable(last.key) || !rollable(key);
        if (releaseFirst) {
          // Up before the Shift change (with a margin), or a flight time before the next key.
          const before = change ? mod - sep - pad.gap : down - d.flight[i];
          if (last.up > before) last.up = Math.max(holdFloor, lastUp + sep + pad.order, before);
          if (last.up > before) {
            const push = last.up - before;
            down += push;
            if (mod !== null) mod += push;
          }
        } else if (Math.abs(last.up - down) < sep + pad.gap) {
          const earlier = down - sep - pad.gap;
          last.up = earlier >= holdFloor && earlier >= lastUp + sep + pad.order ? earlier : down + sep + pad.gap;
        }
        events.push({ at: last.up, type: 'up', index: last.index });
        lastUp = last.up;
      }
      if (mod !== null) {
        if (last) mod = Math.max(mod, last.down + sep + pad.mod);
        down = Math.max(down, mod + 15 + pad.mod);
        events.push({ at: mod, type: 'shift', on: key.shift });
        shift = key.shift;
      }
      events.push({ at: down, type: 'down', index: i });
      last = { index: i, key, down, up: down + d.hold[i] };
    }
    if (last) {
      last.up = Math.max(last.up, lastUp + sep + d.pad[last.index].order);
      events.push({ at: last.up, type: 'up', index: last.index });
      if (shift) events.push({ at: last.up + d.tail, type: 'shift', on: false });
    }
    events.sort((a, b) => a.at - b.at);
    const base = events.length ? events[0].at : 0;
    for (const event of events) event.at -= base;
    return { events, total: events.length ? events.at(-1).at : 0 };
  }

  // A secret's events: every time from draws made for every key alike (an interval, a flight after the key before
  // is up, a hold of its own, a Shift slot used or not), and a total that does not depend on which keys needed Shift.
  function rhythmLayoutBlind(strokes, d, count, hesitate = true) {
    const events = [];
    let shift = false;
    let down = d.begin;
    let prevDown = 0;
    let prevUp = 0;
    for (let i = 0; i < count; i++) {
      // A group's pause comes after the wait for the key before to come up, so it shows whatever that wait was.
      if (i > 0) down = Math.max(prevDown + d.iki[i], prevUp + 2 * RHYTHM.sep + d.flight[i]) + pauseBefore(d, i, hesitate);
      if (strokes[i].key.shift !== shift) {
        shift = !shift;
        events.push({ at: prevUp + d.shiftAt[i] * (down - prevUp), type: 'shift', on: shift });
      }
      const up = down + d.hold[i];
      events.push({ at: down, type: 'down', index: i }, { at: up, type: 'up', index: i });
      prevDown = down;
      prevUp = up;
    }
    if (shift) events.push({ at: prevUp + d.shiftEnd * d.tail, type: 'shift', on: false });
    events.sort((a, b) => a.at - b.at);
    return { events, total: count ? prevUp + d.tail : 0 };
  }

  /**
   * The plan for typing `text`: { events, total, typed, chunked, blind, strokes ([{ ch, back?, index? }], what each
   * event's `index` presses), groups (stroke indices that start one: the first is 0), pauses (each later group's own
   * pause, ms, whether or not a hesitation took its place), slips, hesitations, hesitationMs (within what is typed) }.
   * Groups (chooseGroups) are drawn before slips, on the characters typed, and the slip plan and the plain plan share
   * them. A value within maxTyped is typed in full when its plan fits within budgetMs * RHYTHM.slack, dropping first
   * its hesitations (each group keeps its own pause), then its slips, to fit (and always, without them, up to RHYTHM.fullChars characters); else the longest prefix
   * whose plan (no slips) fits within budgetMs is typed and the rest goes in as one insertion. `slips` allows slips
   * (never with `blind`); `slipRate` overrides their chance per letter.
   */
  function typingPlan(text, { session = rhythmSession(1), random = Math.random, budgetMs = config.typeBudgetMs,
    maxTyped = config.maxTyped, blind = false, slips = false, slipRate = RHYTHM.slip } = {}) {
    const chars = Array.from(text);
    const n = Math.max(0, Math.min(chars.length, maxTyped));
    const keys = chars.slice(0, n).map(describeKey);
    const lay = blind ? rhythmLayoutBlind : rhythmLayout;
    const make = (strokes, d, count, hesitate) => ({ ...lay(strokes, d, count, hesitate), strokes, d, count, hesitate });
    const whole = n === chars.length;
    const candidates = [];
    const groupStarts = new Set(chooseGroups(keys, random, blind));
    const chosenSlips = whole && slips && !blind ? chooseSlips(keys, random, slipRate, groupStarts) : new Map();
    if (chosenSlips.size) {
      const strokes = strokesOf(keys, chosenSlips);
      const d = rhythmDraws(strokes, session, random, blind, groupStarts);
      candidates.push(make(strokes, d, strokes.length, true), make(strokes, d, strokes.length, false));
    }
    const plain = strokesOf(keys);
    const d = rhythmDraws(plain, session, random, blind, groupStarts);
    if (whole) candidates.push(make(plain, d, n, true), make(plain, d, n, false));
    let plan = candidates.find(candidate => candidate.total <= budgetMs * RHYTHM.slack);
    if (!plan && whole && n <= RHYTHM.fullChars && budgetMs > 0) plan = candidates.at(-1);
    if (!plan) {
      let count = n;
      plan = make(plain, d, count, true);
      while (count > 0 && plan.total > budgetMs) plan = make(plain, d, --count, true);
    }
    const strokes = plan.strokes.slice(0, plan.count);
    const typed = strokes.reduce((most, stroke) => (stroke.back ? most : Math.max(most, stroke.index + 1)), 0);
    const groups = plan.d.groups.filter(i => i < plan.count);
    const extras = plan.hesitate ? plan.d.extra.slice(0, plan.count).filter(ms => ms > 0) : [];
    return {
      events: plan.events, total: plan.total, typed, chunked: typed < chars.length, blind,
      strokes: strokes.map(stroke => ({ ch: stroke.ch, ...(stroke.back ? { back: true } : { index: stroke.index }) })),
      groups, pauses: groups.slice(1).map(i => plan.d.pause[i]),
      slips: strokes.filter(stroke => stroke.slip).length,
      hesitations: extras.length, hesitationMs: extras.reduce((sum, ms) => sum + ms, 0),
    };
  }

  // The session's typist (config.rhythmSeed, else this document's own seed).
  const documentSeed = (Math.floor(Math.random() * 2 ** 32) >>> 0) || 1;
  let typist = null;
  function currentTypist() {
    const seed = config.rhythmSeed || documentSeed;
    if (typist?.seed !== seed) typist = { seed, session: rhythmSession(seed) };
    return typist.session;
  }
  // Per-key draws: Math.random, or (config.keySeed, a test hook) a seeded sequence, one per fill.
  let keySeedFills = 0;
  function keyRandom() {
    return config.keySeed ? seeded(config.keySeed + keySeedFills++) : Math.random;
  }

  function fireKey(el, type, key, mods = {}) {
    const press = type === 'keypress';
    const code = press ? key.charCode : key.keyCode;
    return fire(el, type, 'KeyboardEvent', {
      bubbles: true, cancelable: true, composed: true, view: viewOf(el),
      key: key.key, code: key.code, location: key.location ?? 0, repeat: false, isComposing: false,
      keyCode: code, which: code, charCode: press ? key.charCode : 0,
      shiftKey: Boolean(mods.shift), ctrlKey: Boolean(mods.ctrl), metaKey: Boolean(mods.meta), altKey: false,
    });
  }

  function valueSetter(el) {
    const realm = viewOf(el);
    const prototype = el.tagName === 'TEXTAREA' ? realm.HTMLTextAreaElement.prototype : realm.HTMLInputElement.prototype;
    return Object.getOwnPropertyDescriptor(prototype, 'value').set;
  }

  // The part of `text` that fits in `room` UTF-16 units (maxlength counts them), never half a surrogate pair.
  function fitUnits(text, room) {
    let fit = '';
    for (const ch of text) {
      if (fit.length + ch.length > room) break;
      fit += ch;
    }
    return fit;
  }

  // Where an edit lands: over the selection (all of it right after select-all), else at the caret, else at the end (an
  // email or number field has no caret API).
  function editRange(el, state) {
    const length = el.value.length;
    if (state.replaceAll) return { start: 0, end: length };
    try {
      if (typeof el.selectionStart === 'number') return { start: el.selectionStart, end: el.selectionEnd };
    } catch {
      // No selection API on this input type.
    }
    return { start: length, end: length };
  }

  function setValue(el, value, caret) {
    valueSetter(el).call(el, value);
    try {
      el.setSelectionRange(caret, caret);
    } catch {
      // No selection API on this input type.
    }
  }

  // Inserts `data` where a keystroke would (editRange), with the native setter, so a framework's controlled input sees
  // the change on the input event that follows. Returns false when maxlength leaves no room.
  function insert(el, data, state) {
    const selectable = hasSelectionApi(el);
    // Number setters discard intermediate text such as "12.". Keep accepted text until the next character makes
    // it representable, unless a page handler has changed the value in the meantime.
    const value = !selectable && state.writtenValue === el.value ? state.editText : el.value;
    const { start, end } = selectable ? editRange(el, state)
      : { start: state.replaceAll ? 0 : value.length, end: value.length };
    let text = data;
    if (el.maxLength >= 0) {
      text = fitUnits(text, el.maxLength - (value.length - (end - start)));
      if (!text) return false;
    }
    state.replaceAll = false;
    const edited = value.slice(0, start) + text + value.slice(end);
    setValue(el, edited, start + text.length);
    state.editText = edited;
    state.writtenValue = el.value;
    return true;
  }

  // beforeinput, the insertion, input: what a keystroke (or an IME commit, for a longer `data`) does to a field.
  function inputText(el, data, state) {
    const view = viewOf(el);
    const lineBreak = data === '\n';
    const init = { bubbles: true, composed: true, view, inputType: lineBreak ? 'insertLineBreak' : 'insertText', data: lineBreak ? null : data, isComposing: false };
    const before = el.value;
    const event = new view.InputEvent('beforeinput', { ...init, cancelable: true });
    if (!el.dispatchEvent(event)) {
      if (el.value !== before) state.replaceAll = false;
      if (Array.from(data).length > 1 && el.isConnected && el.value === before) {
        state.retried.add(event);
        return inputCharacters(el, data, state);
      }
      state.cancelled = true;
      return false;
    }
    if (el.value !== before) state.replaceAll = false;
    if (!el.isConnected || !insert(el, data, state)) return false;
    fire(el, 'input', 'InputEvent', { ...init, cancelable: false });
    return true;
  }

  // A bulk refusal is often a per-key filter. Retry without pacing, but let each character's own beforeinput
  // decide whether it may be written. Never retry an edit the page already applied itself.
  function inputCharacters(el, data, state) {
    let changed = false;
    for (const ch of data) {
      if (!el.isConnected) break;
      changed = inputText(el, ch, state) || changed;
    }
    return changed;
  }

  async function retryTrustedText(el, state, firstEdit = 0) {
    const event = state.events.slice(firstEdit).findLast(event => event.defaultPrevented && event.data
      && Array.from(event.data).length > 1 && !state.retried.has(event));
    if (!event || !el.isConnected || el.value !== state.beforeValues.get(event)) return false;
    state.retried.add(event);
    return trustedCharacters(el, event.data, state);
  }

  async function trustedCharacters(el, data, state) {
    const before = el.value;
    const chars = Array.from(data);
    // Check focus between native insertions: a page may move it on input. No pacing steps are added.
    for (let at = 0; at < chars.length; at++) {
      if (!el.isConnected) break;
      if (!focusOn(el)) return inputCharacters(el, chars.slice(at).join(''), state) || el.value !== before;
      const prior = el.value;
      const firstEdit = state.events.length;
      const reply = await sendTrusted([{ m: 'text', text: chars[at] }]);
      if (!reply.dispatched) return inputCharacters(el, chars.slice(at).join(''), state) || el.value !== before;
      if (el.value !== prior || state.events.slice(firstEdit).some(event => !event.defaultPrevented)) state.replaceAll = false;
      if (!reply.ok) break;
    }
    return el.value !== before;
  }

  // What Backspace does to a field: beforeinput, the selection or the character before the caret removed, input.
  function deleteBackward(el, state) {
    const init = { bubbles: true, composed: true, view: viewOf(el), inputType: 'deleteContentBackward', data: null, isComposing: false };
    if (!fire(el, 'beforeinput', 'InputEvent', { ...init, cancelable: true })) {
      state.cancelled = true;
      return false;
    }
    if (!el.isConnected) return false;
    const value = el.value;
    let { start, end } = editRange(el, state);
    state.replaceAll = false;
    if (start === end) {
      if (start === 0) return false;
      const pair = start >= 2 && /[\uDC00-\uDFFF]/.test(value[start - 1]) && /[\uD800-\uDBFF]/.test(value[start - 2]);
      start -= pair ? 2 : 1;
    }
    setValue(el, value.slice(0, start) + value.slice(end), start);
    fire(el, 'input', 'InputEvent', { ...init, cancelable: false });
    return true;
  }

  async function shortcut(el, letter, state) {
    const mod = MAC ? NAMED.Meta : NAMED.Control;
    const mods = MAC ? { meta: true } : { ctrl: true };
    fireKey(el, 'keydown', mod, mods);
    await pause(jitter(60, 30, 20));
    const key = { key: letter, code: `Key${letter.toUpperCase()}`, keyCode: letter.toUpperCase().charCodeAt(0), charCode: 0 };
    const proceed = fireKey(el, 'keydown', key, mods);
    if (proceed) state.onShortcut?.();
    await pause(jitter(55, 25, 20));
    fireKey(el, 'keyup', key, mods);
    await pause(jitter(40, 20, 10));
    fireKey(el, 'keyup', mod, {});
    return proceed;
  }

  // Selects the field's whole value directly; whether it is (as far as the field can say).
  function selectWhole(el) {
    try {
      el.select();
    } catch {
      return false;
    }
    return wholeSelected(el);
  }

  function wholeSelected(el) {
    try {
      if (typeof el.selectionStart === 'number') return el.selectionStart === 0 && el.selectionEnd === el.value.length;
    } catch {
      // No selection API on this input type: nothing says otherwise.
    }
    return true;
  }

  // Ctrl/Cmd+A, synthetic: the page's own handlers see it, and the field's whole value is what the next edit replaces.
  // A page that cancels the shortcut (a combobox keeping Ctrl+A for itself) gets the value selected directly, so the
  // next edit still replaces it rather than adding to it. Resolves whether the whole value is selected.
  async function selectAll(el, state) {
    state.onShortcut = () => {
      try {
        el.select();
      } catch {
        // Not selectable; the next edit still replaces everything.
      }
      state.replaceAll = true;
    };
    await shortcut(el, 'a', state);
    delete state.onShortcut;
    if (!state.replaceAll && el.isConnected && selectWhole(el)) state.replaceAll = true;
    return state.replaceAll;
  }

  // CDP modifier bits.
  const CDP_CTRL = 2;
  const CDP_META = 4;
  const CDP_SHIFT = 8;

  // Trusted Ctrl/Cmd+A steps.
  function trustedSelectAll() {
    const mod = MAC ? NAMED.Meta : NAMED.Control;
    const bit = MAC ? CDP_META : CDP_CTRL;
    return [{ m: 'key', type: 'rawKeyDown', key: mod.key, code: mod.code, keyCode: mod.keyCode, modifiers: bit },
      { wait: Math.round(jitter(60, 30, 20)) },
      { m: 'key', type: 'rawKeyDown', key: 'a', code: 'KeyA', keyCode: 65, modifiers: bit, commands: ['selectAll'] },
      { wait: Math.round(jitter(55, 25, 20)) },
      { m: 'key', type: 'keyUp', key: 'a', code: 'KeyA', keyCode: 65, modifiers: bit },
      { m: 'key', type: 'keyUp', key: mod.key, code: mod.code, keyCode: mod.keyCode, modifiers: 0 },
      { wait: Math.round(jitter(60, 30, 15)) }];
  }

  // Trusted Ctrl/Cmd+A on its own call, then the selection checked: a page that cancelled it gets the value selected
  // directly (the browser's own keys then replace the selection); a field with no selection API to ask is selected
  // directly either way. Resolves whether anything was dispatched.
  async function trustedSelect(el) {
    if (!(await sendTrusted(trustedSelectAll())).dispatched) return false;
    if (el.isConnected && (!hasSelectionApi(el) || !wholeSelected(el))) selectWhole(el);
    return true;
  }

  function hasSelectionApi(el) {
    try {
      return typeof el.selectionStart === 'number';
    } catch {
      return false;
    }
  }

  // Trusted keys and text go to whatever has focus: `el` focused again if something else took it (a page moving
  // focus on input). Whether `el` has focus now.
  function focusOn(el) {
    if (!el.isConnected) return false;
    const doc = el.ownerDocument;
    if (deepActive(doc) !== el) el.focus({ preventScroll: true });
    return deepActive(doc) === el;
  }

  // Backspace as the browser's own key. On macOS the key alone edits nothing through the debugger: its editing command
  // goes with it, as Chrome's own keyboard sends it there (Playwright does the same).
  const trustedBackspace = (type, modifiers = 0) => ({
    m: 'key', type, key: 'Backspace', code: 'Backspace', keyCode: 8, modifiers,
    ...(MAC && type === 'rawKeyDown' ? { commands: ['deleteBackward'] } : {}),
  });

  // The trusted-input steps of a plan: its events with the waits between them (none over TRUSTED_WAIT_MS; the
  // worker's limit is 600), Shift, keys and Backspace as the browser's own.
  const TRUSTED_WAIT_MS = 500;
  function rhythmSteps(chars, plan) {
    const steps = [];
    let clock = 0;
    let shift = false;
    const waitUntil = at => {
      let ms = Math.round(at) - clock;
      clock += Math.max(0, ms);
      for (; ms > 0; ms -= TRUSTED_WAIT_MS) steps.push({ wait: Math.min(ms, TRUSTED_WAIT_MS) });
    };
    for (const event of plan.events) {
      waitUntil(event.at);
      if (event.type === 'shift') {
        shift = event.on;
        steps.push({ m: 'key', type: shift ? 'rawKeyDown' : 'keyUp', key: 'Shift', code: 'ShiftLeft', keyCode: 16, modifiers: shift ? CDP_SHIFT : 0 });
        continue;
      }
      const stroke = plan.strokes[event.index];
      const modifiers = shift ? CDP_SHIFT : 0;
      if (stroke.back) {
        steps.push(trustedBackspace(event.type === 'down' ? 'rawKeyDown' : 'keyUp', modifiers));
        continue;
      }
      const key = keyFor(stroke.ch);
      steps.push(event.type === 'down'
        ? { m: 'key', type: 'keyDown', key: key.key, code: key.code, keyCode: key.keyCode, text: stroke.ch === '\n' ? '\r' : stroke.ch, modifiers }
        : { m: 'key', type: 'keyUp', key: key.key, code: key.code, keyCode: key.keyCode, modifiers });
    }
    if (plan.blind) waitUntil(plan.total);
    return steps;
  }

  // How far behind its plan typing may fall (a page whose key handlers are slow) before the keys stop and the rest
  // goes in as one insertion: on the synthetic path here, on the trusted path as the worker's deadline.
  const RHYTHM_LATE_MS = 400;
  // A blind plan's trusted call lasts a fixed time from its first step (an `until` step): its planned waits, then
  // this margin plus BLIND_STEP_MS for each command the worst case of its length sends (a Shift change around every
  // key, Backspace, the inserted rest), so the number of Shift changes in a secret does not show in how long it took.
  const BLIND_MARGIN_MS = 100;
  const BLIND_STEP_MS = 3;

  // Trusted typing: select-all when the field holds something (its own call, trustedSelect), the plan's keys (or
  // Backspace for an empty value), the rest as one insertText. Null when nothing was dispatched (the synthetic path
  // runs instead); `late` when the worker stopped pressing keys at the deadline.
  async function typeTrusted(el, chars, plan) {
    if (el.value && !(await trustedSelect(el))) return null;
    const steps = [];
    if (!chars.length && el.value) {
      steps.push(trustedBackspace('rawKeyDown'), { wait: Math.round(jitter(70, 30, 35)) }, trustedBackspace('keyUp'));
    }
    steps.push(...rhythmSteps(chars, plan));
    if (plan.chunked) steps.push({ wait: Math.round(jitter(60, 30, 15)) }, { m: 'text', text: chars.slice(plan.typed).join('') });
    const planned = steps.reduce((sum, step) => sum + (step.wait ?? 0), 0);
    if (plan.blind) steps.push({ until: planned + BLIND_MARGIN_MS + BLIND_STEP_MS * (3 * chars.length + 4) });
    const reply = await sendTrusted(steps, { deadline: plan.total + RHYTHM_LATE_MS });
    return reply.dispatched ? { typed: plan.typed, chunked: plan.chunked, late: reply.late === true } : null;
  }

  // Plays a plan's events on `el` against the clock, so a slow handler eats into the next gap instead of adding to
  // it. Stops early, releasing what is held, when the field went away or a key would go down more than
  // RHYTHM_LATE_MS late. Returns { stopped }.
  async function playRhythm(el, plan, state) {
    const started = performance.now();
    const held = new Map();
    let stopped = false;
    for (const event of plan.events) {
      // Behind the plan, still a few ms between two events (never a keyup a moment after a keydown).
      if (event.at > 0) await pause(Math.max(event.at - (performance.now() - started), 6));
      if (!el.isConnected || (event.type === 'down' && performance.now() - started - event.at > RHYTHM_LATE_MS)) {
        stopped = true;
        break;
      }
      if (event.type === 'shift') {
        fireKey(el, event.on ? 'keydown' : 'keyup', NAMED.Shift, { shift: event.on });
        state.shift = event.on;
        continue;
      }
      const stroke = plan.strokes[event.index];
      const key = stroke.back ? BACKSPACE : keyFor(stroke.ch);
      const mods = { shift: state.shift };
      if (event.type === 'down') {
        let proceed = fireKey(el, 'keydown', key, mods);
        if (stroke.back) {
          if (proceed) deleteBackward(el, state);
        } else {
          if (proceed && key.charCode) proceed = fireKey(el, 'keypress', key, mods);
          if (proceed) inputText(el, stroke.ch, state);
        }
        held.set(event.index, key);
      } else if (held.has(event.index)) {
        held.delete(event.index);
        fireKey(el, 'keyup', key, mods);
      }
    }
    if (stopped && (held.size || state.shift)) await pause(RHYTHM.sep + 4);
    for (const key of held.values()) fireKey(el, 'keyup', key, { shift: state.shift });
    if (state.shift) {
      fireKey(el, 'keyup', NAMED.Shift, {});
      state.shift = false;
    }
    if (plan.blind && !stopped) await pause(plan.total - (performance.now() - started));
    return { stopped };
  }

  // The text a field is given: no line break in a single-line input (the browser would drop it, and a keyboard's
  // Enter there submits the form), and a textarea's line breaks as the browser keeps them.
  function fieldText(el, text) {
    return el.tagName === 'TEXTAREA' ? text.replace(/\r\n?/g, '\n') : text.replace(/[\r\n]/g, '');
  }

  // The value the field should end up with: its text, cut to maxlength as typing would.
  function expectedValue(el, text) {
    return el.maxLength >= 0 ? fitUnits(text, el.maxLength) : text;
  }

  // A field with a suggestion list (combobox, aria-autocomplete, a datalist, a popup): what it shows after typing is
  // its own completion, and a Backspace or a wrong letter could pick a suggestion.
  function suggests(el) {
    const popup = (el.getAttribute('aria-haspopup') || 'false').toLowerCase();
    return el.getAttribute('role') === 'combobox' || (el.getAttribute('aria-autocomplete') || 'none').toLowerCase() !== 'none'
      || el.hasAttribute('list') || popup !== 'false';
  }

  /**
   * Whether `value` shows `text` once, with case and runs of whitespace ignored: the same text with spaces aside
   * ("NO9386011117947" for "NO93 8601 1117 947"); or the text exactly once with anything around it set off by a
   * character that is not a letter or digit ("#abc", "https://example.com", "1500 kr"; not "abcc" for "abc"); or, for
   * a number-like text, its digits as whole digit groups exactly once in the value, with only a country code (one
   * group of up to three digits) before
   * them (set off by a space, a bracket or a dash, not a decimal point) and only a zero decimal part after them
   * ("$1,500.00" and "1500.0" for "1500", "+1 555 1234567" for "5551234567"; not "$150.00" or "155" for "15", not
   * "$0.15" for "15"). Same rule as page.js fillKept.
   */
  function containedOnce(value, text) {
    const collapse = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const want = collapse(text);
    const have = collapse(value);
    if (!want) return !have;
    if (have.replace(/ /g, '') === want.replace(/ /g, '')) return true;
    const parts = have.split(want);
    // Set off: by a character that is not a letter or digit, and not a decimal point or comma inside a number.
    const openStart = !parts[0] || (/[^\p{L}\p{N}]$/u.test(parts[0]) && !/\p{N}[.,]$/u.test(parts[0]));
    const openEnd = !parts[1] || (/^[^\p{L}\p{N}]/u.test(parts[1]) && !/^[.,]\p{N}/u.test(parts[1]));
    if (parts.length === 2 && openStart && openEnd) return true;
    if (!/\d/.test(want) || !/^[\d\s()+.,\-$€£¥%]+$/.test(want)) return false;
    const digits = want.replace(/\D/g, '');
    const groups = [];
    const before = [];
    let end = 0;
    for (const match of have.matchAll(/\d+/g)) {
      before.push(have.slice(end, match.index));
      groups.push(match[0]);
      end = match.index + match[0].length;
    }
    let found = 0;
    for (let i = 0; i < groups.length; i++) {
      let joined = '';
      for (let j = i; j < groups.length && joined.length < digits.length; j++) {
        joined += groups[j];
        if (joined !== digits) continue;
        const lead = i === 0 || (i === 1 && groups[0].length <= 3 && !/[.,]/.test(before[i]));
        const tail = groups.slice(j + 1);
        const rest = !tail.length || (tail.length === 1 && /^0{1,2}$/.test(tail[0]) && /^[.,]$/.test(before[j + 1]));
        if (lead && rest) found++;
      }
    }
    return found === 1;
  }

  // Field types whose value is what was typed, give or take a formatter.
  const EXACT_TYPES = new Set(['text', 'search', 'tel', 'password', 'email', 'url']);
  // Whether the field holds the value well enough to leave it: a field with a suggestion list always (its completion
  // is its own), a field of another type always, else the value shown once (containedOnce): a formatter's output
  // stands, only real residue (a slip's leftover, a dropped or doubled key) is corrected. After a slip (`slipped`),
  // the whole value (whitespace and case aside): a wrong key a page kept next to the right one ("rreservations") still
  // shows the value once, but is residue.
  function holds(el, expected, slipped = false) {
    if (el.tagName !== 'TEXTAREA' && (el.tagName !== 'INPUT' || !EXACT_TYPES.has(el.type))) return true;
    if (suggests(el)) return true;
    if (slipped) {
      const squash = s => String(s).replace(/\s+/g, '').toLowerCase();
      return squash(el.value) === squash(expected);
    }
    return containedOnce(el.value, expected);
  }

  // Slips go only where a wrong key and a Backspace can do no harm: plain text, search, email and url inputs and
  // textareas without maxlength (no one-time-code boxes, no truncation), no numeric keyboard, no one-time-code,
  // payment or password autocomplete, and no suggestion list that could take the Backspace or a wrong suggestion.
  function slipsAllowed(el) {
    if (el.maxLength >= 0) return false;
    if (el.tagName === 'INPUT' ? !['text', 'search', 'email', 'url'].includes(el.type) : el.tagName !== 'TEXTAREA') return false;
    if (['numeric', 'decimal', 'tel', 'none'].includes((el.getAttribute('inputmode') || '').toLowerCase())) return false;
    if (/one-time-code|cc-|password/.test((el.getAttribute('autocomplete') || '').toLowerCase())) return false;
    return !suggests(el);
  }

  // Native event dispatch can run a microtask checkpoint between listeners. Keep the event until the edit call
  // returns instead of reading defaultPrevented in a capture-listener microtask, before the page refused it.
  function editCancelled(state) {
    return state.cancelled || state.events.some(event => event.defaultPrevented && !state.retried.has(event));
  }

  // After the keys: a fill that stopped early gets the rest of its text (inserted at the end when what the field
  // shows is the start of it); then, when the field does not hold the value (holds: residue, not a formatter's
  // output), one correction: select all and insert the value (Backspace for an empty one). Trusted when the keys
  // were. Skipped when the whole value cannot be selected (it would add to the value, not replace it). Resolves
  // whether it corrected. A refused keystroke (including an incidental typo) may still be corrected by a new edit
  // the page accepts; each attempt has its own beforeinput, never a setter past a refusal.
  async function completeValue(el, expected, { stopped, trusted, slipped = false, state }) {
    if (!el.isConnected) return false;
    if (stopped && !editCancelled(state) && el.value !== expected && expected.startsWith(el.value)) {
      const rest = expected.slice(el.value.length);
      const firstEdit = state.events.length;
      const done = trusted && focusOn(el) && (await sendTrusted([{ wait: Math.round(jitter(40, 20, 15)) }, { m: 'text', text: rest }])).dispatched;
      if (done) await retryTrustedText(el, state, firstEdit);
      if (!done) {
        await pause(jitter(40, 20, 15));
        state.replaceAll = false;
        try {
          el.setSelectionRange(el.value.length, el.value.length);
        } catch {
          // No caret API: the insertion goes to the end anyway.
        }
        inputText(el, rest, state);
      }
    }
    if (!el.isConnected || holds(el, expected, slipped)) return false;
    // Trusted only into `el` itself: with focus elsewhere (and not to be had back), the synthetic route below, whose
    // events go to `el` whatever has focus.
    if (trusted && focusOn(el) && (await trustedSelect(el))) {
      if (!el.isConnected || !wholeSelected(el)) return false;
      if (!focusOn(el)) return false;
      if (expected && editCancelled(state)) {
        state.replaceAll = true;
        return trustedCharacters(el, expected, state);
      }
      const steps = expected ? [{ m: 'text', text: expected }]
        : [trustedBackspace('rawKeyDown'), { wait: Math.round(jitter(70, 30, 35)) }, trustedBackspace('keyUp')];
      const firstEdit = state.events.length;
      state.replaceAll = true;
      if ((await sendTrusted(steps)).dispatched) {
        if (await retryTrustedText(el, state, firstEdit)) return true;
        return !state.events.slice(firstEdit).some(event => event.defaultPrevented);
      }
    }
    state.replaceAll = false;
    if (!(await selectAll(el, state))) return false;
    if (!expected) return deleteBackward(el, state);
    // A real per-character veto must not be bypassed by a later bulk correction containing that character.
    return editCancelled(state) ? inputCharacters(el, expected, state) : inputText(el, expected, state);
  }

  /**
   * Types `text` into a text field as a keyboard does: focus it with a click if it is not focused, select what it
   * holds (Ctrl/Cmd+A), then per keystroke Shift as needed, keydown, keypress, beforeinput, the insertion, input and
   * keyup (Backspace: keydown, beforeinput, the deletion, input, keyup), with the session's typing rhythm (typingPlan);
   * past the typing budget the rest goes in as one insertion. An empty text clears the field (select-all, Backspace).
   * A single-line input gets no line breaks. A key the page cancels inserts nothing, as for a person. change is left
   * for the blur or Enter that follows (commitPending).
   * The field is then read back: not holding exactly the value, it is corrected once (completeValue; `corrected`).
   * `kept()` says whether the field shows the text afterwards; when it does not and no edit was refused (swallowed
   * keys, or a field that was replaced), `fallback()` sets the value the plain way and the pending change is dropped
   * (the fallback fires its own).
   * `secret` (fill_secret; a password field counts as one) plans the rhythm blind, with no slips.
   * Resolves { typed, chunked, slips, corrected, fallback, ms }.
   */
  async function type(el, text, { kept = () => true, fallback = null, secret = false, stillValid = null } = {}) {
    const started = performance.now();
    await think();
    const doc = el.ownerDocument;
    if (deepActive(doc) !== el) {
      const focused = await click(el, { think: false, ...(stillValid ? { stillValid } : {}) });
      if (focused.stale || focused.unavailable) {
        const error = new Error('The input target is unavailable'); error.code = 'target_unavailable'; throw error;
      }
    }
    if (stillValid && !(await stillValid())) {
      const error = new Error('The input target changed'); error.code = 'stale'; throw error;
    }
    if (el.isConnected && deepActive(doc) !== el) {
      commitPending(el);
      el.focus({ preventScroll: true });
    }
    if (!pending || pending.el !== el) {
      commitPending(el);
      pending = { el, start: el.value };
      watchBlur(viewOf(el));
    }
    const value = fieldText(el, text);
    const chars = Array.from(value);
    const expected = expectedValue(el, value);
    const blind = secret || el.type === 'password';
    const plan = typingPlan(value, {
      session: currentTypist(), random: keyRandom(), blind, slips: !blind && slipsAllowed(el),
      slipRate: Number.isFinite(config.slipRate) ? config.slipRate : RHYTHM.slip,
    });
    const state = { replaceAll: false, shift: false, cancelled: false, events: [], retried: new WeakSet(), beforeValues: new WeakMap() };
    // Native trusted edits do not pass through inputText. Observe cancellation after the page's handlers, too,
    // so the plain fallback cannot undo a refused edit. Completion remains a fresh cancellable edit, and page-owned
    // edits are read back as usual.
    const observeEdit = event => {
      if (event.composedPath().includes(el)) {
        state.events.push(event);
        state.beforeValues.set(event, el.value);
      }
    };
    const view = viewOf(el);
    view.addEventListener('beforeinput', observeEdit, true);
    try {
      let result = null;
      if (config.trusted && deepActive(doc) === el) {
        state.replaceAll = !plan.typed && Boolean(el.value);
        const trusted = await typeTrusted(el, chars, plan);
        if (trusted) {
          // The browser fires change itself on the blur or Enter that follows trusted typing.
          if (pending?.el === el) pending = null;
          await retryTrustedText(el, state);
          const corrected = await completeValue(el, expected, { stopped: trusted.late, trusted: true, slipped: plan.slips > 0, state });
          result = { typed: trusted.typed, chunked: trusted.chunked, slips: trusted.late ? 0 : plan.slips, corrected, trusted: true };
        }
      }
      if (!result) {
        if (el.value) {
          await pause(jitter(90, 40, 30));
          await selectAll(el, state);
        }
        let stopped = false;
        if (!chars.length) {
          if (el.value) {
            if (fireKey(el, 'keydown', BACKSPACE)) deleteBackward(el, state);
            await pause(jitter(70, 30, 35));
            fireKey(el, 'keyup', BACKSPACE);
          }
        } else {
          ({ stopped } = await playRhythm(el, plan, state));
          if (plan.chunked && !stopped && el.isConnected) {
            await pause(jitter(60, 30, 15));
            inputText(el, chars.slice(plan.typed).join(''), state);
          }
        }
        const corrected = await completeValue(el, expected, { stopped, trusted: false, slipped: plan.slips > 0, state });
        result = { typed: plan.typed, chunked: plan.chunked && el.isConnected, slips: stopped ? 0 : plan.slips, corrected };
      }
      let fellBack = false;
      if (fallback && !editCancelled(state) && !kept()) {
        fellBack = fallback() !== false;
        if (fellBack && pending?.el === el) pending = null;
      }
      return finish(started, { ...result, fallback: fellBack });
    } finally {
      view.removeEventListener('beforeinput', observeEdit, true);
    }
  }

  /**
   * Enter in a field: keydown, keypress, then (unless the page cancelled either) the change the typing earned and
   * `onEnter()` (the caller's implicit submission), then keyup. Resolves { proceeded, ms }.
   */
  async function enter(el, onEnter = () => {}, stillValid = null) {
    const started = performance.now();
    await think();
    if (stillValid && !(await stillValid())) { const error = new Error('The input target changed'); error.code = 'stale'; throw error; }
    const doc = el.ownerDocument;
    if (deepActive(doc) !== el) {
      commitPending(el);
      el.focus({ preventScroll: true });
    }
    if (config.trusted) {
      // Cancel native implicit activation before it reaches the button or form. This also handles key handlers
      // that stop propagation: cancellation of the key itself still suppresses the attempted default.
      let attempted = false;
      const suppress = event => {
        const submitClick = event.type === 'click' && event.composedPath().some(node =>
          node?.form && ['submit', 'image'].includes(node.type));
        if (event.type !== 'submit' && !submitClick) return;
        attempted = true;
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      const win = doc.defaultView;
      win.addEventListener('click', suppress, true);
      win.addEventListener('submit', suppress, true);
      let reply;
      try {
        reply = await sendTrusted([
          { m: 'key', type: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
          { wait: Math.round(jitter(70, 30, 25)) },
          { m: 'key', type: 'keyUp', key: 'Enter', code: 'Enter', keyCode: 13 },
        ]);
      } finally {
        win.removeEventListener('click', suppress, true);
        win.removeEventListener('submit', suppress, true);
      }
      if (reply.dispatched) {
        pending = null;
        if (attempted) await onEnter();
        return finish(started, { proceeded: attempted, trusted: true });
      }
    }
    let proceeded = fireKey(el, 'keydown', NAMED.Enter);
    if (proceeded) proceeded = fireKey(el, 'keypress', NAMED.Enter);
    if (proceeded) {
      // Firefox sends this before change and implicit submission in a single-line field. Cancelling it refuses
      // a line break, but does not cancel submission; cancelling keydown or keypress above does both.
      fire(el, 'beforeinput', 'InputEvent', {
        bubbles: true, composed: true, cancelable: true, view: viewOf(el),
        inputType: 'insertLineBreak', data: null, isComposing: false,
      });
      if (pending?.el === el) {
        const { start } = pending;
        pending = null;
        if (el.value !== start) fire(el, 'change', 'Event', { bubbles: true, cancelable: false });
      }
      await onEnter();
    }
    // The keyup comes after the submit: a navigation it started is not waited for (the caller reads its listeners).
    const keyup = () => { if (el.isConnected) fireKey(el, 'keyup', NAMED.Enter); };
    if (document.hidden || !config.enabled) keyup();
    else setTimeout(keyup, Math.round(jitter(70, 30, 25)));
    return finish(started, { proceeded });
  }

  // The focusable elements of a document in Tab order (positive tabindex first, then document order), visible ones only.
  function tabOrder(doc) {
    const all = Array.from(doc.querySelectorAll(FOCUSABLE)).slice(0, 2000)
      .filter(node => !disabled(node) && node.tabIndex >= 0 && node.getClientRects().length > 0);
    const positive = all.filter(node => node.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex);
    return [...positive, ...all.filter(node => node.tabIndex === 0)];
  }

  function editable(el) {
    return Boolean(el) && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
      || (el.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'submit', 'reset', 'image', 'file', 'range', 'color'].includes(el.type)));
  }

  const verticalCarets = new WeakMap();
  const caretSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

  // Text controls do not expose their editor's Selection, even in Firefox. Measure their displayed lines without
  // attaching a mirror to the page. Contenteditable below uses Selection.modify and the browser's own layout.
  function controlLayout(el) {
    const style = viewOf(el).getComputedStyle(el);
    const context = el.ownerDocument.createElement('canvas').getContext('2d');
    context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const spacing = parseFloat(style.letterSpacing) || 0;
    const tab = (parseFloat(style.tabSize) || 8) * context.measureText(' ').width;
    const measure = text => {
      let width = 0;
      for (const [i, part] of text.split('\t').entries()) {
        if (i) width = (Math.floor(width / tab) + 1) * tab;
        width += context.measureText(part).width + Array.from(part).length * spacing;
      }
      return width;
    };
    const left = parseFloat(style.paddingLeft) || 0;
    const right = parseFloat(style.paddingRight) || 0;
    const top = parseFloat(style.paddingTop) || 0;
    const bottom = parseFloat(style.paddingBottom) || 0;
    const width = Math.max(1, el.clientWidth - left - right);
    const text = el.value;
    const boundaries = [0, ...Array.from(caretSegments.segment(text), part => part.index + part.segment.length)];
    const lines = [];
    const wrap = el.tagName === 'TEXTAREA' && el.wrap !== 'off';
    let start = 0;
    let lastBreak = 0;
    for (let i = 1; i < boundaries.length; i++) {
      const at = boundaries[i - 1];
      const end = boundaries[i];
      if (text[at] === '\n') {
        lines.push({ start, end: at });
        start = end;
        lastBreak = start;
      } else {
        if (wrap && at > start && measure(text.slice(start, end).trimEnd()) > width) {
          const stop = lastBreak > start ? lastBreak : at;
          lines.push({ start, end: stop });
          start = stop;
        }
        if (/\s/u.test(text.slice(at, end))) lastBreak = end;
      }
    }
    lines.push({ start, end: text.length });
    const metrics = context.measureText('M');
    const lineHeight = parseFloat(style.lineHeight) || metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent;
    return { text, style, measure, boundaries, lines, lineHeight, left, right, top, bottom, width };
  }

  // Scroll the caret's rectangle through its scrollable ancestors, without revealing the whole field or waiting.
  function revealCaret(el, rectangle) {
    const rect = { left: rectangle.left, right: rectangle.right, top: rectangle.top, bottom: rectangle.bottom };
    const doc = el.ownerDocument;
    for (let node = el; node; node = composedParent(node)) {
      if (node.nodeType !== 1) continue;
      const root = node === doc.scrollingElement;
      const box = root ? { left: 0, top: 0 } : node.getBoundingClientRect();
      const left = box.left + (root ? 0 : node.clientLeft);
      const top = box.top + (root ? 0 : node.clientTop);
      const width = root ? viewOf(el).innerWidth : node.clientWidth;
      const height = root ? viewOf(el).innerHeight : node.clientHeight;
      const x = rect.left < left ? rect.left - left : Math.max(0, rect.right - left - width);
      const y = rect.top < top ? rect.top - top : Math.max(0, rect.bottom - top - height);
      const beforeX = node.scrollLeft;
      const beforeY = node.scrollTop;
      if (x || y) node.scrollBy({ left: x, top: y, behavior: 'instant' });
      rect.left -= node.scrollLeft - beforeX;
      rect.right -= node.scrollLeft - beforeX;
      rect.top -= node.scrollTop - beforeY;
      rect.bottom -= node.scrollTop - beforeY;
    }
  }

  function moveCaret(el, name, mods) {
    const backward = ['ArrowLeft', 'ArrowUp', 'Home'].includes(name);
    if (el.isContentEditable) {
      const selection = el.ownerDocument.getSelection();
      if (!selection?.rangeCount || !el.contains(selection.focusNode)) return;
      const anchor = selection.anchorNode;
      const anchorOffset = selection.anchorOffset;
      const focus = selection.focusNode;
      const focusOffset = selection.focusOffset;
      const direction = name === 'ArrowLeft' ? 'left' : name === 'ArrowRight' ? 'right' : backward ? 'backward' : 'forward';
      const granularity = name === 'Home' || name === 'End' ? 'lineboundary' : name === 'ArrowUp' || name === 'ArrowDown' ? 'line' : 'character';
      selection.modify(mods.shift ? 'extend' : 'move', direction, granularity);
      // A boundary key must not move selection out of this editing host into the surrounding page.
      if (!el.contains(selection.focusNode)) selection.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
      const range = el.ownerDocument.createRange();
      range.setStart(selection.focusNode, selection.focusOffset);
      range.collapse(true);
      const rect = range.getBoundingClientRect();
      if (rect.height) revealCaret(el, rect);
      return;
    }
    if (!hasSelectionApi(el)) return;
    const layout = controlLayout(el);
    const { text, lines, boundaries, measure } = layout;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const reverse = el.selectionDirection === 'backward';
    const anchor = reverse ? end : start;
    const focus = reverse ? start : end;
    const prior = verticalCarets.get(el);
    const sameCaret = prior && prior.start === start && prior.end === end && prior.reverse === reverse && prior.length === text.length;
    let lineIndex = lines.findIndex((line, i) => focus <= line.end && (focus < lines[i + 1]?.start || i === lines.length - 1));
    if (lineIndex < 0) lineIndex = lines.length - 1;
    if (sameCaret && lines[prior.line] && focus >= lines[prior.line].start && focus <= lines[prior.line].end) lineIndex = prior.line;
    let caretLine = null;
    let position = focus;
    const vertical = name === 'ArrowUp' || name === 'ArrowDown';
    let x = measure(text.slice(lines[lineIndex].start, focus));
    if (name === 'ArrowLeft' || name === 'ArrowRight') {
      // Firefox follows visual direction in a right-to-left run. Grapheme boundaries keep accents and emoji whole.
      const rtl = /[\p{Script=Hebrew}\p{Script=Arabic}]/u.test(text) && !/[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]/u.test(text);
      const previous = backward !== rtl;
      if (!mods.shift && start !== end) position = previous ? start : end;
      else position = previous ? boundaries.filter(at => at < focus).at(-1) ?? 0 : boundaries.find(at => at > focus) ?? text.length;
    } else if (el.tagName !== 'TEXTAREA') {
      position = backward ? 0 : text.length;
    } else if (vertical) {
      if (sameCaret && prior.x !== null) x = prior.x;
      const next = lineIndex + (backward ? -1 : 1);
      if (next < 0 || next >= lines.length) {
        position = backward ? 0 : text.length;
        caretLine = backward ? 0 : lines.length - 1;
      } else {
        caretLine = next;
        const line = lines[next];
        let distance = Infinity;
        for (const at of boundaries) {
          if (at < line.start || at > line.end) continue;
          const delta = Math.abs(measure(text.slice(line.start, at)) - x);
          if (delta < distance) {
            position = at;
            distance = delta;
          }
        }
      }
    } else {
      position = backward ? lines[lineIndex].start : lines[lineIndex].end;
      caretLine = lineIndex;
    }
    const nextStart = mods.shift ? Math.min(anchor, position) : position;
    const nextEnd = mods.shift ? Math.max(anchor, position) : position;
    const direction = mods.shift && position < anchor ? 'backward' : 'forward';
    el.setSelectionRange(nextStart, nextEnd, direction);
    lineIndex = lines.findIndex((line, i) => position <= line.end && (position < lines[i + 1]?.start || i === lines.length - 1));
    if (lineIndex < 0) lineIndex = lines.length - 1;
    // At a soft wrap the same offset is the end of one displayed line and the start of the next. End stays on
    // the old line, including for caret scrolling and the vertical key that follows.
    if (caretLine !== null) lineIndex = caretLine;
    verticalCarets.set(el, { start: nextStart, end: nextEnd, reverse: direction === 'backward', length: text.length, x: vertical ? x : null, line: lineIndex });
    const caretX = measure(text.slice(lines[lineIndex].start, position));
    const caretY = lineIndex * layout.lineHeight;
    el.scrollLeft = Math.max(0, Math.min(el.scrollLeft, caretX), caretX - layout.width + 1);
    el.scrollTop = Math.max(0, Math.min(el.scrollTop, caretY), caretY + layout.top + layout.lineHeight - el.clientHeight);
    const box = el.getBoundingClientRect();
    const left = box.left + el.clientLeft + layout.left + caretX - el.scrollLeft;
    const top = box.top + el.clientTop + layout.top + caretY - el.scrollTop;
    revealCaret(el, { left, right: left + 1, top, bottom: top + layout.lineHeight });
  }

  // What the browser itself does after an uncancelled synthetic key (which it never does for one): Tab moves focus,
  // the paging keys scroll the page outside a field, Space activates a focused button, checkbox or radio (the caller
  // has cleared that control) or scrolls the page. Ctrl/Cmd shortcuts have no default here: the page's own handlers
  // are what a shortcut is for.
  function keyDefault(el, name, mods) {
    const doc = el.ownerDocument;
    const view = viewOf(el);
    if (name === 'Tab') {
      const order = tabOrder(doc);
      if (!order.length) return;
      const at = order.indexOf(deepActive(doc));
      const next = mods.shift ? order[(at <= 0 ? order.length : at) - 1] : order[(at + 1) % order.length];
      commitPending(next);
      next.focus();
      return;
    }
    if (editable(el)) {
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(name)) moveCaret(el, name, mods);
      return;
    }
    if (name === 'Space' && el !== doc.body && el !== doc.documentElement
      && (el.tagName === 'BUTTON' || ['checkbox', 'radio', 'button', 'submit', 'reset'].includes(el.type) || el.getAttribute('role') === 'button')) {
      keyboardClick(el);
      return;
    }
    const page = view.innerHeight * 0.875;
    const scroll = { ArrowDown: 40, ArrowUp: -40, PageDown: page, PageUp: -page, Space: mods.shift ? -page : page }[name];
    if (scroll) view.scrollBy({ top: scroll, behavior: 'instant' });
    else if (name === 'Home') view.scrollTo({ top: 0, behavior: 'instant' });
    else if (name === 'End') view.scrollTo({ top: doc.documentElement.scrollHeight, behavior: 'instant' });
  }

  /**
   * A named key pressed and released on `el` (Escape, Tab, arrows, Home, End, PageUp, PageDown, Space; a letter or
   * digit with `mods.ctrl`/`mods.meta`), with Shift/Ctrl/Meta held around it as a keyboard does, and the key's default
   * action (keyDefault) when the page did not cancel it. Resolves { proceeded, ms }.
   */
  async function press(el, name, mods = {}, stillValid = null, beforeActivation = null) {
    const started = performance.now();
    await think();
    if (stillValid && !(await stillValid())) return finish(started, { proceeded: false, stale: true });
    const key = NAMED[name] ?? (/^[a-z0-9]$/i.test(name) ? keyFor(name.toLowerCase()) : null);
    if (!key) throw new Error(`Unknown key ${name}`);
    const held = [mods.ctrl && NAMED.Control, mods.meta && NAMED.Meta, mods.shift && NAMED.Shift].filter(Boolean);
    const flags = { shift: Boolean(mods.shift), ctrl: Boolean(mods.ctrl), meta: Boolean(mods.meta) };
    // Guarded control activation uses the synthetic default below. Native Space keyup performs activation inside
    // the browser, before an asynchronous presentation check could suppress it. Other keys retain trusted replay.
    if (config.trusted && !stillValid) {
      const bits = (flags.ctrl ? CDP_CTRL : 0) | (flags.meta ? CDP_META : 0) | (flags.shift ? CDP_SHIFT : 0);
      const steps = [];
      for (const mod of held) steps.push({ m: 'key', type: 'rawKeyDown', key: mod.key, code: mod.code, keyCode: mod.keyCode, modifiers: bits }, { wait: Math.round(jitter(50, 20, 15)) });
      steps.push({ m: 'key', type: 'rawKeyDown', key: key.key, code: key.code, keyCode: key.keyCode, modifiers: bits,
        ...(name === 'Space' && !held.length ? { text: ' ' } : {}) },
      { wait: Math.round(jitter(70, 30, 25)) },
      { m: 'key', type: 'keyUp', key: key.key, code: key.code, keyCode: key.keyCode, modifiers: bits });
      for (const mod of [...held].reverse()) steps.push({ wait: Math.round(jitter(40, 20, 10)) }, { m: 'key', type: 'keyUp', key: mod.key, code: mod.code, keyCode: mod.keyCode });
      const reply = await sendTrusted(steps);
      if (reply.dispatched || reply.uncertain) return finish(started, { proceeded: reply.ok === true, trusted: true });
    }
    for (const mod of held) {
      fireKey(el, 'keydown', mod, flags);
      await pause(jitter(50, 20, 15));
    }
    if (stillValid) {
      try {
        if (!(await stillValid())) {
          for (const mod of [...held].reverse()) if (el.isConnected) fireKey(el, 'keyup', mod, {});
          return finish(started, { proceeded: false, stale: true });
        }
      } catch (error) {
        for (const mod of [...held].reverse()) if (el.isConnected) fireKey(el, 'keyup', mod, {});
        throw error;
      }
    }
    const proceeded = fireKey(el, 'keydown', key, flags);
    if (proceeded && name === 'Space' && !held.length) fireKey(el, 'keypress', key, flags);
    const beforeRelease = ['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(name);
    if (proceeded && beforeRelease && el.isConnected && !flags.ctrl && !flags.meta) keyDefault(el, name, flags);
    await pause(jitter(70, 30, 25));
    // Tab's default moves focus while the key is held. Key releases, including Shift, reach the current focus.
    const releaseTarget = () => deepActive(el.ownerDocument) ?? el;
    if (releaseTarget().isConnected) fireKey(releaseTarget(), 'keyup', key, flags);
    for (const mod of [...held].reverse()) {
      await pause(jitter(40, 20, 10));
      if (releaseTarget().isConnected) fireKey(releaseTarget(), 'keyup', mod, {});
    }
    if (proceeded && !beforeRelease && el.isConnected && !held.some(mod => mod !== NAMED.Shift)) {
      if (stillValid && !(await stillValid())) return finish(started, { proceeded: false, stale: true });
      beforeActivation?.();
      keyDefault(el, name, flags);
    }
    return finish(started, { proceeded });
  }

  /**
   * The pointer moved onto `el` and left resting there (a menu that opens on hover, a tooltip): the same path a click
   * takes (pointer moves and the boundary events), no press. Resolves { ms }.
   */
  async function hover(el) {
    const started = performance.now();
    await think();
    await reveal(el);
    if (!el.isConnected) return finish(started, { hovered: false });
    const doc = el.ownerDocument;
    const aimed = aimAt(el);
    if (!aimed) return finish(started, { hovered: false, unavailable: true });
    const { x, y } = aimed;
    if (config.trusted) {
      const moves = trustedMoves(doc, x, y);
      if ((await sendTrusted(moves.steps)).dispatched) {
        cursor = moves.end;
        return finish(started, { hovered: true, trusted: true });
      }
    }
    await moveTo(doc, x, y);
    return finish(started, { hovered: true });
  }

  /**
   * A native <select> chosen with the mouse: a click on it (focus, no popup: an untrusted press opens none), a
   * moment to pick, then `choose()` (the caller sets the value and fires input and change, as the browser does when
   * an option is picked from its popup).
   */
  async function select(el, choose, stillValid = null) {
    const started = performance.now();
    const clicked = await click(el, stillValid ? { stillValid } : {});
    if (clicked.stale || clicked.unavailable) {
      const error = new Error('The select target is unavailable'); error.code = 'target_unavailable'; throw error;
    }
    await pause(jitter(150, 80, 60));
    if (stillValid && !(await stillValid())) { const error = new Error('The select target changed'); error.code = 'stale'; throw error; }
    choose();
    return finish(started, {});
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Wheel
  // ---------------------------------------------------------------------------------------------------------------

  function scrollPosition(scroller) {
    return scroller ? scroller.scrollTop : (document.scrollingElement ?? document.documentElement).scrollTop;
  }

  /**
   * Pixel-mode wheel deltas are the pixels scrolled, as captured with native Firefox wheel actions. One profile
   * accelerates, cruises and settles; trusted replay and synthetic dispatch consume the same deltas and deadlines.
   * Reveal leaves a cancelled or ineffective wheel to scrollIntoView; an explicit scroll keeps its old fallback.
   */
  async function wheel(scroller, dy, { deadline = Infinity, revealing = false } = {}) {
    if (!dy) return;
    const doc = scroller?.ownerDocument ?? document;
    const view = doc.defaultView;
    const root = !scroller || scroller === doc.scrollingElement || scroller === doc.documentElement;
    const area = root ? { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight, width: view.innerWidth, height: view.innerHeight } : visibleRect(scroller);
    if (!area) {
      if (!revealing) scrollStep(scroller, dy);
      return;
    }
    const offset = frameOffset(doc);
    const at = cursor && { x: cursor.x - offset.x, y: cursor.y - offset.y };
    const inside = at && at.x >= area.left && at.x < area.right && at.y >= area.top && at.y < area.bottom
      && (root || within(deepHit(doc, at.x, at.y) ?? doc.documentElement, scroller));
    if (!inside) {
      if (revealing && deadline - Date.now() < 250) return;
      await moveTo(doc, px(area.left + area.width * random(0.35, 0.65)), px(area.top + area.height * random(0.35, 0.65)));
      await pause(Math.min(jitter(40, 20, 10), Math.max(0, deadline - Date.now())));
    }
    const x = cursor.x - offset.x;
    const y = cursor.y - offset.y;
    const before = scrollPosition(scroller);
    const element = scroller ?? doc.scrollingElement ?? doc.documentElement;
    const maximum = Math.max(0, element.scrollHeight - (root ? view.innerHeight : element.clientHeight));
    // Explicit Scroll must reach page-owned wheel handlers even without native overflow or at a scroll limit.
    dy = Math.round(revealing ? Math.min(maximum - before, Math.max(-before, dy)) : dy);
    if (!dy || Date.now() >= deadline) return;
    const count = Math.min(80, Math.max(7, Math.ceil(Math.abs(dy) / 240) + 4));
    const weights = Array.from({ length: count }, (_, i) => i < 3 ? [0.2, 0.5, 0.85][i]
      : i >= count - 3 ? [0.7, 0.4, 0.15][i - count + 3] : 1);
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const gap = revealing ? Math.min(17, Math.abs(dy) / config.revealMaxPx * 1250 / (count - 1)) : (count > 8 ? 12 : 24);
    let assigned = 0, weight = 0;
    const deltas = weights.map(part => {
      weight += part;
      const end = Math.round(dy * weight / total);
      const delta = end - assigned;
      assigned = end;
      return delta;
    });
    if (config.trusted) {
      const steps = [];
      for (const [i, deltaY] of deltas.entries()) {
        steps.push({ m: 'mouse', type: 'mouseWheel', x: x + offset.x, y: y + offset.y, deltaY });
        if (i < deltas.length - 1) steps.push({ wait: Math.round(gap) });
      }
      const reply = await sendTrusted(steps, Number.isFinite(deadline) ? { deadline: Math.max(0, deadline - Date.now() - 180) } : {});
      if (reply.dispatched || reply.uncertain) {
        // Native wheel animations must finish before the caller decides whether a reveal needs its fallback.
        await pause(Math.min(180, Math.max(0, deadline - Date.now())));
        return;
      }
    }
    const started = performance.now();
    let cancelled = false;
    for (const [i, deltaY] of deltas.entries()) {
      await pause(Math.min(Math.max(0, i * gap - (performance.now() - started)), Math.max(0, deadline - Date.now())));
      if (Date.now() >= deadline) break;
      const target = deepHit(doc, x, y) ?? doc.documentElement;
      const init = mouseInit(view, x, y, { deltaX: 0, deltaY, deltaZ: 0, deltaMode: 0 });
      if (fire(target, 'wheel', 'WheelEvent', init)) scrollStep(scroller, deltaY);
      else cancelled = true;
      if (revealing && (cancelled || scrollPosition(scroller) === before)) break;
    }
    if (!revealing && cancelled && scrollPosition(scroller) === before) {
      await pause(34);
      if (scrollPosition(scroller) === before) scrollStep(scroller, dy);
    }
  }

  function scrollStep(scroller, dy) {
    if (scroller) scroller.scrollBy({ top: dy, behavior: 'instant' });
    else scrollBy({ top: dy, behavior: 'instant' });
  }

  /** A scroll action: think, then wheel `dy` on `scroller` (null: the window). Resolves { ms }. */
  async function scroll(scroller, dy) {
    const started = performance.now();
    await think();
    await wheel(scroller, dy);
    return finish(started, {});
  }

  function configure(settings = {}) {
    for (const key of ['enabled', 'typeBudgetMs', 'maxTyped', 'revealMaxPx', 'trusted']) {
      if (typeof settings[key] === typeof config[key]) config[key] = settings[key];
    }
    if (Number.isInteger(settings.rhythmSeed) && settings.rhythmSeed >= 0) config.rhythmSeed = settings.rhythmSeed >>> 0;
    if (Number.isInteger(settings.keySeed) && settings.keySeed >= 0) config.keySeed = settings.keySeed >>> 0;
    if (settings.slipRate === null || (Number.isFinite(settings.slipRate) && settings.slipRate >= 0 && settings.slipRate <= 1)) config.slipRate = settings.slipRate;
    if (Array.isArray(settings.think) && settings.think.length === 2 && settings.think.every(Number.isFinite)) {
      config.think = [Math.max(0, settings.think[0]), Math.max(settings.think[0], settings.think[1])];
    }
    return { ...config };
  }

  globalThis.__faiInput = {
    get enabled() { return config.enabled; },
    click, keyboardClick, type, enter, press, hover, select, scroll, reveal, configure,
    stats: () => ({ ...totals }),
    motion: { plan: clickPlan, seeded },
    // The typing rhythm's pure parts, for test/typing-rhythm.test.js.
    rhythm: { session: rhythmSession, plan: typingPlan, steps: rhythmSteps, seeded, params: RHYTHM, neighbours: NEIGHBOURS, containedOnce, backspace: trustedBackspace },
  };
})();
