Read-only, isolated probes on 2026-12-29. Codex capture retains only model identity, visibility, order and reasoning fields; Claude retains the initialize control response models only. OpenCode captures are raw `/api/model` responses from the installed 2.6.3 binary in a private server with isolated HOME and XDG directories. The first adds one synthetic variant to a public model; the custom capture adds a local fixture provider with a model that omits type. No owner configuration or credentials were used. Model discovery used no sign-ins or completions; no credentials or user data. Full probe notes live outside the repo in the assignment output directory.

Literal guard baseline (pre-existing exact quoted occurrences, fixed before this change):

- `extension/background.js`: `default` (1), `none` (20), `off` (1)
- `extension/chat-view.js`: `none` (1)
- `extension/input.js`: `none` (3)
- `extension/invite-card.js`: `none` (2)
- `extension/page.js`: `max` (2), `none` (37), `off` (1)
- `extension/panel.js`: `none` (2), `off` (1)
- `extension/popup.html`: `off` (4)
- `extension/popup.js`: `default` (2)
- `extension/trusted-input.js`: `none` (1), `off` (1)
- `extension/update-card.js`: `medium` (1)
- `scripts/browser-smoke.mjs`: `none` (1)
- `scripts/build-firefox.mjs`: `none` (2)
- `scripts/demo-session.mjs`: `none` (3)
- `scripts/demo/export.mjs`: `medium` (1)
- `scripts/manual-browser-smoke.mjs`: `none` (1)
- `scripts/manual-invite-e2e.mjs`: `haiku` (1)
- `scripts/resumable-pilot.mjs`: `medium` (1)
- `src/bridge.js`: `none` (4)
- `src/cli.js`: `none` (1)
- `src/daemon.js`: `default` (1), `none` (6)
- `src/digest.js`: `persistent` (1)
- `src/expectation.js`: `none` (1)
- `src/facts.js`: `max` (6), `none` (2)
- `src/guide.js`: `none` (1)
- `src/index.d.ts`: `default` (1), `max` (1), `none` (11), `off` (1)
- `src/launcher/launch.js`: `none` (1)
- `src/launcher/welcome.html`: `none` (1)
- `src/mcp.js`: `none` (12)
- `src/result.js`: `none` (8)
- `src/runtime.js`: `none` (11), `off` (3)
- `src/sessions.js`: `none` (4)
- `src/update-cli.js`: `none` (1)
- `src/update-install.js`: `none` (3)
- `src/update.js`: `off` (1)
- `src/wake.js`: `none` (4)

These are existing browser/permission/protocol tokens (for example default, none, low/high event priority), HTML autocomplete attributes, numeric API/schema property names, and an existing manual Claude probe (the sole model-name exception: scripts/manual-invite-e2e.mjs uses haiku). No chat model or effort table is exempted. They are not an effort capability table. The guard checks every production JS/TS/HTML/CSS file under src, extension, scripts, integrations, tasks and skills, and forbids any increase, including inside newly added files. Captured model ids, level names and synthetic future words drive the check. It cannot recognize an arbitrary invented name absent from those vocabularies; synthetic parsing tests additionally require new values to work without a code change.

The PDF save changes add two `none` settle reasons in the worker: a native picker does not settle a page, and an
observe while that picker is open returns its earlier observation. These are browser protocol values.

Silent PDF dispatch adds one worker `none` settle reason; completion comes from the service spool.

Detection fixture exception: `scripts/detection-findings.mjs` adds `medium` (7), solely as estimated fix complexity for recorded input findings. These are engineering estimates, not model reasoning levels or provider capability names.
