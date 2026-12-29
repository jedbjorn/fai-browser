# Troubleshooting

Start with the service and the extension:

```sh
node src/cli.js daemon status            # running? extension connected? open requests
node src/cli.js daemon logs --lines 50   # JSON lines; never contains keys, secrets or page text
```

Or ask your agent to call `fai_browser_status`. Reference: [REFERENCE.md: The daemon](../REFERENCE.md#the-daemon).

Recovery commands printed by MCP and the guide use `fai-browser` when it is on `PATH`, or `node` with the absolute
checkout path to `src/cli.js` otherwise, so they work from your project directory too.

## Setup and pairing

| Symptom | Cause and fix |
|---|---|
| The popup says it is not paired | Click **Pair with the FAI service**. If that fails, rerun `npm run setup` (it reinstalls the native host and restarts the service). The worker retries every 30 s |
| Pairing fails on Firefox from Snap or Flatpak | The sandbox cannot start the native host. Run `node src/cli.js pair` and paste the secret under popup, Advanced, Connection |
| Pairing fails after loading the extension on a new browser | Setup installs the host for browsers it finds. Install the browser first, then rerun `npm run setup`, or `node src/cli.js install-native --all` |
| Extension ID mismatch (a re-keyed manifest) | `npm run setup -- --extension-id <id>` |
| `daemon_unreachable` / `connection refused` on port 4318 | MCP reconnects once for a refused status, open or observe request. An act or a connection lost after sending is never replayed: check status and observe before acting. A restart forgets requests: open again with origins, reason and task, without the old requestId. If reconnecting fails, check `node src/cli.js daemon status` and logs; another process on the port may require `FAI_DAEMON_PORT` |
| Windows flicker, the agent cannot hold a tab, `daemon status` shows `extension_flapping` | Two installs keep taking the FAI connection from each other. Before 0.6, any two paired browsers did this (issue #9): update both the service and the extensions (Firefox gets the signed add-on update; reload the unpacked one). Since 0.6 several browsers stay connected side by side (`daemon status` lists them under `extension.browsers`). Two legacy Chromium-family builds of the same unpacked extension (0.5.0 or older, in two browsers) still look like one browser and can flap; update them |
| The popup says "Another copy of this browser profile took the FAI connection", or status shows `extension_duplicate_identity` | Two installs share one browser identity, such as a copied browser profile. They do not loop: the one that connected last keeps the connection, and the other takes it back only when you open its popup or after five minutes. Remove the extension from one copy, or reinstall it there for a new identity |
| The popup says "The FAI service refused this browser's id", or status shows `extension_identity_refused` | The service remembers which extension each browser id came from (`browsers.json` in its state directory), and this one claimed an id another extension install had. The extension already picked a new id once by itself. Open the popup to try again; if it keeps happening, stop the service, delete `browsers.json` (it only holds ids and times) and reinstall the extension. A connection you do not recognise is not that browser |
| A request shows as **In another browser** | Several browsers are paired and the request waits in the one you used FAI in last (or the one the agent named). Click **Open here** to move it to this browser |
| Windows: the add-on does not pair, or FAI Browser does not open from the Start menu | Run the install command again (README, Windows): it repairs and updates in place, also while FAI Browser is open. The service's startup output is in `%LOCALAPPDATA%\fai-browser\logs\daemon-start.log`, its log in `daemon.log` next to it. Chrome, Edge and the other Chromium-family browsers are not supported on Windows |
| Agent does not see the tools | Restart the agent after setup. `node src/cli.js install --host claude|codex|opencode|pi --scope user` from the FAI checkout registers it for every project, including running Claude Code registration. User scope is the default in that folder; elsewhere the default is project scope (`--scope project` makes it explicit). The command prints where the tools will be visible; `--dry-run` shows the plan without registering. In Claude Code run `/mcp` |
| Claude Code refuses an FAI action before FAI sees it (in Auto permission mode, the Code tab's default) | Claude Code's own Auto-mode check blocked the tool call; FAI's approvals never ran. Allow FAI's tools in a Claude Code settings file: `{"permissions":{"allow":["mcp__fai-browser"]}}` in `~/.claude/settings.json` (every project) or the project's `.claude/settings.json` or `.claude/settings.local.json`. FAI's own gates still apply: purchases and actions above your approved level still ask you |
| pi has no tools or cannot be woken | Install with `install --host pi`, then restart pi or `/reload`. Pi 1.2.0+ is needed (tested with 1.4.0); project extensions need a trusted project. `/mcp` should show `fai-browser` connected with exposure `direct`. Remove an `mcp.json` `fai-browser` entry overriding the extension; keep only one user/project loader. `pi_no_extension` means missing wake variables, `pi_channel_unbound` means pi did not start FAI directly. Windows reports `pi_windows` and uses the copy line |

## Approvals

| Symptom | Cause and fix |
|---|---|
| Nothing to approve / the agent says `needs_user` `select_tab` | You did not approve within the wait (default 60 s). Click the FAI Browser icon on the page that opened (pin the icon first), then ask the agent to continue. A request for Act or Test site shows the FAI Browser window first |
| "This approval waited too long for the browser's site-access prompt …" | Firefox asks for site access after **Use** or **Act**; that prompt was not answered within 45 s, so nothing was approved. Choose **Use** or **Act** again and answer the prompt at once |
| Approve does nothing, or the agent says to use the toolbar icon | The last approval attempt did not complete (the browser's site-access prompt never showed or was not answered within 45 s, the page had not loaded, the popup closed). Click the FAI Browser icon on the task tab once it shows the site. `daemon logs` has an `approval` line per surface and attempt with its reason (`site_access_timeout`, `page_not_loaded`, ...); no line after your click means it never reached the service ([Approval events](../REFERENCE.md#approval-events)) |
| Firefox: after **Use** in the toolbar popup, the site-access prompt ("Access your data for sites in …") has its **Allow** covered by the popup | Firefox can open its prompt under the still-open toolbar popup. Close the popup, choose **Allow** in the prompt, then open the popup and press **Use** again. The approval window does not have this problem |
| The agent says you declined site access | You declined the browser's site-access prompt, so nothing was approved. Approve again and allow site access only if you want the task to go on |
| The window for a new request did not appear | Popup, Advanced: **Show a window when an agent asks** and **Open requested pages right away** must be on; otherwise look for the `?` badge on the icon |
| Firefox asks "Access your data for sites in … domains" | Firefox asks once for each site a request covers that FAI Browser has no access to yet: an exact origin (`https://app.example.com`) as well as a domain root (`*.example.com`). Choose **Allow**. An exact origin narrows what you grant but does not avoid the prompt. **Allow on all sites** (popup, Advanced) asks once for every site instead |
| The agent asks for a higher level | `needs.level` in the result: approve its `LEVEL` line in the approval window (on a paused task, the **agent asks for more** card: click Act); the task keeps its tab and page. Or lower the task |
| `approval_pending` after an Approve-gate request | You did not click **Approve once** in time. The agent ends its turn; your answer in the approval window (up to 5 minutes from its newest item) wakes it |
| `approval_open` on every call | The agent is paused while an approval window of yours is open. Answer it (Approve or Deny); a window you closed comes back when the agent's next call is paused, or from the popup card's **Show approval window**. Closing it is not an answer |
| Two things to approve for one tab | They are one window with one **Approve** and one **Deny**, each item on its own line. Deny refuses them all; approve only if every line is fine |
| Deny / `refused_action` | By design: the agent must tell you, not retry. Ask it to do it another way, or do it yourself |
| `stale` / "revision spent" | The page changed or the revision was used already. The agent should `fai_browser_observe` and choose again |
| `line_break_input` | A fill with a line break was aimed at a single-line field, where Enter would submit the form. The agent fills without the line break, then submits with `submit_field` |
| A purchase button is "refused", not "asks the user" | Approve gate is off (popup, Permissions), or you are below the level that offers it. With the gate on, purchases ask |
| Session pauses with `child_tab` or `tab_changed` | The page opened a tab or window (with **One task tab**), or another tab came to the front in the task window. Close or use that tab, return to the task tab and choose **Use** or **Act** to resume. For pages that open tabs, approve **Act**, which includes multiple task tabs. An agent that cannot explain a result can call `fai_browser_guide` (topic `tabs`, `states`, or `{code: "child_tab"}`) |
| The agent's first result says the versions differ | The MCP server, the service and the extension come from different releases and may behave unlike the docs. Update (popup **Update**; in a checkout also `node src/cli.js update`), reload the extension and start a new agent session |
| Reporting a bug | Ask the agent for what `fai_browser_guide` topic `troubleshooting` lists: request and run ids, each result's status, code and next, `fai_browser_status`, the act's trace, and `daemon logs` lines for those ids |
| Session pauses with `origin_changed` | The tab left the approved origins (or, on Firefox, `activeTab` ended at the first navigation and you declined the origin prompt). With a toolbar-icon approval, Chrome also withdraws access when it shows its own error page (an HTTP error without a page, an unreachable site). Approve again; approving in the request modal (browser site access) keeps the session through such errors |

## Invites and wakes

See [REFERENCE.md: Invites and wakes](../REFERENCE.md#invites-and-wakes) for the per-app table. The popup shows a
fixed sentence; `fai-browser status` / `fai_browser_status` also exposes its `wakeReason` code. `ok` means ready,
not confirmation that the app took a new turn.

The invite list says **Looking for agents…** until it has loaded, then stays live while the popup is open. The last
invited agent sorts first, but every grant still uses the row and **Use** or **Act** you click; no level is remembered.
If Firefox covers its site-access prompt with the popup, close the popup and choose **Allow** within 45 seconds.
The invite remains held after popup closure: Allow within the original 45 seconds completes the click without
reopening. Another FAI request for overlapping access cancels it first; a matching manual grant in Firefox settings
can complete it. A denial reported by an open popup cancels immediately. After closure a denial cannot be observed,
so the intent expires at its original deadline. Timeout, closing the tab or leaving its origin ends the attempt;
invite again from the tab you mean. A late Allow after the deadline cannot revive it.

Until the agent joins, the popup and icon title say **Waiting for …**, and the tab badge is `…`. After about
10 seconds the card says no agent has joined and highlights the copy line. Paste it into the intended agent; FAI
does not resend automatically. **Joined** (badge `ON`) means the agent joined the tab, not that it finished the task.

| Wake reason | What to do |
|---|---|
| `wakes_off` | Remove `FAI_WAKE=0` from the host environment and restart it |
| `claude_no_messaging` | Start Claude Code with messaging enabled, not `--bare`; ordinary Claude chat has no Code channel |
| `claude_channel_unbound` | Reinstall the direct node MCP entry and let Claude start it. On Windows the Claude Code client name, session id, named pipe and live `claude.exe` parent must all bind; wrappers or a failed parent lookup use the copy line |
| `codex_not_found` | Install `npm install -g @openai/codex`, then restart even if you use ChatGPT. Windows needs a real `codex.exe` on PATH or in npm's platform package, or an absolute `FAI_CODEX_BIN`; never point it at `.cmd`, `.bat`, `.ps1` or WindowsApps |
| `codex_no_thread` | Ask Codex to call `fai_browser_status` once. If the app supplies no thread id, use the copy line |
| `codex_no_queue` | Update the standalone Codex CLI to one with `queue` support |
| `opencode_no_plugin` | Install FAI's plugin, restart OpenCode and run a FAI command. Existing `opencode.jsonc` is not auto-edited: setup prints a manual snippet and the exact plugin destination; merge the snippet and copy `src/opencode-plugin.js` there without replacing provider/model config |
| `opencode_version` | Use OpenCode 1.19 or later; 2.x is supported |
| `opencode_channel_unbound` | Let OpenCode start FAI directly. The plugin exports `FAI_OPENCODE_PID` and the MCP parent and channel name must match; `OPENCODE_PID` alone no longer binds |
| `pi_no_extension` | Install with `install --host pi`, remove an overriding mcp.json entry, then restart pi or `/reload` |
| `pi_channel_unbound` | Let pi start FAI directly through the installed extension |
| `pi_windows` | Pi wakes need Unix sockets today; use the copy line on Windows |
| `unknown_host` | This host has no supported wake channel. Use the copy line; ordinary Claude/ChatGPT chat is outside coding-session support |


Pi first prompts receive the shipped FAI instructions even before MCP tools connect. A slow idle wake can show
**Sent** with detail `handed`: pi observed its input, but has not confirmed the turn. The copy line stays soft;
wait for pi rather than pasting a duplicate. The detail upgrades to `turn` when pi starts it.


On Windows, **Registered apps** lists only successful registrations. **OpenCode needs one manual step** means an
existing JSONC config was preserved, not that OpenCode auto-registration succeeded. On Windows 10, live wakes passed
for Claude's Code tab and ChatGPT's Codex mode. OpenCode Desktop 1.19.5 answers its free model with "This version of
OpenCode Desktop no longer supports free models", so it never takes a turn and FAI cannot wake it (the OpenCode CLI
1.19.5 still runs and wakes). OpenCode Desktop's live wake is therefore unverified; Windows 11 is not yet checked.

| Symptom | Cause and fix |
|---|---|
| The popup lists no agent under **Invite an agent to this tab** | No `fai-browser-mcp` is registered: the agent was started before the FAI service, or runs an older FAI Browser. Restart the agent (or wait up to 30 s: the server retries), and check `fai_browser_status` shows `agent session: ses_…`. `FAI_MCP_REGISTRY=0` turns registration off. **Invite agent** still works: paste the line it shows into your agent |
| A Claude Code session is listed with "you paste a line" (wake `none`) | The MCP server was not started by Claude Code directly (an `npx` or shell wrapper in the MCP entry), so FAI cannot prove the messaging socket is this session's and does not use it. Reinstall with `node src/cli.js install --host claude` (it writes the node command directly), or paste the copy line |
| The agent says `invite_for_another_session`, `invite_not_joined` or `not_owner` | The invite was made for another agent session, or this one is trying to use an invited tab it did not join. Invite this agent from the popup (its own row), or use the copy line |
| A Codex or OpenCode session shows "not ready: ask it to run any FAI command" | Codex names its thread, and FAI's OpenCode plugin its session, only on a tool call. Ask it to run `fai_browser_status` once; the row is then one tap |
| "Could not wake …" and a **Tell your agent: join FAI invite inv-…** line | The wake failed: copy the line into the agent. The reason is in brackets: `no_socket` (a `--bare` Claude Code session, or one older than 2.1.224; the token needs 2.1.228), `refused` (see the next row), `unknown_thread` (Codex does not know the thread: it was started with another `CODEX_HOME`, or ended), `no_codex` (no `codex` on the MCP server's `PATH`: set `FAI_CODEX_BIN`), `not_polling` (the agent session froze or ended) |
| "Waiting for …" with a sent wake, but Claude Code does nothing | Its `crossSessionInbound` setting holds or refuses messages from other processes (a repository or managed setting can impose it), or the session bypasses permission prompts. FAI cannot tell: Claude Code's socket answers nothing either way, so "Sent" means written, not received. Claude Code shows a held message for you to accept; set `crossSessionInbound` to `accept` in your Claude Code settings, or tell the agent `join FAI invite inv-…` (the id is in the popup's invite card and in `fai_browser_status`). A session busy with a turn takes the invite when that turn ends |
| The agent says the invite expired, was used or was revoked | An invite lives 10 minutes, is used once, and ends when the tab closes or leaves its site before an agent joined. Invite again from the popup |
| After Resume the agent did not continue | Only the session that made the request is woken, and only Claude Code (with its messaging socket or Windows named pipe), Codex (with the standalone queue-capable CLI and after its first FAI call), OpenCode 1.19+ (including 2.x, with FAI's plugin, after its first FAI call), and pi 1.2.0+ on Linux/macOS (FAI extension). Tell the agent to continue; it calls `fai_browser_observe` with the requestId |

## Chat panel

| Symptom | Cause and fix |
|---|---|
| A provider is listed as unavailable | Its fix line says what to do: install it, update it, or sign in to its command line once (`codex login`, `claude auth login`). Then reopen the panel. On macOS the FAI service must run in your login session for Claude ([install guide](install.md#fai-chats)) |
| A FAI chat's turn failed and the chat will not continue | Every failed turn (not one you stopped) has **Start a new chat** under it. It opens a new chat with the same provider and model and puts the message before the failure in the composer; attachments are not carried, so attach again if you need them. If that provider is no longer available, the new chat starts on your default provider |
| Every message in an OpenCode chat fails the same way after an attachment | OpenCode or its model refused the file (for example `invalid image input` for a GIF), and the file stays in OpenCode's own session. Click **Start a new chat** under the failed turn: same provider and model, your last message in the composer, no attachments ([Attachments](../REFERENCE.md#attachments)) |
| `Can't read this conversation (…)` for an open agent | FAI could not find or read that program's conversation; a newer version may store it differently. Your messages still reach the agent ([Open agents](../REFERENCE.md#open-agents)) |

## Pages and actions

| Symptom | Cause and fix |
|---|---|
| Empty digest or an expected control is missing | `fai_browser_observe` with a sharper `task` or `focus` and a larger `digestChars` (up to 6000); `moreActions` counts unlisted actions. As a last resort `returnImages: "final"` and a `point` click |
| `controls_capped:<n>` warning | More controls than the offer cap (40 at effective `read-only` and `reversible`, 80 above); observe with a sharper task |
| Page shows `[secret:N ...]` where you need the text | Redaction is always on. Add the origin under Secret redaction, **Relaxed origins** (known formats only) for a docs site, or use [secret handles](secret-redaction.md#secret-handles) to move a value |
| A secret was *not* redacted | See [limits](secret-redaction.md#limits). Report: private advisory if it is a live credential, else an issue with a fake value |
| No screenshot on Firefox | Expected after the first navigation: enable Access your data for all websites ([firefox.md](firefox.md)) |
| Content inside a frame is missing; `cross_origin_frame` warning (portals such as the Entra admin center or Azure portal) | The frame comes from another origin the request does not list (`frames` names it, `reason: "not_approved"`). Ask the agent to request it in `origins`, then approve. `no_access`: the request lists it but the browser gives FAI Browser no access (a toolbar-icon approval covers the tab's own site only): approve from the request window, which asks the browser for every origin of the request. See [Frames](../REFERENCE.md#frames) |
| Session pauses with `child_tab` when the page opens a window | The page opened a tab or window (a sign-up flow on another host, for example). The result's `childOrigin` names its origin when the browser shows it; ask for that origin in the next request, or approve with Act if it is on an approved origin |
| Approve or Resume went to an older request | Update FAI Browser: each click now names its request, new requests are listed first and apart from paused tasks, and a stale paused task is folded under Older paused tasks. Release (or let the agent release) requests that are no longer needed |
| Session pauses with `origin_changed` during sign-in | The sign-in went through a host the request does not list; the result's `leftOrigin` (and status) names it. Ask for that origin in the next request |
| Screenshot is blank or boxed everywhere | A secret page, Strict mode, a canvas, or a cross-origin frame FAI did not read (always boxed). Intended; see [secret-redaction.md](secret-redaction.md) |
| Cookie dialog blocks the page | The agent clicks the offered reject button, after Act approval (Use cannot click buttons). An accept button is only offered at Act: with an accept-only dialog below Act, close it yourself |
| Login wall | FAI never offers sign-in controls or password fills outside Test site. Sign in yourself in that tab, then ask the agent to continue |
| `expectation_failed` / `unverified` | The final page did not match the expectation. Check it against the real URL/text (it is matched on redacted, settled text); loosen it |
| `budget_exhausted` / call budget | Each request allows 50 calls / 20 minutes by default (popup, Advanced, Per-request budget raises the ceiling) |
| `error_page` | The page returned an HTTP error; the agent should stop and tell you |
| `error_page` or the `browser_error_page` warning on the approved site | The browser shows its own error page: the server answered with an HTTP error and no page, or could not be reached. The tab stays approved; once the site is back the agent can reload it (`nav: "reload"`) or open another approved URL |

## Tests and development

| Symptom | Cause and fix |
|---|---|
| Tests kill your terminal / out-of-memory | Run browser-backed tests one file at a time inside a memory cap: [CONTRIBUTING.md](../../CONTRIBUTING.md#running-the-tests) |
| Browser tests cannot find Chromium | Set `CHROMIUM_PATH` to a Chromium/Chrome binary |
| Observe-speed or PNG tests fail only under load | Load, not a regression: rerun that file alone |
| A daemon from an old run interferes | `node src/cli.js daemon stop`; tests use their own `FAI_HOME` and port |

## Still stuck

Collect `node src/cli.js daemon status`, the last log lines and the exact `next.text` the agent saw (all free of secrets), then open a **Bug
report**. For a specific website use the **Site compatibility** template. Security problems: [SECURITY.md](../../SECURITY.md).
