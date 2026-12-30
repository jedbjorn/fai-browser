# Changelog

All notable changes to FAI Browser. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
project aims to follow [Semantic Versioning](https://semver.org/) from 1.0; until then minor versions may change interfaces.

Version 0.2.0 was the first published state; the 0.3 series introduces the default agent driver and signed Firefox add-on.

## 0.16.0 (2026-12-30)

Input that looks more like Firefox's own. A test page that compares what FAI sends with a recording of native Firefox 162 had eleven known differences; all eleven are closed. Approval rules are unchanged from 0.15.1.

### Changed

- **Reveal scrolls with wheel input.** Reveal and Scroll send an accelerating wheel sequence with a settling tail, as a mouse wheel or trackpad does, rather than jumping the page with no wheel events. This reaches into scrolling panels and frames, respects sticky toolbars and scroll padding, and still falls back to a direct jump when a page ignores wheel input or the target is very far away.
- **Pointer events arrive in Firefox's order.** Moving onto an element sends the pointer events before the mouse events, and enter and leave events stay inside a shadow root as they do natively.
- **Keys do what the key does.** Enter in a single-line field sends the line-break `beforeinput` before the form submits. Tab moves focus before the key is released. Arrow keys, Home and End move the caret in inputs, text areas and editable text.
- **A page that refuses typed text is respected.** When a page cancels `beforeinput`, the text is not forced in; the fill reports that the value was not kept. A page that filters character by character (a number field, a masked input) gets the text one character at a time. Fallback fills send `InputEvent`, not a plain `Event`.
- **The Test-site hook leaves no named marker.** `window.__faiDevHook` is gone, and the wrapped functions keep their native name, length and property descriptor. The wrappers themselves remain visible in Test-site mode, which only runs on sites you grant for testing.

### Still visible to a page

- Input arriving in a hidden tab. Keep the task tab visible to avoid it.
- `isTrusted: false` on every event and no user activation, as before.
- For the arrow keys: an extra `select` event on some caret moves, and the caret's side at the end of a wrapped line can differ from native.

### Verification

- Tested: the comparison page reports no open difference; pointer, scroll, keyboard, fill, approval and worker tests (1,096 pass, 0 fail); real Firefox 162.0.1 smoke (20 checks), approval, panel and file-save tests; the purchase and routine-form page cases from 0.15.1 give the same answers.
- Not tested: the comparison page in a normal user-approved Firefox window (`npm run detect:firefox`), and other Firefox versions or platforms than Linux.

## 0.15.1 (2026-12-29)

A fix release for three approval faults in 0.14.0 and 0.15.0. Update from either.

### Security

- **Purchases on forms that looked ordinary ran without Approve once (0.14.0 and 0.15.0).** On a checkout page, a form that contained a newsletter checkbox, or whose name contained "contact" (for example `checkout-contact`), was treated as a newsletter or contact form. Its Confirm or Continue button then ran at Act with no purchase approval, even when the form held a card-number field. 0.13.0 asked in all of these cases, and 0.15.1 asks again, for a click and for Enter in a field. A form now counts as ordinary only when it has no purchase signal of its own, holds no embedded frame, and is a plain newsletter or contact form in the page footer or a search or filter form. Any other form follows the purchase page's usual rule, as in 0.13.0: Continue, Confirm and similar labels ask, and so does any button inside a checkout region, while a coupon, address, gift-message or billing-settings form with its own Apply or Save button runs without a purchase approval. A button's own label is never lowered: Subscribe asks as before. A checkout form that merely contains a search field, such as an address finder, no longer counts as a search form either; that gap was older than 0.14.0. At `interactive` and below nothing ran in any of these cases.
- **The panel strip offered Approve once beside a cut-off label (0.15.0).** In a narrow panel a long control label was shortened with an ellipsis while Approve once stayed live. The strip now offers Approve once, Use, Act or Resume only when every part of its line is shown in full, and Review otherwise. So that an ordinary request still fits, the line shows the agent's program name (for example Claude Code); the full name with its folder is in the hover text and in Review. Accepting a Test-site dialog always goes to Review.
- **Page: Use or Act could change access to sites the composer did not name (0.15.0).** When a chat's request already covered more than one site, sending with Page: Act raised all of them while the composer showed only the current page. Nothing is raised or sent now: the composer keeps the draft, says the request covers more sites and offers Review. The FAI service refuses this too, whatever the panel does. A request that is still waiting for approval on another site does not block a send: the page beside the chat gets a fresh request, as before.

### Fixed

- **Chat history no longer shows a turn as finished without its answer.** The service read the stored messages and only then checked whether a turn was running, so a turn that ended in between was reported as not running with its last answer missing until the next read. It now checks first.

### Verification

- The purchase cases were run against the published 0.13.0 and 0.15.0 page scripts and against this release: every case 0.13.0 held is held again; Add to cart, footer newsletter and contact forms, search forms on a checkout page, an order-history search and a shop's contact form run as before (24 page cases). Fifteen routine actions on checkout, cart, billing, order and pricing pages (coupon, address, gift message, settings, filters) behave exactly as in 0.13.0 and 0.15.0.
- Not covered by a test: one Subscribe approval followed from the FAI service through the browser in a single run. The page script and the extension worker are each tested for it.

## 0.15.0 (2026-12-29)

### Added

- **Files from the browser.** At Act, a click that starts a download or an export returns a receipt to the agent: the file's name, size, type and its path on your machine. Receipts need Firefox's optional Downloads permission: FAI asks for it once, on a toolbar Act click for a site it already has access to, and the popup's Advanced section has "Download receipts: Allow" at any time. Declining keeps Act working; FAI then says a download may have started and that it cannot see it. A download FAI cannot attribute to the agent's own act gets no path. Nothing below Act can cause a save.
- **Save this page as PDF.** At Act the agent is offered "Save this page as PDF". In any Firefox it opens the system's save dialog once. In the FAI profile it saves with no dialog to `Downloads/FAI Browser`, and a site's own Print button does the same, so "print this" and "export as PDF" work unattended. In that profile Print saves a PDF instead of opening the print dialog, from the launch after FAI has first paired with it; `launch --no-silent-print` keeps the dialog and `--silent-print` turns it back on. A page that prints by itself is saved for you and listed, and no agent is given its path.
- **Saves are listed.** The toolbar popup and the panel show each save as one line (name and size). The list holds no paths.
- **A status strip at the top of the panel.** One or two lines, always in the same place: what the tab beside the panel is doing and the actions that fit. A waiting request shows Use, Act and Deny; a running task shows Pause and Stop; a paused one shows why, with Resume; a single approval shows what it approves with Approve once and Deny. Anything that does not fit in full (several actions, added sites, a request for several sites) shows Review, which opens the full card. Firefox lets the panel ask for site access from a click, so Use and Act grant directly.
- **Share the page as you send.** Beside Send: Page: Off, Use or Act, Off by default and back to Off after every send. Sending with Use or Act shares the tab beside the panel with that chat's agent in the same click. The same control sits under Open agents for terminal sessions, with a lasting Queued, Sent, Joined line, and "Not sent: paste this line" when a wake cannot be delivered.
- **FAI chats on OpenCode 2.** The OpenCode provider starts, streams, resumes and cancels turns on OpenCode 2. Models and their variants come from what OpenCode reports at run time. FAI starts a private OpenCode server for each turn (loopback, random password) and stops it and its children on finish, cancel, timeout and shutdown; your own OpenCode service is never touched.
- **A native baseline for the detection fixture.** 1,347 trusted events captured from Firefox 162.0.1 with native-level input. The fixture now checks per-target and per-key sequences, hover, named keys, point clicks, frames, shadow roots, cancelled edits and non-enumerable page-world markers against it.

### Changed

- **FAI chats need OpenCode 2 or later.** With OpenCode 1.x the OpenCode chat provider is shown as unavailable with that sentence. Wakes still work on OpenCode 1.19 and later.
- **The panel opens where you left it.** The last conversation and its scroll position are restored.
- **A page that opens the print dialog returns at once.** The agent gets a `print_dialog` result saying what happened instead of waiting for a time budget, and a tab showing a PDF says so.
- **Detection reports separate known gaps from inherent limits.** Eleven differences from native input that a page could observe are now listed as named findings (among them Reveal's scroll jump, arrow keys that do not move the caret, and Enter without a `beforeinput`), apart from the limits no content script can remove (`isTrusted`, user activation).

### Fixed

- A message sent to an open agent with the page shared is no longer cut at 500 characters without notice: line breaks become spaces, and a longer message is refused with a reason before anything is sent.
- "Queued" is no longer shown for an invite whose wake failed or cannot be sent.
- OpenCode's structured errors are reported as plain notices in the chat.

### Verification

- Browserless suites on Linux, Windows and macOS, and the real-Firefox job (Firefox 162.0.1), in CI for every pull request.
- Real Firefox 162.0.1 on Linux, disposable profiles: an attachment download with a receipt whose file matches byte for byte; a site Print button and the offered PDF action each producing a valid PDF with no dialog; two saves back to back; a page-initiated print saved without an agent receipt; a declined Downloads permission leaving Act working; Use from the panel strip sharing a tab; an observation and a screenshot taken with the panel open containing only the page.
- OpenCode 2.6.3 with isolated configuration: a turn, a resume, and a cancel with the server stopped from responding, leaving no process behind.
- Not run: PDF saving and the Downloads folder on Windows and macOS (written portably, verified on Linux only); OpenCode 2 chats on Windows and macOS with a real install.

## 0.14.0 (2026-12-29)

### Added

- **Effort settings for FAI chats.** Each model's reasoning levels are read from the program that runs it: Codex's catalogue, Claude Code's control initialization and OpenCode 1.x's verbose model list. FAI embeds no model or effort lists. Settings offers a default per provider and the chat header offers a choice for the next message; both stay hidden when the program reports no levels. A choice the program no longer offers falls back to the program's default with a notice. No model discovery runs while a message is being sent.
- **pi as a host FAI can install into and wake.** `install --host pi` installs a managed pi extension loader and the shared skill, in project or user scope (`PI_CODING_AGENT_DIR` honoured). pi 1.2.0 and later gets FAI's tools, the server instructions on its first prompt, and its own authenticated session socket, so Use, Act, Resume and approval wake it. Automatic pi wakes work on Linux and macOS; Windows keeps the copy line. pi is not a chat provider.
- **Ask for the tab the user is on.** `fai_browser_open {currentTab: true, reason, task}` asks for the page the user already has open. A small request window names the agent and shows the tab's site and title with Use, Act and Deny; the toolbar popup shows the same card. Use or Act shares that tab in place. The agent learns nothing about the tab before the click, and a tab that cannot be shared gives one fixed answer whatever the reason. Firefox only.
- **OpenCode 2 wakes.** FAI's OpenCode plugin now loads in OpenCode 2.x as well as 1.19 and later, so approving or resuming a request wakes an OpenCode 2 session. OpenCode 2 names the calling session in the MCP call's `_meta`, which FAI accepts only on the plugin's own channel. FAI chats still need OpenCode 1.x.
- **Firefox in CI and before signing.** A hosted job checks the pinned Firefox 162.0.1 archive's SHA-512, then runs the headless smoke and the real-Firefox approval and chat-panel tests in temporary homes and profiles. The release workflow waits for it. A missing Firefox fails the job instead of skipping the tests.
- **A check before every push.** `npm run test:prepush` runs the browserless suite and a whole-checkout secret scan against a reviewed baseline of per-file counts. New or growing counts fail; `--update-baseline` records reviewed changes.
- **Retries for runner shortages.** A CI run whose only failures are jobs that no hosted runner picked up is retried up to twice. Test failures are never retried.

### Changed

- **Agent registration from the FAI checkout covers every project.** `install --host claude|codex|opencode|pi` defaults to user scope when run from the FAI package folder, and Claude Code registration runs automatically. Other folders keep project scope; `--scope project` remains explicit. The command prints where the tools will be visible.
- **Setup's next steps are Firefox-first.** They offer the launcher or the signed `.xpi` on every platform. Chromium and temporary add-on loading are described as development-only.

### Fixed

- **Toolbar invites need one click.** Clicking Use or Act on a site FAI has no access to holds that choice while Firefox asks for the site. Allowing it creates the invite once, whether or not the popup is still open. The held choice is dropped on Deny, after 45 seconds, when a newer click replaces it, when the tab leaves the site, and when another FAI window asks for the same site.
- **Invite progress is honest.** The popup and badge tell a sent wake from an agent that has joined, and bring the copy line forward after about 10 seconds without a join. The popup keeps focus and typed text while the agent list refreshes.
- **Request windows say what is being approved.** The request modal names the level asked for and every site on a multi-site request. The matching button says **asked for** without taking focus or selecting anything. A failed attempt returns focus to the button pressed.
- **Quiet pages need one observation.** Automatic cookie and newsletter handling skips its extra page reads when the first read finds nothing to handle, including in approved frames. A quiet observe uses one call and one full read instead of three of each.
- **Key presses pass the same checks as clicks.** One resolver decides which control Enter would submit, following the HTML rules, and one check runs immediately before any click, Space or Enter acts. A purchase or sign-in control is caught whichever way it is activated, including Enter in a checkout form with no submit button. Enter still clicks the form's default button, as a browser does. Newsletter, contact, search and filter forms on checkout pages behave as before.
- **Fill read-backs reach the agent.** `kept`, `empty` and `corrected` survive the worker and bridge, including for secret fills; a field that reverted is reported as `fill_not_kept`.
- **Redaction catches more token formats and masks fewer words.** Slack app, GitLab, Vault, Databricks, Notion, Cloudflare, Azure storage, Telegram, Discord and Twilio formats are redacted without context. Descriptive identifiers that only share a token's prefix stay readable.
- **The service survives bad connections.** A malformed or half-open WebSocket upgrade closes its own connection without stopping the service or holding its shutdown. The MCP server reconnects once for a refused status, open or observe, re-registers its session after a service restart, and never replays an action.
- **First launch confirms the right browser.** The launcher waits for the new FAI profile to connect, confirming about two seconds after a single new profile appears. An everyday Firefox that was already connected no longer produces a false "Paired".
- **Unattended installs run setup.** `install.sh --yes` runs setup without a terminal, including through a pipe, and exits 2 when setup is due but cannot run.
- **Recovery commands work from a clone.** MCP, guide and launcher hints use the command on `PATH` when present, otherwise `node` with the quoted checkout path.
- **Claude Code registration on Windows.** npm's `claude.cmd` is run through the command shell found from `ComSpec` or `SystemRoot`, so a restricted `PATH` no longer breaks registration.
- **Effort discovery cleans up.** Model discovery stops with the service, a valid choice survives a capability refresh, and discovery output split across UTF-8 chunk boundaries decodes correctly.
- **pi's first prompt and wake reporting.** The first prompt of a pi session always carries FAI's instructions, and input pi has accepted but not yet started is shown as sent rather than failed.
- **The secret scan runs through a symlinked path.** On macOS the temporary directory is an alias, which had made the scan exit successfully without scanning.
- **Release tooling is pinned.** Firefox lint and signing use a separately locked `web-ext`; signing installs nothing, and the release job installs dependencies with scripts disabled.

### Verification

- Real Firefox 162.0.1 on Linux in disposable profiles: the toolbar invite with Firefox's own site-access prompt (Allow, Allow after closing the popup, Deny); the current-tab request (Use, Deny, Close on a tab that cannot be shared, closing the window, Release after a pause); the headless smoke with the detection fixture.
- Real pi 1.4.0 in RPC mode with its built-in faux model and isolated directories: installed-loader discovery, a direct tool call, prompt instructions, and idle and busy wakes through FAI's invite path.
- Effort discovery against the installed Codex, Claude Code and OpenCode 1.x programs with isolated configuration.
- Hosted CI on Linux (Node 22 and 24), Windows and macOS, including the installer jobs.
- Not verified: Firefox on Windows and macOS for the new invite and current-tab flows; OpenCode Desktop's live wake; pi wakes on Windows (unsupported).

## 0.13.0 (2026-11-23)

### Added

- **Version and Check for updates in the popup.** The toolbar popup's **Advanced** section ends with **Version**: the add-on's version (and the FAI service's, when the two differ) and a **Check for updates** button. It asks the FAI service to check GitHub for a newer release now (a check younger than a minute, or a rate limit, is reused) and says what it found: up to date, a newer release (installed from the **Update** card at the top of the popup, as before), or why the check failed, with when it last checked. It installs nothing. The button is off while the popup is not connected to the FAI service or an update installs.

### Verification

- Headless popup tests for the new section (the version line, one `update_check` per click, the result, a found release showing the Update card, a refused check) and the worker's update view. Not checked live in Firefox; the button uses the existing `update_check` path from the popup to the service.

## 0.12.1 (2026-11-23)

### Fixed

- **Typing keeps its rhythm to the end of the value.** A fill typed the first second's worth of characters (about five) and inserted the rest at once. The typing budget is now 6 s and up to 80 characters: a value of up to about 50 characters is typed whole (30 characters take about 3.3 s). Longer text is typed for about 6 s, then the rest is inserted in one step, so a fill stays well inside the 30 s command limit.
- **A panel or menu opened over the page is offered first.** A form or menu the page shows in a plain positioned element (no dialog or menu role), such as Gmail's search options and filter form, lost its controls when the page behind it had more than 100: the covered ones filled the list. Controls the panel covers now give way, and the panel's controls are listed first as floating choices. A fixed header or footer bar is not treated as a panel.
- **Dropdowns built from a `listbox` button.** A button with `role="listbox"`, `aria-haspopup` and `aria-expanded` (Closure-style selects) is offered as one dropdown control named by its current choice; its opened list offers each option.
- **Checkboxes and radio buttons the page hides behind a label.** An input shrunk to a pixel or parked off screen is offered through its visible label, with its checked state, and a click presses the label.
- **Menu items that highlight under the pointer take the click.** An item that paints its background only on hover was refused as "The control is moving". The check now compares the control's own box, so a control that really shifts is still refused.

### Verification

- Live in Firefox on Linux with a pre-release build of the add-on loaded by hand, on Gmail: the search options fields and selects, every checkbox and dropdown of the filter form, a label chosen from **Choose label…** and the **New label…** dialog. Nothing was saved. The signed 0.12.1 add-on was not checked live; Windows and macOS run the same add-on code.
- **Known limits.** After a click, the returned page can be read before the site has reacted (it reports `unchanged` or the next act reports `stale`); observe again. In Gmail's **New label** dialog the **Nest label under** checkbox is not offered.

## 0.12.0 (2026-11-17)

### Changed

- **Firefox only.** FAI Browser supports Firefox only from this release. Chrome, Brave, Edge and the other Chromium browsers are no longer supported; the unpacked Chromium extension stays in the repository, unmaintained, until its code is removed.
- **The add-on asks for the `tabs` permission.** Firefox shows "Access browser tabs" and holds the update until you accept it. FAI needs it to invite the tab beside the chat panel on any visit. Nothing about a tab (its site, address or title) reaches the agent before you choose **Use** or **Act**. After that, when an approved task tab or a tab its page opened goes to a site the request does not list, the agent is told that site's origin (`leftOrigin`, `childOrigin`), never the path or query.
- **An approved tab that moves to another site stays armed.** **Use** then refuses with `MOVED_AWAY` and says why; bring the tab back to the site and **Use** approves it.
- **Combined approvals: one window per tab.** Everything an agent waits on for one task tab, its ask for more (a higher level, more sites) and every action waiting for Approve once there, is asked in one approval window: each item on its own line with a tag (`LEVEL`, `SITES`, `DELETE`, `SUBMIT`, `PURCHASE`, `CREDENTIAL`, `COMMITS`, `SECRET`, `UPLOAD`, `DIALOG`; the costly ones in the warning colour; page text quoted and marked), a headline such as `Act on shop.example and click "Delete account"?`, and one **Approve** and one **Deny** (`Approve covers all <n> items, once each. Deny refuses all <n>.`). Approve applies each item once, every action with its own single-use, bound approval; Deny refuses them all. A list that changed while you read refuses the click and says so. A single item keeps today's window, buttons and wakes. Before, the same situation opened two windows that stacked, listed the action twice and took two answers that could contradict each other.
- **Approvals are always popups.** The approval window and the request window always open as their own windows; the request window no longer tries the toolbar popup first. Only one approval window is on screen per browser: another tab's waits and opens after it (`1 more approval waits on another tab.`).
- **The agent is paused while you decide.** While its approval window is open, the agent's other FAI calls (observe, act, open, wait, evidence) do nothing and return a receipt, code `approval_open` (`next.kind: end_turn`): `Paused: the user has an approval open (tab request <requestId>). Nothing ran. End your turn now; the user's answer wakes you.` An open asking for more on the same request joins the window first. Status, guide, release and `fai_browser_wait` on a request with `maxMs: 0` (which returns its current state at once) keep working. Over HTTP the receipt is a 409 `approval_open` error; the SDK's `FaiClientError` carries its `requestId` and `next`. `approval_pending` now tells the agent to end its turn instead of repeating the act.
- **Closing the approval window is not an answer.** The approval stays pending with the `!` badge and the popup card, whose new **Show approval window** brings it back; it comes back by itself, once and focused, when an item joins or the agent's next call is paused (a repeat act, observe, wait or open). Otherwise it expires. An approval expires 5 minutes after its newest item, 10 minutes at most.
- **Ask texts name the approval window.** When the agent asks for a higher level or more sites, `ask_pending`, a `refused_action` with `needs.level` (its `needs.message` and `next.text`), an `approval_pending` that offers the level, the guide's `levels` topic and the skill now say the user approves it in the FAI Browser approval window (on a paused task, the **agent asks for more** card), not "click Act". The first request, a paused task and a tab change are still answered with **Use** or **Act** in the request window.
- **One FAI tab group per window.** Every tab FAI holds in a browser window sits in one grey group, titled `FAI ?` while anything in it waits for you, `FAI ⏸` while paused, else `FAI`. FAI finds its group only by the id it recorded, never by title: groups you made, even one titled `FAI`, are never used, and a tab already in your own group stays there.

### Added

- **The chat panel.** Click the FAI Browser toolbar button, then **Chat**: a panel in Firefox's sidebar, on Windows, macOS and Linux. Under **Open agents**, read and type to a Claude Code, Codex or OpenCode session you already run, on the same channel FAI uses to wake it (Sending…, Sent, or Not delivered with Retry). Messages only, no tool calls; **Browsing…** while the agent works. Light, dark or system appearance.
- **FAI chats: start an agent from the browser.** Type in the panel and a coding program already installed and signed in on this computer (Codex, Claude Code or OpenCode) answers. It works in the browser only through FAI: no shell, no file writes, and it reads only the files you attach (up to 10 a message, 25 MB each). Codex is the one exception: some of its built-in tools cannot be switched off, and on Windows its image viewer can read any image your account can read. The agent can join the tab beside the chat only after you click **Use** or **Act**. Default provider and a model per provider in Settings; chats are kept in `FAI-Local-Chats` (setup creates it, uninstall leaves it) and reopen from **Chats**. **Stop** ends a turn; a turn stops after 30 minutes; up to three chats run at once. Wakes (an invite, an Approve) arrive in a FAI chat as turns.
- **Start a new chat.** A failed FAI chat turn offers **Start a new chat**: same provider and model, your message ready to send again (attachments are not carried over).
- **Four new wakes.** One wake per answered or expired combined approval, ids and fixed words only: `bundle_approved` (with each approved act to run), `bundle_denied` and `bundle_expired`. A declined ask for more now wakes with its own `ask_declined` text instead of the approved text. An approval of one item keeps its own wake when answered and wakes `bundle_expired` when it expires. None is sent while the call that asked still waits for the answer. All four reach Claude Code, Codex, OpenCode (the plugin's matcher accepts them) and FAI chats, where one approval is one turn.

### Fixed

- **Windows: attachment names like `con .txt`** (a device name followed by spaces) are renamed like other reserved names; before, Codex hung on them until Stop.
- **A closed approval window comes back** (flag #18): it was not reopened until the entry expired. Now the agent's next paused call brings it back.

### Verification

- **Chat panel and FAI chats, live.** macOS (`mac-test`): all three providers (Claude Code, Codex, OpenCode), open agents and FAI chats. Windows 10: setup with `install.ps1`, pairing, FAI chat process launch, chat folders and Stop, message delivery on the Windows channels to the Claude Code, Codex and OpenCode command lines (Claude also while busy), tool confinement, `AGENTS.md` loading and the tab invite with the `tabs` permission. Not run live on Windows (the shared code passed on macOS and in Windows CI): the Claude desktop Code tab and ChatGPT's Codex mode for chat, reading an attached file with Claude and OpenCode, and Stop for Claude and OpenCode. Not re-run on macOS after the last fixes (shared code). **Linux: not yet verified** (the maintainer checks it after release).
- **Combined approvals and one FAI group, live on Windows 10** with Claude on Sonnet in the desktop Code tab: one window for a two-item approval with its labels, the paused receipt, a closed window coming back on the agent's next call, Approve (one wake, the delete ran once), Deny (one wake, the agent stopped), expiry (one `bundle_expired` wake), and one FAI group titled `FAI ?` then `FAI`. The exact level-plus-delete window (`Act on <site> and click "Delete account"?`) was checked in Firefox 160 with the real service on Linux. macOS and Linux run the same add-on and service code.
- **Known limits.** On Windows, Codex's image viewer can read any image your account can read. If an `opencode.jsonc` already exists, setup does not register OpenCode by itself; it prints the snippet and plugin step to add by hand. In Firefox, the site-access prompt after **Use** in the toolbar popup can open under the popup ([troubleshooting](docs/guide/troubleshooting.md)).
- All live runs used a pre-release build of the add-on loaded by hand; the signed 0.12.0 add-on was not checked live.

## 0.11.0 (2026-11-16)

### Changed

- **Enter declares commits.** Every act that presses Enter (`submit: true`, `key: "Enter"`, a `press Enter in` action) now needs a `commits` boolean on every surface (MCP `fai_browser_act`, `POST /v1/act`, CLI `act --commits true|false`, SDK). Without it the act is refused before anything runs, with a message that says how to resend. `commits: false` runs under the same gate as before and warns `enter_non_committing`; `commits: true` asks the user once (Approve once, approval kind `enter_commit`, always asked whatever the settings; a Test site runs it without asking, `why: commits:declared`) and never lets an Enter run that the level refuses.

### Added

- **An approval wakes the agent.** When you click Approve once or Deny after the agent's act stopped waiting (`approval_pending`), the agent's own session is woken with a new turn: `action_approved` tells it to repeat that act, `action_denied` tells it to stop and tell you. Ids only, no page text. One wake per approval, only for the session and browser that asked, within 5 minutes; an approval given this way stays usable for 5 minutes from the click. Works on every wake channel (Claude Code, Codex, OpenCode).
- **Approval window over the driven tab.** An action that needs Approve once or Deny always opens its own window at the top right of the browser window that holds the agent's tab, also when that window is in front. It no longer opens only the toolbar popup, which closed at the first click elsewhere and left nothing on screen, so an agent waiting for you was easy to miss. The badge and the popup's card still answer too. The card names the action (`Click "Place order" on shop.example?`). Moving to another page on the same approved site keeps it open with a line saying the page changed.
- **Windows wake channels and desktop setup.** Claude Code CLI and the desktop Code tab use a bound named pipe; Codex CLI and Codex in ChatGPT use a real queue-capable `codex.exe` (the standalone CLI is required even for the app); OpenCode CLI/Desktop 1.19 to 1.x use FAI's authenticated named pipe plugin. Setup detects desktop installs without standalone commands on PATH, names successful registrations and asks you to restart. Existing OpenCode JSONC is preserved with a manual config/plugin step. Ordinary Claude and ChatGPT chat and OpenCode 2.x are excluded. Status and the popup show fixed wake reasons with setup fixes.

### Fixed

- **OpenCode Desktop binding on every OS.** The plugin exports `FAI_OPENCODE_PID`, so a Desktop sidecar without `OPENCODE_PID` binds to its own MCP child. Windows wake tests now run without channel skips; POSIX-only test skips remain where required.
- **Windows archive setup retry.** Task guides install from flattened archives, including recovery from FAI's own partial old install, while preserving foreign files and symlinks.

### Verification

- **Windows 10 live wakes.** Claude's Code tab and ChatGPT's Codex mode each took a new turn on their own for an invite, an Approve and a Resume. The OpenCode CLI 1.19.5 passed the same three wakes through FAI's plugin. OpenCode Desktop 1.19.5 is unverified: its provider refuses free models on that version, so it cannot take a turn. OpenCode 2.x is unsupported. Windows 11 is not yet checked.
- **Approval flow live wakes** (late Approve once and Deny). Windows 10: Claude's Code tab, ChatGPT's Codex mode and the OpenCode CLI each took a new turn and ran the approved action, and stopped after Deny. macOS: Claude Code passed both. Linux: all three hosts accepted by the maintainer on the workstation; their late approve and deny wakes were not captured in the logs. Live wakes not yet verified: OpenCode's plugin wake on Linux and on macOS, and Codex's queue wake on macOS (the wake logic is shared and passed on Windows). All seats ran a pre-release build of the add-on; the signed 0.11.0 add-on was not checked live.

## 0.10.0 (2026-11-15)

### Changed

- **Two direct approvals: Use and Act.** Use permits reading and navigation in one task tab; Act permits guarded actions and up to eight task tabs. Request cards, modals, invites and resumes no longer need level dropdowns or a separate tab-access preference. Existing grants do not silently gain permissions; legacy API modes remain supported as explicit call limits. Testing remains an explicit option for listed test origins.
- **Reveal links before clicking.** Scrollable offscreen targets are offered as Reveal actions that return a fresh observation. Clicks require a shown, reachable target, including its containing frames; covered and hidden links no longer fall back to synthetic activation or alternate URL actions.
- **Paced link clicks.** Explicit link clicks use bounded movement based on distance and target size, with the same plan for synthetic and trusted input. Worker timers preserve pacing in minimized task windows; typing and wheel timing keep their existing profiles.

### Added

- **Necessary-only cookies and newsletter dismissal.** New Use/Act approvals disclose bounded automatic handling: select an unambiguous reject/necessary-only choice or close an unsolicited newsletter modal. Actions use paced, visible controls; unclear choices return to the agent with receipts. Legacy approvals gain no automatic authority.

### Fixed

- **Downloads keep multiple-tab tasks running.** A pending child URL is no longer adopted before it commits a document. If a download closes that empty tab and the approved task tab is active again, queued commands continue there without a spurious Resume. Single-tab approvals and switches to personal tabs still pause.

## 0.9.0 (2026-11-12)

### Added

- **Windows, one command, Firefox only.** `irm https://raw.githubusercontent.com/jedbjorn/fai-browser/main/scripts/install.ps1 | iex` installs, per user and without administrator rights or Developer mode, a private Node.js (nodejs.org LTS, checksum checked), the latest release, a **FAI Browser** Start menu entry and the `fai-browser` command, then runs setup with `--yes --download-firefox`: pairing, the service, the coding agents it finds, and official Firefox (Mozilla's, downloaded, when none is installed) with the FAI profile and the signed add-on, paired. Running it again updates, also while FAI Browser is open (each release goes into its own folder; an older one is removed once nothing runs from it). `%LOCALAPPDATA%\fai-browser\uninstall.ps1` removes it all. Chromium-family browsers are not supported on Windows; setup there sets up Firefox only.
- **`fai-browser uninstall --host claude|codex|opencode|all`** undoes a user-scope registration: Claude Code's entry (`claude mcp remove`), FAI's managed Codex block, the OpenCode entry and plugin, and the skill copies carrying FAI's marker. Entries FAI did not write are left alone and listed.
- **Setup flags:** `--download-firefox` (with no usable Firefox, the profile offer downloads Mozilla's), and `--yes` now also runs without a terminal.
- **An installer for a Mac without git or Node (#47).** `scripts/install.sh` (macOS on Apple silicon and Intel; POSIX `sh`) says what is present and missing, installs a missing git or Node 22+ only after a yes (Apple's Command Line Tools for git; Homebrew when it is already there, else the nodejs.org `.pkg` checked against its `SHASUMS256.txt` and Apple's signature check for the Node.js Foundation's Developer ID Installer), clones the latest release tag into `~/fai-browser` (or reuses a clone there) and runs setup. `--check` changes nothing, `--yes` is unattended; it refuses root, never installs Homebrew, never pipes a download into a shell and never reads the pairing secret. Running it again reuses the checkout. On Linux it installs no git or Node (it prints the package command); with both present it clones and runs setup there too. The git and Node install steps themselves have not been exercised in CI yet (the runners already have both). See docs/REFERENCE.md "Bootstrap installers".
- **CI on macOS and Windows.** The browserless suite runs on GitHub's `macos-latest` and `windows-latest` runners (on Windows with stated skips in `test/helpers/platform.js` for wakes, tests that plan for Linux or macOS from POSIX path strings, POSIX process groups and `#!/bin/sh` fakes), and the macOS installer runs there for real: check-only, a fresh clone of the latest release, a rerun, and the full setup of the checkout through the installer against a private `FAI_HOME`. `npm run test:browserless` passes node's `--test-*` options through.

### Fixed

- **Windows: the FAI service the pairing helper starts keeps running.** Firefox runs a native messaging host in a job object that it kills when the host exits; a service the host had started died with it, so the add-on paired only while something else had started the service. On Windows the service is now started through WMI (`Win32_Process.Create`), outside the caller's job and without its handles, so it also no longer holds an agent's or the MCP server's pipes open (a command that started it could hang until the service exited). The start helper uses no PowerShell module (a module load can take half a minute in a sparse environment), a service that exits with an error is reported as `port_in_use` at once, as before, and its output is in `logs/daemon-start.log`. The start timeout there is 15 s.
- **Windows: a second launch no longer starts a second Firefox on the FAI profile.** The launcher checks the profile's `parent.lock` and, from the Start menu, says FAI Browser is already open. A launch failure from the Start menu shows a message box.
- **Codex: FAI's own managed block is updated without `--force`** when the node or checkout path changed (it used to refuse as if someone else had written it).
- **macOS: tests that compared temporary paths** now resolve them (macOS's temporary directory is a symlink, `/var` to `/private/var`), and the launcher saves its settings for the platform it plans for (`homePaths` takes the platform).
- **LF in every checkout** (`.gitattributes`): Git for Windows checks out CRLF by default, which put the installed skill's version marker above its frontmatter; the marker is also placed after a CRLF frontmatter now.
- **Windows code paths (covered by browserless tests on the Windows runner):** the auto-started service gets no console window (`windowsHide`); the updater runs `npm ci` through npm's `npm-cli.js` (Node refuses `npm.cmd` without a shell since CVE-2024-27980) and recognises its checkout under a short 8.3 path; registering with an npm-installed `claude.cmd` goes through cmd.exe with quoted plain `claude mcp add` arguments, and the printed command for a Windows terminal is plain `claude mcp add` lines; `native-host.bat` keeps a `%` in a path; browser profiles honour `%LOCALAPPDATA%` and `%APPDATA%`.

## 0.8.0 (2026-11-11)

### Fixed

- **Supplied values stay with the request.** Values, `policy` and `allowedUrls` an open or observe passes attach to the request also while it is pending or paused (an open whose approval wait ran out used to drop them), and a pending request's successor (an ask on a request still waiting for approval) takes them over with its last task and seen addresses, so a raise or an added origin never needs them passed again; terms an open attaches after another open's ask replaced the request reach the successor too. The result of such an ask starts with one trusted line, `requestId <new> replaces <old> ... Use <new> from now on.`; an open that names an ended request says it made a new one and that nothing carried over. An ask on an approved request keeps its id, as documented.
- **Each supplied value goes into its own field.** A form with several fields and several supplied values offered every value in every field (`fill textbox "Name" with supplied email`), so a capped listing could show only the first field's fills. A value is now offered in every field it fits (its label or placeholder, or the field's own name, id, autocomplete or type, the visible words counting as much as the attributes), and a value that fits none in the fields nothing else fits. Text fields that share a label are told apart by their placeholder, name, id or type. A form field the page marks as not meant for people is reported but never offered.
- **A fills batch takes supplied fills.** `fills: [{actionId}]` runs a `fill ... with supplied <name>` action without text (or with exactly that value); other text for it is refused before anything runs, naming the field's `(act with text)` action to use instead. Before, the whole batch was refused with "is not a fill the host types".
- **A result line that shows a moment after the act verifies it.** When an act's expectation that waits for text, a title or a URL does not hold on the settled page, the page is read again for up to 2.5 s and the act passes on the first read it holds on (`verification.seenAfterMs`, `verdict.why` `expect:late`), so "sending…" followed by "sent" counts. `textAbsent` and `changedSinceStart` are never re-read; a read on another origin ends as `cross_origin`. Nothing passes on what no read showed.
- **Wait guidance is one story.** A pending or paused relay says: end your turn when FAI wakes you; a caller that cannot (a subagent, a script) calls `fai_browser_wait`. After the session's first wait (which gives the full relay), `fai_browser_wait` still pending after its `maxMs` returns a short `next.kind: "wait"` ("Still pending after 45 s ... call fai_browser_wait with requestId ... again (that is waiting, not a repeated call)") instead of the full approval relay each time.
- **A link is judged on every name a person could read as its name**, not only its displayed label: its label, ARIA names, rendered and full text, generated content, the text as seen (what a person cannot see left out, also text covered by another element), visual order and bidirectional overrides, uncut, in the page script as well as the runtime; a tooltip only when the link shows no words (an icon link). A destination that names signing out or a delete (`/logout`, `#/logout`, `?logout=1`, `?action=delete`) makes a link an action whatever its label, and "Log me out" / "Sign me out" read as signing out. Buttons and script links also judge generated content, what is seen and bidirectional overrides.
- **Only site access FAI added is removed.** A site the browser already allowed (by hand, or remembered) when an approval click asked for it is no longer tracked for removal: the popup's and an ask card's requests in multiple-tab mode and the toolbar icon on a multiple-tab arm now check it first, as the request window already did. Exact-origin access FAI added for a session goes as soon as the session stops, not at the next 30 s pass, and declining only an agent's ask no longer ends the request's armed tab.
- **Links a person sees are offered and named by their text** (#32). Text a web component renders inside its link (light-DOM text slotted into a shadow-root `<a>`, slot fallback text, text in a nested component's shadow root) names the link instead of `unlabelled link 1 of 2`, read like `innerText` so a component is never named more leniently than the same visible content in the light DOM (`Del<b>ete</b>` is `Delete`); pages with hundreds of shadow roots or deep component nesting no longer hide links (up to 1000 roots, 10 deep, was 64 and 4); a point on a component link's slotted text lands on the link in Chromium too.
- **`focus` finds links.** An observe's `focus` also ranks the listing and the page script's control order (the phrase first, controls holding the most terms first), or a link's host or path, so a link it names is listed even past the page script's 100-control cap; links that cap left out count in `moreActions`.
- **Long blocks are readable and marked when cut.** The page script reads a block's text up to 1500 characters (was 300): a `focus` shows the blocks holding its words whole, a `digestChars` above 1500 shows every long block whole, and any block shown shorter than the page has it ends in `…` (a banner used to end mid-word with no mark).
- **A point on a plain link works at `read-only`**, exactly as its action id would; a point on a button, a field, a script link, a `javascript:` or `data:` link or a purchase, sign-in or delete control is refused as its action id would be. A point on span-wrapped text slotted into a component's link lands on the link.
- **No approval click waits silently for the browser's site-access prompt, or approves much later (#36).** Firefox shows that prompt only in the active window and has no toolbar to anchor it to in the small request window: Approve could wait for a prompt nobody saw, nothing reached daemon.log, and the request was approved whenever the prompt was finally allowed. Every click that opens the prompt (the request modal, the toolbar icon on the task tab, the popup's Approve and Open) now waits at most 45 s: the modal says where else to approve after 5 s, the click is then given up ("nothing was approved", with where to click), and a late answer approves nothing. The modal also asks for its window's focus when it does not have it; whether that helps depends on the desktop.
- **A popup or toolbar approval keeps access to the task's own site (Firefox).** For a request with an exact origin and domain roots, approving from the popup's "Approve this tab" or the toolbar icon left only the roots' host access: the exact origin, tracked by the request window that had prepared the same request, was removed right after the approval, and the lease lost its page at the next navigation. The session now keeps the host access of every exact origin of its request while it is active or paused.
- **The toolbar icon on a task tab that is still blank or loading approves it.** The armed look (no popup, `?` badge) is applied as soon as the page opens and again on every update of the tab (Firefox clears it at the commit, while a slow page may stream for a long time), so an icon click on the blank or loading page waits for the page and approves it, instead of opening the popup that offered to open the page again. A page that never shows the site keeps its arm and says to click again once it has loaded, instead of ending the arm.

### Added

- **Read-only results count what needs `reversible`.** At `read-only`, buttons, fields and selects are still never offered, but the result carries `controls_need_reversible:<n>` (a count, no labels), and the MCP text says to ask for `reversible` at once when the task needs one.
- **`fai_browser_guide`** (#33): how FAI Browser works, for an agent on a host without the skill. `topic` is one of `index` (the default), `loop`, `finding`, `tabs`, `origins`, `levels`, `states`, `tools`, `troubleshooting` (each under 300 words); `code` explains one code from a result (status, who acts, what to do), from the outcome table the results use. No daemon or browser call, no budget, not always loaded (the server instructions name it). Also `fai-browser guide [topic] [--code CODE]` (no daemon needed) and the SDK's `guideText`, `guideCode` and `GUIDE_TOPICS`. The troubleshooting topic says what a bug report needs and where the daemon log is.
- The first page of a request carries a trusted `notice:` line: with one task tab, that a tab the page opens pauses the task (`child_tab`) and which guide topic explains it; once per MCP server, when the MCP server, daemon and extension versions differ.
- A `url` or `openTab` act to an address no page of the request showed (its pages' URLs, links and printed addresses, kept per request across Resumes, plus the request's task and reason) and `allowedUrls` does not list says so (`verdict.why` `url:unseen`): on an approved origin it runs with one sentence in `next.text`; on another origin nothing runs and the result says to find and follow the link, asking for the site only if the user gave the address. An ask for an origin no page showed says the same in its `ask_pending` message. Agents that typed guessed addresses missed a site's real ones.
- `fai_browser_status` names why a request is paused or ended (`request: req_… paused (child_tab) …`).
- **Links to other sites are listed with their destination**: `link to <origin><path> (other site): "<label>"` (origin and path only, redacted like other page text; a long or token-bearing path is not shown), never clicked at any level, so the agent can request that origin with the link's own address in `allowedUrls` instead of guessing one. Acting on it returns `cross_origin` with its own `next`: request that origin with `fai_browser_open` and tell the user an approval is coming. At most 5 are listed, one per origin, on top of the control cap, and 5 off-screen ones keep a place under the page script's cap; the `moreActions` line says how many unlisted links go to other sites.
- **Approval events in daemon.log.** Every approval surface shown (request modal, popup, approval window), every Approve, Open or icon click, and why one failed or which surface a Deny came from is one `approval` line with a reason code (`site_access_timeout`, `popup_no_outcome`, `page_not_loaded`, `moved_away`, ...), the request id and the origin only; events while disconnected are sent after the next hello. A failure the toolbar icon gets past sets the request's `approval` to `toolbar`, a declined site-access prompt to `declined` (with `approvalIssue`), and the agent's approval text follows. See docs/REFERENCE.md "Approval events".

### Changed

- **Server instructions** (#33) are correct for today: a higher level or another site is asked on the same `requestId` (they said "approve the new FAI Browser request"), pauses (`child_tab`, `tab_changed`) resume with the user's Resume, follow the page's links and use `url` only for an address the user gave or a result showed, never a guessed one, and load the skill or call `fai_browser_guide` first for anything beyond a single read; the rule covers `url`, `allowedUrls` and `origins`. 1667 to 1840 characters (379 to 414 tokens, o200k). The `url` parameter says the same; the skill loads "before any task beyond a single read".
- Refusals say their own remedy: an `openTab` or `tab` act with one task tab (turn on Multiple task tabs, then Pause and Resume), a non-http(s) or action URL and a dialog answer below Test site stop with their text instead of "FAI never purchases, deletes, sends or logs in"; any `cross_origin` says to ask for the origin on the same request; `child_tab` and `tab_changed` pauses point at the guide's tabs topic (`tab_changed` also names Tab access going back to One task tab); a history move off the approved sites says there is nothing to ask for; a level refusal asks the user to "approve Act for this task" (it said "the new request").
- An `allowedUrls` entry for exactly the page the tab is on (fragment included) is no longer offered as `open <that url>` (`nav: "reload"` reloads it).
- **More on the same request** (#30). An agent that needs a higher level or another origin asks on the request it holds: `fai_browser_open` with its `requestId` and a higher `mode` (as `needs.level` says) or the extra origin in `origins` no longer opens a new request, a new tab at the start URL and a single-tab grant. The ask (`POST /v1/requests/:id/ask`, `ask` in the request view, `wait {ask: true}`) shows as an **AGENT ASKS FOR MORE** card in the popup and approval window ("Same task and tab: add … · allow …", **Approve on the FAI tab**, **Decline**); Approve asks the browser for site access to the added origins inside the click and re-approves the same lease in place (same lease id, tabs, page and tab mode) or resumes a paused request on the same id. Nothing is granted before the click. An open the user did not answer returns `ask_pending`; a declined ask `ask_declined`. `cross_origin`, `origin_changed` and `child_tab` results name this remedy, also for invited tabs.
- An ask is approved exactly as its card showed it: the card sends the ask's id, and a changed ask is refused (`ask_changed`) with nothing granted. A pending request never grows under the user's cursor: asking more on one creates its successor, expires the shown one ("replaced by a newer request") and closes the task tab FAI opened for it. An ask card whose ask changes is marked Updated and holds its Approve for a second. A listed origin the browser gives no access to is a site-access ask (before, the ask was a no-op and the agent looped), a domain root is refused on an approved request (`ask_root`), invited tabs show the ask card, and a request card with several sites says the agent may move between them.
- A lease's other exact origins are followed when the extension holds host access to them (the observation's `reachable`): links and `url` acts there are offered and the session moves with the tab. Before, two exact origins of one request never linked to each other, so an added origin could not be reached.
- Pauses say what paused them (`tab_changed`: another tab came to the front or the task tab closed; `child_tab`; `origin_changed`; the extension restarted; the connection dropped), each resumable; "The user pressed Stop and released the tab" only for the user's Stop. A request replaced by another approval says so.
- **Typing comes in bursts.** Keys go down in groups of 3, 4 or 5 characters (drawn per group, spread across all three), now and then a lone character (about one group in 17, never two in a row, the last group included), quick and close together inside a group, with a longer, widely varied pause before the next (median about 215 ms against about 66 ms inside a group), so the cadence reads burst, pause, burst instead of an even stream with noise. Groups end at a word start, a symbol or a capital when one is within reach (never right after a word's capital), else at the drawn size, so an unbroken number still comes in 3s, 4s and 5s; the tail is balanced, so no group has 2 characters (6 characters are 3+3, 7 are 3+4 or 4+3); values of up to 4 characters have no pause. Inside a group the per-key shaping (bigrams, hands, Shift, digits) still applies, damped, with a narrow spread; slips and their corrections are never split by a pause; hesitations now take the place of a group's pause instead of adding to it (about 1% of keys). Pace typed in full is about the same (8.6-9.9 characters a second, was 8.5-9.9); under the 1 s budget a long value types about 9.5 characters before the rest is inserted (was 10), and a 16-character value is typed in full less often (about 18% of fills, was 38%). Secrets are still planned from their length alone, group sizes and pauses included, and read as bursts too (shorter holds inside a group, where nothing rolls over). Both the synthetic and the trusted-input path play the same plan.
- The per-request call budget now goes up to 10000 calls (was 500) for long sessions: the popup's Advanced, Per-request budget field, `config.json` `budget.maxCalls`, the daemon's and hub's checks of the extension's reported setting and the extension's own check all accept 1 to 10000. The default (50 calls, 20 minutes) and the time bound (4 hours) are unchanged. An older daemon drops a reported setting above 500 and applies `config.json` or the default instead, which the popup shows under the fields. Downgrading: a daemon older than this release refuses to start (and to reload) with a `config.json` `budget.maxCalls` above 500; lower it to 500 or less first.
- Removed the MCP server's unused handling of a per-call `maxCalls`/`maxMs` ask (and its `budget_capped` warning), left over from `fai_browser_run`; the docs no longer describe it.
- Task tab ids (`t0`, `t1`, ...) are accepted up to five digits (was three) by the `tab` parameter of `fai_browser_act`, the daemon and the extension, so a long session that keeps opening tabs can still switch to them.
- **Pause and Stop come first in the popup.** While an agent holds a tab, the two buttons sit right under the header, above the tab card, new requests, paused tasks and every other card (also in the approval window), inside the popup's normal size and first in tab order, so you can release a tab at a glance. Same buttons, labels and styles; with no agent connected the popup looks as before.
- The popup and the approval window now follow the session while they are open: Pause and Stop appear when a session starts (for example approved in the page's request modal) and go when it ends (released, tab closed, budget spent), instead of staying as they were when the popup opened. Keyboard focus stays where it was; focus on a Stop that goes moves to the current-tab card, which Enter and Space leave alone, so a repeated key never presses Update or Pair. The row waits until a press in the popup ends, and notes on the status line stay. The popup re-reads the session with a new read-only `state` message, never `connect`, so an open popup never reconnects or takes the connection back from another copy of the profile by itself.

### Fixed

- A tab the user opened from the task page before the request existed is never adopted when it comes to the front (it pauses the task as a tab switch); only tabs created during the session are followed as the page's children.
- With **Multiple task tabs**, a tab the page opened stopped the task as `tab_changed` when the browser named its opener only after creating it (Chromium for some tabs) or showed it before its creation event: such a tab is now followed as the page's child (#30). A child the page opens behind the working tab joins the request without taking the commands (before, the next command found the request's tab not in front: `tab_changed`). A popup window that cannot be moved or grouped still joins.
- Another request's page that FAI opens by itself opened in front of the tab a live request was working on and paused it as `tab_changed`; it now opens behind it (#30).
- A request the user denied was reported as `request_closed` ("This tab request has ended"); it is now `stopped` / `denied` with a `next` that says to ask again only if the user asks (#36).
- An older pending request of the same agent could be approved late (a request modal still waiting for the browser's site-access answer delivered its click once another approval obtained that access) and supersede the request the user had just approved (#36). Approving a request now expires the agent's older pending ones (`replaced`).
- "The user stopped and released the tab" was reported for a request that was not stopped (#31, #36): a command for a newly approved lease could reach the worker while the request modal's approval was still finishing, and was answered with the superseded session's `stopped`. The worker now waits for a lease it is binding, answers a lease it does not hold `session_inactive`, and the daemon checks every lease code against the request (a request still active is `tab_not_ready`, observe again). An approval the worker gives back (its last check of the tab failed) is `not_approved` and restores the request instead of releasing it as stopped by the user.

## 0.7.0 (2026-11-10)

### Removed

- **Breaking: the experimental Jev autopilot is gone.** Removed: the MCP tools `fai_browser_run` and `fai_browser_stop`, `npm run setup -- --driver jev` and the extension's driver toggle and key row, CLI `run`, `step` and `stop`, `POST /v1/runs`, step lists, in-call retries, slim requests and site profiles (`domains/`), and the SDK's `TypeSafeProvider`, `LocalSystemOneProvider`, `validateSteps` and `BrowserRuntime.run()`/`step()`. Your agent drives through `fai_browser_open` and `fai_browser_act` as before. A leftover `driver: "jev"` (or `provider`, `retry`, `slim`, `profiles`) in `config.json`, or a Jev key in `.env.local`, is ignored (delete the `TYPESAFE_API_KEY` line if you like).
- Also gone with it: automatic cookie-dialog rejection and nag-overlay dismissal (the agent clicks the offered reject button), the receipt's `verdict.decide`, `verdict.suggested` and `plan.split` and the `rerun`/`split` next kinds (now `observe`), and every threshold except `answerConfirm`/`answerMargin` (other names in `config.json` are ignored). The CLI `act` JSON's `verdict.oversight` no longer reports `confirm`.

### Changed

- README, docs and site describe what shipped in 0.4 to 0.6.2 (invites and wakes, several browsers, approved frames, request-modal approval); the site gains a What's new section and two FAQ entries, and the README and site a usage notice (#25, #26).

## 0.6.2 (2026-11-10)

### Added

- **Wakes for OpenCode** (1.19 to 1.x). `install --host opencode` (and setup's OpenCode registration) also installs a small FAI plugin beside the config it writes (`.opencode/plugins/fai-browser.js`, or `~/.config/opencode/plugins/fai-browser.js` with `--scope user`; `--link` symlinks it, `--force` replaces a foreign file, the updater refreshes a user-level copy). The plugin tags each FAI tool call with the calling OpenCode conversation (the root session: a subagent's task session, also nested, counts for the conversation that started it; `_faiHostSession`, removed by the MCP server before validation) and, asked over a private socket, starts a turn in that session with `client.session.promptAsync`, with the agent and model of its last user message, also in the default TUI, which has no HTTP listener. New wake capability `opencode-plugin`: Approve and Resume wake the session that made or joined the request, an invite the only session that used FAI in the last 10 minutes (with several, the copy line). The plugin answers once OpenCode accepted the prompt and reported no error before the turn started, so the popup says "Sent to OpenCode · repo" with the copy line, as for Claude Code. OpenCode is "not ready" until its first FAI call and is asked to call `fai_browser_status` once early. OpenCode 2.x and versions below 1.19 keep the copy line.

### Security

- The OpenCode plugin listens on a 0700 directory it owns (`$XDG_RUNTIME_DIR/fai-browser/`, never a symlink) on a 0600 socket named after OpenCode's pid, takes requests only with the random token it minted, prompts only sessions it saw call a FAI tool, only with one text part matching one of FAI's three wake templates exactly, and with the session's own agent and model (never OpenCode's default agent; without a stored one it refuses). The MCP server uses the channel only when OpenCode is its direct parent (socket name and `OPENCODE_PID`). The service no longer inherits the host's wake variables (`FAI_OPENCODE_WAKE_*`, `CLAUDE_CODE_MESSAGING_TOKEN`) when an MCP server starts it. Documented risks: the plugin runs with OpenCode's rights, the session id is visible in FAI tool inputs, and the token is inherited by everything OpenCode starts (bash children, other MCP servers, language servers, formatters) ([safety model](docs/guide/safety-model.md#9-invites-and-wakes)).

## 0.6.1 (2026-11-09)

### Fixed

- An older request no longer takes the Approve or Resume click meant for a new one (#13). Every click names its request, and nothing falls back to the oldest one: a start or lease message that names none (an older popup) gets the newest pending request for the tab's origin, else a paused one only on its own tab, and never resumes a paused request on another tab or while a request for its origin waits. A nameless start never picks an invited tab, a request pinned to another browser or a paused request another browser holds. The popup lists new requests first (newest first, "Waiting for your approval"), then the task in use, then at most 5 **Paused tasks** (most recently paused first) with their own label (`PAUSED TASK`), why each paused and a secondary **Resume on this tab** / **Resume in a new <host> tab**, never the primary Approve or Open look; older paused tasks join the fold below. The approval window lists new requests only (its **Open <host>** for a paused task looked exactly like the new request's) and closes when none is left.
- A paused request nobody is expected to continue is marked `stale` in its view: `newer_request` once the agent that made it (same owner session, else same client instance) asked for another tab (one denied, cancelled or expired unapproved does not count), `idle` after 5 minutes paused with no live agent session owning it (never an invited tab whose invite is open). The popup folds stale tasks under **Older paused tasks (n)** (at most 5 shown before **Show n more**; still resumable and releasable there) and leaves them out of its `Ⅱ` badge; `fai_browser_status` marks them and its `next` names this session's own for release, so an agent no longer has to release finished requests to unblock the user. A paused view also carries `pausedAt`.
- A `child_tab` pause names the origin of the tab or window the page opened (origin only, never the path or query, redacted like `leftOrigin`) when the browser shows its address: `childOrigin` in the request view and the paused result, as untrusted page text (`page opened: …`), never in `needs.message`. A window that opens on `about:blank` first is reported once its page shows. The agent can then request that origin up front.

## 0.6.0 (2026-11-09)

### Added

- **Invite agent.** On any normal web tab the toolbar popup offers **Invite an agent to this tab**: one tap invites the only live coding-agent session (or one tap on its row when there are several, newest first: host · repo · last active), at the level last chosen for invites (initially Use, which is `interactive` as elsewhere in the popup; Read, Use, Act, and Test site on a listed test site), with an optional "What should it do?" in your own words. The click is the approval: the tab is bound at once on its exact origin, gets the usual FAI mark, and the agent is woken with a fixed FAI message naming a single-use invite id (`inv-…`, 10 minutes). It calls `fai_browser_open {"inviteId": "inv-…"}` (`fai_browser_run` with the Jev autopilot) and gets the page. The card then says "Sent to …" (Claude Code's socket answers nothing, so FAI cannot tell a held message from a taken one) with the copy line under it; when the agent cannot be woken it shows **Tell your agent: join FAI invite inv-…** with Copy; `fai_browser_status` lists invites too. An invite that would end another agent's task in the same browser says so on the card ("This will end Codex · shop's current tab task") and needs a second tap. Invites expire, are used once, are revoked when the tab closes or leaves its site before an agent joins, can be cancelled from the popup, and are limited to 6 a minute per browser.
- **Wakes for Claude Code and Codex.** Every MCP server registers with the FAI service as an agent session (host, repo folder name, pid, last activity, wake capability) and holds a long-poll for wakes. Claude Code sessions (2.1.224+, token since 2.1.228) are woken through their own messaging socket, Codex sessions (0.149+, once a tool call named the thread) through `codex queue`. Approving or resuming a request now wakes the session that made it, so the agent continues without a background `wait` command; `next.text` says to end the turn for such sessions and keeps the `wait --until active` command for the others. New: `POST /v1/sessions` and its poll, update, report and delete routes, `POST /v1/invites/:id/join`, `sessions` and `invites` in status, `FAI_MCP_REGISTRY`, `FAI_WAKE`, `FAI_CODEX_BIN`. Codex is asked (server instructions) to call `fai_browser_status` once early so it can be invited.

### Security

- An invited tab is never a bearer handle: an invite for one agent session is listed to and joinable by that session only, joining needs a registered session, nobody can observe, act, run or release the tab before the join (`invite_not_joined`), and only the joining session after it (`not_owner`); other clients see only its id and state. The popup sends the tab and origin it showed and nothing is bound if the tab changed. The MCP server's background session loop never stops or starts a daemon (an old server no longer shuts down the new daemon after an update), registers only after the daemon proves it holds the client token, uses Claude Code's messaging socket only when it is named after its own parent process, and promises a wake only for requests the daemon records as its own.
- Only a click in the toolbar popup creates an invite: the worker accepts `invite` from `popup.html` only, the service only over the paired extension channel, and no client API route creates one. An invite grants exactly the chosen level on the tab's exact origin; every guardrail applies unchanged. Wake texts are fixed templates without page content. A session's wakes need its own random key, and the MCP server writes only to its own host's channel. See [the safety model](docs/guide/safety-model.md#9-invites-and-wakes).
### Fixed

- Approve takes one click. The request modal (the window next to a page that opened by itself) refused a click that came before the page had committed (a slow site, or a redirect on the way) with "The page changed. Nothing was approved.", so the next click approved; the worker now waits up to 15 s for the tab to commit on the approved origin and then checks it as before. A click before the worker had prepared the approval was lost on a disabled button; Approve is now enabled once the request is known (and the window has checked which site access the browser already holds), asks for site access inside the click and approves as soon as the approval is ready. Whatever site access the click newly obtained is reported to the worker at once and removed again once no session needs it, also when the approval fails. A click that still finds the page loading after 15 s says so; a page that moved to another address says whether it is on the requested site; a worker that restarted after preparing is prepared again once without another click. While the browser asks for site access the button reads "Approving…" and the status line is scrolled into view, and another click changes nothing.
- A press on a popup card's Approve (a tab request or an Approve once card) no longer loses its click when the list re-renders under the pointer (another request arriving, a connection change); the re-render waits until the press ends.
- An identical tab request repeated by the same client instance (one MCP server, SDK client or CLI run, identified by the whole `X-Fai-Client` header) while its earlier one still waits for the user and has not expired returns that pending request (`200`, `repeated: true`) instead of opening a second task tab and request window, of which a click approved only one. Another agent session (another instance or `X-Fai-Session`), or a second CLI run, still gets a request of its own.
- The request modal opens even when the page's window is partly off screen (Chrome refused the placement; it now falls back to the browser's own).

## 0.5.2 (2026-11-09)

### Added

- Cross-origin frames whose origin the request approved are read and acted on (#11). A frame from another origin inside the approved page (the content blades of the Microsoft Entra admin center and the Azure portal, for example) is read when its own origin is one of the request's `origins` or under an approved domain root, nested up to four levels, at most eight per page. Its text, blocks and controls join the observation (control ids `f<n>.<id>`, with `frame` and `frameOrigin`); an act on such a control runs in that frame after its origin is probed again (a frame that moved to an unapproved origin refuses it with `cross_origin`, another document is `stale`). Inside the frame the same page script applies the same level, `forbid`, Approve gate, secret redaction, vault, password and sign-in detection and consent rules, and one page context covers the tab (a purchase page, a password or payment field or a credentials page anywhere restricts every document). Screenshots place each approved frame's own secret boxes where the frame is at the capture and box every cross-origin frame that was not read. A frame act first re-reads the page (a changed page is `stale`; a page that turned into a checkout restricts the frame), a page act first re-reads the frames' facts, and the Approve card names a frame control's own origin "in a frame of" the page. No new permission: frames are found with `scripting.executeScript` (`allFrames`).
- `frames` in observations and act results lists the page's cross-origin frames: the ones read and, for each one not read, its origin and why (`not_approved`, `no_access`, `sandboxed`, `limit`, `unavailable`), as untrusted page content; the trusted `next` counts the unread frames and tells the agent to ask for their origins. Frames from unapproved origins are still never read.
- An `origin_changed` pause names the origin the tab went to (origin only): `leftOrigin` in the request view and the paused result, as untrusted text, so the agent can request it up front (a sign-in hop, for example).
- Occasional typing slips: now and then a neighbouring key, a beat, Backspace and the right key (about one per 64 characters when there is time; at most one per fill, two from 40 characters). Letters only, never in secrets, password, numeric or one-time-code fields, fields with `maxlength`, or fields with a suggestion list.

### Changed

- Approving in the request modal asks the browser for the tab's host and up to 10 other exact origins of the request in one prompt (not only the tab's host); the ones it adds are removed again when the session ends, and a list that cannot be asked for falls back to the tab's host.
- Screenshots box every cross-origin frame, `<object>` and `<embed>` FAI did not read (before, only Strict mode and payment or sign-in widgets).
- A point click on any cross-origin frame stays refused as `point_frame`; name an approved frame control's action id instead.
- Typing follows a human rhythm instead of a steady jittered beat: a pace drawn once per task (lease, kept across worker restarts), right-skewed (log-normal) key intervals shaped by context (quicker on common bigrams and alternating hands; slower for Shift, digits, symbols and the same finger; later at word starts, after punctuation and between bursts of 3-8 keys), rare capped hesitations, holds and flight times of their own with occasional key rollover, and no times piled up at a limit. Both the synthetic and the trusted-input path play the same plan. Values of up to 14 characters are always typed in full; longer ones in full when they fit in 1.4 s, else for up to 1 s and the rest inserted, as before. A 10-character fill takes about 0.2 s longer, 30- and 100-character fills about 0.1 s less. Secrets are typed with a timing, and on the trusted path a call length, that depend on their length alone.
- After typing, the field is read back. Residue (a slip's leftover, a key the page ate, the value twice) is corrected once (select-all, the value; through trusted input only into the focused field) and the fill result says `corrected: true`; a formatter's output (a currency sign, grouping, a country code, upper case) stands, and a field with a suggestion list is never corrected. The kept check in a plain text field asks for the value exactly once, set off from anything around it by a non-letter, non-digit character (whitespace and case aside), or its digits as whole groups once, instead of anywhere in the field, and respects `maxlength`.
- A page that cancels Ctrl+A gets the field's value selected directly, so a fill replaces it instead of adding to it.
- Trusted input stops pressing keys past a deadline on a slow page (held keys come up, the rest is inserted), as the synthetic path already did.

### Fixed

- A line break in `fill_supplied_text` or `fill_secret` aimed at a single-line input was typed as Enter, which submitted the form past the submit gate and the request's forbid list (trusted input submitted it mid-fill). Such a fill is now refused with its own code, `line_break_input`, whose next text says to fill without the line break and submit with `submit_field`; a textarea still takes line breaks.
- Backspace through trusted input on macOS carries its `deleteBackward` command, which the worker now allows.
- `maxlength` no longer leaves half an emoji (a lone surrogate) on the synthetic path.
- A fill with an empty value now clears the field, and is reported kept only when the field is empty.

### Known limits

- A toolbar-icon approval (`activeTab`) reaches only the tab's own origin: approved frames on other origins come back as `no_access`. Approve from the request modal, or allow all sites.
- Firefox uses the same code path but is untested; it has no `location.ancestorOrigins`, so the in-frame ancestor check is Chromium only.
- Structured records and derived views (tables, charts) come from the top document only; frame content arrives as blocks and text. Scrolling scrolls the top document.

## 0.5.1 (2026-11-09)

### Added

- Several browsers at once. The extension may be paired in more than one browser (the Firefox add-on and an unpacked Chromium, or two Chrome profiles) with one FAI service, and all of them stay connected. Each install keeps a random browser id and reports its product (`firefox`, `chrome`, `chromium`, `edge`, `brave`, ...). A new tab request opens in the browser you used FAI in last (your last approval, popup open or toolbar click); every other browser's popup lists it as **In another browser** with **Open here**, which moves it there. Agents may name a browser: `browser` on `fai_browser_open` and `fai_browser_run`, `request-tab --browser`, `POST /v1/requests`; one that is not connected is refused with `browser_not_connected`, naming the connected ones. Each browser holds its own tab: approving in one no longer ends the other's, commands go only to the browser that holds the tab, and a browser that disconnects or restarts pauses only its own.
- `daemon status`, `status` and `fai_browser_status` list the connected browsers (`extension.browsers`: id, product, name, browser version, transport, connectedAt, lastSeen, lastUsedAt, leases); request views carry the `browser` that holds or awaits the tab, and the granted line names it. A connection that keeps dropping adds the warning `extension_flapping`; two installs sharing one identity (a copied profile) add `extension_duplicate_identity`.
- Each browser keeps its own popup settings: its budget, "Open requested pages right away" and Approve gate asks apply to the requests it holds or awaits. The browser used last is remembered across restarts and updates (`browsers.json` in the state directory: ids, extension Origins and times only).
- A request named for (or moved to) a browser that goes away moves to the one used last after a minute, and the agent's approval hint says so until the user moves or approves it.
- An extension whose browser id the service refuses (bound to another extension install) picks a new id once by itself; a second refusal stops with a popup message, and status shows `extension_identity_refused`.

### Security

- A browser id is bound to the extension Origin it first connected from, so a client holding the pairing secret cannot take over another browser's connection or its tab by claiming its id; extensions are never sent other browsers' ids or leases; results from a connection that was not sent the command are dropped, and only the browser holding a tab can release it.

### Legacy extensions

- The 0.5.0 Firefox add-on and older unpacked builds connect side by side with other browsers without fighting, but see only their own requests and no Open here until they update (the next release's signed add-on carries it). Two legacy Chromium-family builds of the same unpacked extension still count as one browser and can flap; `extension_flapping` shows it.

### Fixed

- Two paired browsers no longer replace each other's connection about twice a second, forever (issue #9). The service closed the previous connection with code 4000 on every new one, whichever browser it came from, and each extension reconnected at once; windows flickered, the agent could not hold a tab, and status still said connected. Now only a newer connection of the same browser (a restarted worker) replaces the old one, with code 4003, on which the extension does not reconnect (it says "Another copy of this browser profile took the FAI connection" and tries again when the popup opens or after five minutes). Against an older service the extension backs off on repeated 4000s (4, 8, 15 s) and its popup says another browser keeps taking the connection; a connection only resets the backoff after lasting 10 s.

### Changed

- Only one tab lease is active per browser (it was one in all); approving a second request in the same browser still supersedes the first there.
- The tool list grows by the `browser` field (about 150 bytes).

## 0.5.0 (2026-11-09)

### Added

- Update notice and one-click update from tagged GitHub releases. About once a day the local service checks GitHub's releases API anonymously (`FAI_UPDATE_CHECK=0` or `"updateCheck": false` turns it off). The popup then shows "Update available vX.Y.Z" with release notes and an Update button, and status and `fai_browser_status` carry an `update` field. The update installs only on that click or `node src/cli.js update` (`--check` only looks). It moves the git clone to the release tag, refreshes pairing and installed skills, restarts the service and reloads the unpacked Chromium extension. It refuses while a tab lease is held, on local changes, unpushed commits, another branch or another remote, and rolls back if a step fails after the move. While an update installs, new tab requests and approvals wait. For a private repository the check falls back to `git ls-remote` with the user's own git credentials (status `source: git`). No FAI secret reaches git, npm or the restarted service.
- Clicking Resume (or approving) in the extension can wake the agent. `fai-browser wait <requestId> --until active [--timeout 30m]` blocks on the daemon's long poll until the tab is usable again and prints one JSON line: exit 0 active, 3 the request ended (released, expired, denied, cancelled or unknown to the daemon), 2 timeout, 130 interrupted. It never starts a daemon: it rides out a dropped connection or a restart with a short backoff, and after 30 s without a daemon ends as `unknown` (`daemon_gone`), since tab requests do not survive a restart. A failure still prints one line with a `next`; `next` follows the driver (`observe`, or `rerun` with `fai_browser_run` for Jev).
- Paused and pending relays (Agent direct and Jev) name that command in `next.text` with the absolute node and CLI paths, so a host that is notified when a background command exits (Claude Code's `run_in_background`) starts it (unless one is already running) and ends its turn instead of waiting for the user to type "resumed"; other hosts ask the user to say when they are done.

### Changed

- The paused lease messages ask the user to click Resume in the FAI Browser extension and leave how to continue to `next`; after Resume or approval the agent observes the page (Agent direct) instead of calling `fai_browser_open` again: the request keeps the opening `task`, which observe ranks the digest by.
- `--until` and `--timeout` are refused by every command but `wait`.

### Fixed

- Chrome's own error page on the approved site (an HTTP error sent without a page body, such as an empty 500, or a dropped or refused connection) no longer pauses the task as `origin_changed` or fails as `unsupported`. The extension reports it as an error page (`browser_error_page` warning), a run or act that lands there ends `error_page`, the session stays active, and a reload or another approved URL works once the site is back.

### Known limits

- With a toolbar (activeTab) approval, Chrome withdraws access when its own error page appears, so that session still pauses as `origin_changed`; approve the tab again once the site is back. Approval in the request modal (browser site access) keeps the session. Firefox is not covered by this fix (untested): its network error pages (`about:neterror`) may still pause as `origin_changed`.
- With the repository private, only final releases may carry a plain `vX.Y.Z` tag (the git fallback cannot see prerelease flags), and Firefox cannot fetch the signed add-on's update by itself.
- Project-level skill installs are not refreshed by an update; re-run `node src/cli.js install --host ...` there.

## 0.4.0 (2026-11-07)

### Added

- Task tabs open in the existing browser window. Optional multiple-task-tab access supports up to eight task-owned tabs on the approved site while leaving personal tabs outside the task.
- In-page request approval for Read, Use and search/filter tasks, with native browser site permission and the toolbar approval alternative.
- Resumable public pilot tooling and a public site reporting six exploratory runs across three task pairs with outcome, token, timing and provenance details.
- Firefox development and detection tools, floating-menu support, and stronger structured record extraction.

### Fixed

- Task-tab ownership, popup and navigation boundaries, permission cleanup, and recovery after worker restarts.
- Search rerenders, independent record lists, stale action revisions, and benchmark approval isolation.

### Known limits

- Screenshots can still require a toolbar gesture after in-page approval.
- Public pilot measurements are exploratory, include partial outcomes and browser/session differences, and do not establish a general performance win.
- Native in-page approval was checked manually in Firefox; Chromium coverage is automated.

## 0.3.2 (2026-11-06)

### Fixed

- File uploads accept the user's bound, single-use approval. Missing, forged, reused or mismatched approvals remain refused.

### Known limits

- Secret handles do not fill password sign-in forms, including in Test site mode. Such a task may require a user handoff.

## 0.3.1 (signed preview, not published)

### Fixed

- Approval cards show the complete currency amount, including thousands separators and decimals.
- In-memory secret handles survive replacement by a new user-approved lease; explicit stop, release and expiry still clear them.
- Run test files one at a time to keep browser performance checks from failing under parallel browser contention.

### Added

- Reproducible isolated Firefox demo capture, reviewed video and screenshots for the documentation and website.

## 0.3.0 (2026-11-06)

The theme of 0.3.0: **your agent drives by default**, the browser is safe to hand to it (approvals, secret redaction, secret
handles), and Firefox joins Chromium.

### Added

- **Agent direct driver (the default).** The host agent chooses every action: `fai_browser_open` requests approval and returns
  a compact page (digest ranked by the task, offered actions, a single-use revision); `fai_browser_act` runs one offered
  action or a point click and returns the next page; `fai_browser_observe`, `fai_browser_wait`, `fai_browser_status`,
  `fai_browser_release` and `fai_browser_evidence` complete the surface. No provider key, no provider calls. The daemon owns the
  driver choice (`X-Fai-Driver`); the MCP server follows it without an agent restart. Standing terms (forbidden labels,
  supplied values, allowed URLs) accumulate per request and cannot be removed. A filled search field offers "press Enter".
- **Approve gate.** Purchases, deletions, credential actions and submissions above the granted level are offered marked
  `needsApproval`; acting on one opens an "Approve this action?" window with the site, kind, control label, total and the
  agent's reason, and needs **Approve once** (single-use id bound to tab, lease, revision, control and label hash; 60 s;
  Deny and timeout are distinct outcomes). Three settings in the popup. Works on plain-http test pages (pure-JS SHA-256
  label hash).
- **Secret redaction.** Always-on, deterministic redaction of dozens of known key formats, context-detected tokens,
  private keys, card numbers (Luhn), passwords, TOTP seeds, recovery codes and signed URL parameters, as
  `[secret:N kind prefix...last4 len L]` placeholders in page text, labels, URLs, traces, logs, HTTP responses and MCP messages.
  The rules live in `src/secrets.js` and are byte-copied into the extension (drift-tested). Standard and Strict modes,
  relaxed origins, secret-page detection. `scripts/secret-sweep.mjs` audits every fixture page.
- **Screenshot redaction.** Boxes are filled on the captured pixels before a screenshot leaves the extension (secrets found
  by the text scan, password and payment fields, payment and sign-in widget frames; canvases and other frames in Strict
  mode), checked again after capture, failing closed.
- **Secret handles.** `fill_secret` and `copy_secret` let an agent paste or copy a secret it never sees, by `secret:N` handle, always
  with the user's approval; the vault lives in the extension worker's memory.
- **Native messaging pairing.** `npm run setup` installs a native host for every Chromium-family browser and Firefox found; the
  extension pairs by itself, nothing to copy. Setup also registers `fai-browser-mcp` with Claude Code, Codex and OpenCode.
  State moved to per-user directories (`~/.config/fai-browser`, `~/Library/Application Support/fai-browser`).
- **Firefox support** (ESR 140+): `npm run build:firefox` builds `dist/firefox` from the same extension with a compat layer
  (offscreen frame, exact-origin permission keeper, `navigator.clipboard` in the background page), a Marionette smoke test and
  `web-ext lint` with 0 errors.
- **Popup and approval UX.** Read / Use / Act / Test site naming, preselected to the asked level, approval window, pin hint,
  setup card, Advanced section with the driver switch, budgets and test sites.
- Tool search friendliness: `alwaysLoad` metadata on the three loop tools, short server instructions bounded by tests.

### Changed

- The skill is now the direct loop (open, read, act, verify); the Jev guidance moved to `skills/fai-browser/jev.md`, marked
  experimental. README, REFERENCE and ARCHITECTURE lead with your agent driving.
- Level names in the user interface are Read, Use, Act and Test site; API names (`read-only`, `reversible`, `interactive`,
  `full`, `testing`) are unchanged.
- Docs reorganized into `docs/design/` and `docs/results/`.
- Purchase detection narrowed to purchase pages and checkout regions, so Save, Search and Add to cart keep their own class.

### Removed

- The Phase 1 in-process companion and its test paths (use the FAI service).

### Experimental

- The **Jev autopilot** (an optional TypeSafe Jev model drives instead of your agent; `fai_browser_run`, step lists, retries, site profiles) is opt-in: `npm run setup -- --driver jev` or the
  popup switch once a key is saved. The published benchmarks measure it.

## Between 0.2.0 and 0.3.0: Jev autopilot improvements

All of this applies to the Jev autopilot unless noted.

- Host-turn reduction: server instructions carry the common path; `fai_browser_run` is loaded eagerly; per-request usage, warm-up,
  capture only at the last step, parallel answer ranking.
- Multi-step runs (`steps[]`) with confirmed-answer placeholders; in-call retries (second opinion for links, read-only back-out);
  request slimming switches; stale-revision re-resolution.
- **Domain roots**: `https://*.example.com` origins, Public Suffix List matching, optional host permissions at Approve, 24-hour memory.
- Control offering: accessible names, descriptors for unnamed controls, relevance-ranked observation cap, combobox clicks.
- Long-horizon corpus (five 12 to 15 hop fixtures), state-reading views (SVG chart values, keyed grids), fact memory and answer
  aggregation, named-control policy, termination and caps; fixes from live tests on a Google Flights-like fixture.
- Configurable guardrails (`policy.forbid`, `config.json`), intent-clearing floor of 0.9 for ambiguous refused controls.
- Approval UX rework, budget setting (50 calls / 20 minutes), point clicks on screenshots, escalation ladder.
- Task sub-skills for flight and hotel search under `tasks/`, Google Flights site profile.
- Site profiles (experimental, opt-in); `bench/live` runner for real hosts; `docs/TESTED.md`.

## 0.2.0 (2026-10-04)

First published state: daemon, MCP server and skill, Chromium extension (Manifest V3) with per-request approval, permission
levels (read-only, reversible, interactive, full, testing), guardrails, verified outcomes through expectations, traces with
retention, the TypeSafe Jev provider, CLI and SDK client, and the benchmark harness with the six-host comparison against
Playwright MCP (1.24x to 1.73x faster, 1.19x to 2.28x cheaper, 4.3x to 6.0x fewer tool calls on local fixtures).
