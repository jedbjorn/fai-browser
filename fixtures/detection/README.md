# Input detection fixture

`detector.html` is a static page with inline JavaScript and a local JSON baseline, with no libraries. Serve this directory
with any static server. `report()` preserves `flags`, `counts`, `untrusted` and `details`; its additional `events`,
`checks`, `baseline`, `footprint` and `inherent` fields distinguish compatibility checks, native differences and
synthetic limits. `snapshot()` adds action effects, page-world globals and DOM mutations. `ready` resolves when the
baseline fetch has either loaded or reported its error. A missing baseline fails the matrix evaluation.

The compatibility assertions remain in `test/real-input.test.js` and `evaluateDetection()`. Strict click checks use
only the control's own events, consume each press once, require entry/movement before press/release, and check focus
and timing. Keys pair by physical code within their own document, including overlapping keys. Edit events pair by
field and subtype after cancellation has propagated. Composition, key location, timestamp/arrival intervals,
continuous movement deltas, visibility, shadow retargeting and composed paths have separate verdicts.

The driver exercises hover without pressing, Tab/Escape/all arrows, a screenshot point, a same-origin frame,
an open shadow root and a field that cancels every `beforeinput`. Explicit Reveal is consumed and re-observed before
an offscreen click; wheel input remains a separate action. The original effect assertions are retained and extended.

Purchase refusals are covered separately in `test/approve-gate-extension.test.js`: the form's purchase signals win
over contact or newsletter names and opt-in text, at observation and immediately before click or Enter activation,
including readable same-origin frames and direct text in open shadow roots. Ordinary email signups require a
footer without checkout names, totals or amounts, plus whole newsletter/contact names or a complete email signup
with newsletter text. Embedded documents and custom elements veto exemptions. Subscribe retains its purchase label.
Search/filter forms require all text-entry fields to identify search. Away from purchase pages, order references
in searches, filters and named contact forms do not establish purchase context.
The site receives no FAI click or submit when activation is refused, though movement, focus or key events may have
already occurred before a late refusal. Classification writes no DOM attributes or page-world globals. These tests
do not change the native event baseline or claim native parity.

## Native reference

`native-firefox.json` contains 1,347 events captured in real Firefox **162.0.1**, Linux, under Xvfb with Marionette
`WebDriver:PerformActions`, without an extension installed. `cases` names ranges of the raw trace. The same fixture,
text and controls are used; `targetAliases` records the later field-ID rename to Sequence start/next
(the original Key labels looked like credential fields to the agent offer). The raw event IDs are preserved.
The native select uses Tab and ArrowDown on a closed select and asserts its price value.
Programmatic `scrollIntoView` only reveals targets before native movement; the wheel case uses native wheel actions.
The captured raw report retains the scorer's verdicts at capture time. Replay tests use the current calibrated scorer.

Capture again in a disposable profile (Firefox and Xvfb must be installed):

```sh
nice -n 10 node --max-old-space-size=1536 scripts/capture-firefox-input.mjs \
  --output fixtures/detection/native-firefox.json
```

The script isolates HOME, FAI_HOME, XDG and agent configuration directories, stops its children and removes its profile.
Follow CONTRIBUTING.md's memory-cap and timeout rules, and run only one Firefox at a time. Review a new baseline as
measured data: never replace it with FAI's own traces. The native Ctrl+A preparation chord has no pauses; its two short
holds are explicitly asserted as harness timing artifacts, and do not set a human key-hold threshold.

Measured calibration matters: Firefox places the first `pointermove` before mouse boundary events, its generated
boundary timestamps can be 1–2 ms newer than the movement dispatched next, and frame entry/exit can hide intermediate
movement samples from a parent. The scorer allows only observed timestamp transition skew and compares deltas within
continuous runs. The first native button click contains one on-target movement sample, so two samples are not required.
Native single-line Enter emits `beforeinput:insertLineBreak` followed by submission without an `input` event.

Order and event-presence verdicts use the native trace, including editing subtypes and boundary `composed` values.
Different legitimate editing paths (such as Backspace corrections) are checked for pairing rather than rejected solely
because this native typist made no correction. Hovering over a control does not imply it must have been pressed.
Native selection through keys is not treated as a pointer-press reference for that select.

## Current FINDING todos

Each row is an executable `FINDING:` todo in `test/real-input.test.js`, registered in `scripts/detection-findings.mjs`.
Unknown verdicts, another target for a narrowly scoped finding, another marker or a new click-order defect fail normally.
These are observations of frozen input, not fixes to the extension.

| Finding | What a site can observe | Estimated fix |
| --- | --- | --- |
| Hidden input | Events arrive while `document.hidden` is true. | Medium: suspend dispatch or refuse hidden input. |
| Firefox pointer entry order | Mouse boundary events precede the first pointermove. | Medium: Firefox boundary sequencing. |
| Boundary composition | Enter/leave events are composed and cross an open shadow root. | Medium: boundary construction and routing. |
| Enter beforeinput | Search submission omits Firefox's insertLineBreak beforeinput. | Small: cancellable submission event ordering. |
| Dev-hook footprint | A non-enumerable `window.__faiDevHook` and changed global function descriptors are visible. | Medium: lifecycle teardown; instrumentation remains observable while enabled. |
| Tab focus order | Keyup reaches the old field before blur/focus. | Medium: move focus before resolving keyup's target. |
| Arrow defaults | Left/right/up/down events do not perform the editable caret default. | Large: caret/selection behavior across editable controls. |
| Cancelled edit | A value changes and input arrives after cancelled beforeinput. | Medium: respect cancellation through fallback/read-back. |
| Generic fallback input | A cancelled fill uses Event rather than InputEvent. | Medium: preserve the editing contract in fallback. |

Descriptor scanning uses own keys and descriptors, including non-enumerable properties and symbols, without calling
getters. It detects markers already present at document_start as well as additions/changes after fixture load.
No page-world own-property marker is inherent to an isolated content script; the Test-site dev hook is FAI-specific.
A clean snapshot cannot prove that every possible extension footprint is absent (for example nested prototype wrappers).

Synthetic `isTrusted: false` and missing manufactured user activation are in `inherent`, outside regression verdicts.
`navigator.webdriver` belongs to the Marionette/Playwright harness and is asserted separately; FAI does not set it.
The hidden-input runtime test shims visibility in both worlds. Tab ordering is reproduced by the isolated
Chromium input test but was not flagged by the approved Firefox smoke; that path's difference remains unconfirmed.
The dev hook is tested separately from the smoke's ordinary interactive session. Native minimized-window behavior, IME composition,
other platforms and Firefox versions remain unmeasured; the baseline is not a statistical model of human timing.

Run `test/detection-fixture.test.js` for adversarial/replay checks, `test/detection-matrix.test.js` for driver/receipt
coverage, `test/real-input.test.js` for isolated-world integration and FINDINGs, and `npm run smoke:firefox` for the
approved extension path in real Firefox. A green suite with todo findings means known gaps remain.

The wider matrix adds two explicit Reveal paths after the point click: **Reveal Load more results** and
**Reveal Jump to results**. Firefox traces show instant `scrollIntoView` jumps without new wheel input. A preceding
wheel sometimes falls inside the old 400 ms window, hiding this observable difference. Both steps now have named
FINDING todos regardless of that timing. Attribution requires the point-case gesture sequence, the matching landing
control, and displacement exceeding unconsumed pixel-wheel input on this non-snapping fixture. Other paths retain
the legacy `scroll_without_wheel` assertion, including its original time window; a known finding cannot waive it.

For step/timing diagnostics, set `FAI_DETECTION_DIAGNOSTICS` to a JSON output path when running the isolated Firefox
smoke. It saves the event trace before verdict assertions. Also set `FAI_DETECTION_STEP_TIMING=1` to record browser
timestamps before matrix actions; only that optional step-timing mode adds measurement calls.
