# FAI Browser reference

The detailed manual for FAI Browser: setup, the daemon, the MCP server and CLI, result shapes, status codes, screenshots, traces, the SDK, policies, guardrails and limits. The [README](../README.md) is the overview; [ARCHITECTURE.md](../ARCHITECTURE.md) covers the design and [PROPOSAL.md](https://github.com/jedbjorn/fai-browser/blob/0ee5ede8862f5692fedbe6ef5e05eb8906ee140a/docs/design/PROPOSAL.md) the roadmap.

An agent opens a tab the user approved, reads a compact page and chooses one of the browser actions on offer; the extension runs it, and the agent gets back the next page, a verified outcome when it gave an expectation, annotated screenshots on request and a trace on disk. FAI makes no model or provider calls of its own.

Requires Node 22+ and Firefox 140+. FAI Browser is Firefox only: Chrome, Brave, Edge and the other Chromium browsers are not supported from v0.12.0. The Chromium extension, its pairing and tests are still in the repository until they are removed, and the sections below that describe them are kept for that code only. The runtime has no npm dependencies, and everything runs locally except the daily [update check](#updates) (one GET to GitHub's releases API; `FAI_UPDATE_CHECK=0` turns it off). Commands below run from the package root.

## Contents

- [Try without a key or browser](#try-without-a-key-or-browser)
- [One-time setup](#one-time-setup)
  - [Bootstrap installers](#bootstrap-installers)
- [Agent direct](#agent-direct)
  - [Host-composed acts](#host-composed-acts)
  - [Popups and new tabs](#popups-and-new-tabs)
  - [More on the same request](#more-on-the-same-request)
  - [Frames](#frames)
  - [Dev logs and JavaScript dialogs](#dev-logs-and-javascript-dialogs)
  - [Uploads](#uploads)
- [The daemon](#the-daemon)
  - [Several browsers](#several-browsers)
  - [Updates](#updates)
- [Coding agents (MCP and skill)](#coding-agents-mcp-and-skill)
- [Invites and wakes](#invites-and-wakes)
- [Chat panel](#chat-panel)
  - [Open agents](#open-agents)
  - [FAI chats](#fai-chats)
- [Running a task from the shell](#running-a-task-from-the-shell)
  - [Output, status and exit codes](#output-status-and-exit-codes)
  - [Fact memory and aggregation](#fact-memory-and-aggregation)
  - [Screenshots](#screenshots)
  - [Traces and retention](#traces-and-retention)
- [SDK](#sdk)
- [Policies](#policies)
  - [Permission levels](#permission-levels)
  - [Per-request budget](#per-request-budget)
  - [Domain roots](#domain-roots)
  - [Open and approve](#open-and-approve)
  - [Approval window and tab mark](#approval-window-and-tab-mark)
  - [Firefox](#firefox)
  - [Guardrails](#guardrails)
  - [Approve gate](#approve-gate)
  - [Combined approvals](#combined-approvals)
  - [Secret redaction](#secret-redaction)
  - [Secret handles](#secret-handles)
  - [Offered actions](#offered-actions)
  - [Point clicks](#point-clicks)
- [Detection](#detection)
- [Benchmarks](#benchmarks)
- [Limits](#limits)
- [Check the real toolbar permission](#check-the-real-toolbar-permission)

## Try without a key or browser

```sh
npm test
node examples/fake-demo.js   # in-memory bridge; observe, then act; prints a result
```

## One-time setup

1. Run `npm run setup` in the package directory. It moves settings left in the checkout by an older version, saves the pairing secret to `.env.local` (mode `0600`) in the settings directory (see [The daemon](#the-daemon)), installs the [native messaging host](#native-messaging-pairing) for Firefox when found, starts or reloads the FAI service (the daemon), and offers to register FAI Browser with each coding agent on your `PATH` ("Register FAI Browser with Claude Code? [Y/n]"; user scope, through `install --host`). It creates the [`FAI-Local-Chats`](#the-folder) folder for FAI chats and prints its path. It ends with a three-step checklist, then which providers can start a [FAI chat](#fai-chats) now and the fix line for each that cannot. No key is needed. `--yes` registers every detected agent and takes the FAI profile offer without asking (also without a terminal), `--no-register` skips that; `--download-firefox` lets the profile offer download Mozilla's Firefox when no usable Firefox is installed; `--extension-id <id>` overrides the pinned ID for a re-keyed manifest. Other settings are preserved. On Windows setup sets up Firefox only (the pairing helper for Firefox and the FAI profile; Chromium-family browsers are not supported there), and the [Windows installer](guide/install.md#windows) runs it as `--yes --download-firefox`.
2. Firefox: setup offers the FAI profile with the signed add-on (`node src/cli.js launch`). If it was not launched, the checklist gives two permanent choices: `node src/cli.js launch --download`, or the signed `.xpi` from [GitHub Releases](https://github.com/jedbjorn/fai-browser/releases) in your own Firefox ([install guide](guide/install.md)). Temporary add-ons are only for [development](#firefox).
3. Pin the FAI Browser icon (puzzle-piece menu, then the pin) for the popup's controls, invites and the toolbar approval; most requests can also be approved with **Approve** in the task tab's request modal. The popup shows how to pin it while it is not pinned.
4. Restart your coding agent so it loads the MCP server and skill (or connect one by hand, [next section](#coding-agents-mcp-and-skill)), or use the CLI directly.

### Bootstrap installers

For a Mac without git or Node 22+: `scripts/install.sh` (Apple silicon and Intel; POSIX `sh`, so macOS's bash 3.2
`/bin/sh` runs it, and dash too). It says what is present, what is missing and what it will do, then:

1. Installs a missing tool only after you say yes, from the platform's own source, over https, never by piping a script
   into a shell:
   - **git:** Apple's Command Line Tools (`xcode-select --install` opens Apple's dialog; you click Install and the
     installer waits until `xcode-select -p` answers, or press Enter when it has finished). `/usr/bin/git` without the
     Command Line Tools counts as missing: running it would only open that dialog.
   - **Node:** `brew install node` when Homebrew is already installed; otherwise the universal `.pkg` of the newest Node
     24 release from `https://nodejs.org/dist/latest-v24.x/` (`FAI_NODE_LINE` picks another line), checked against
     that directory's `SHASUMS256.txt` and by `pkgutil --check-signature` (signed for distribution by Apple's
     Developer ID chain, the first certificate `Developer ID Installer: Node.js Foundation (HX7739G8FX)`; anything else
     stops it) before `sudo installer` runs it (the one step that asks for your password; it says so first, and runs
     `sudo -k` right after). Homebrew itself is never installed for you. `FAI_NODE_LINE` must be a major version of 22
     or newer. `--verify-node-pkg FILE` runs only the signature check on a downloaded package.
   - **Linux:** no git or Node is installed for you (the package manager needs root); it prints the `apt-get`, `dnf`,
     `pacman` or `zypper` command and stops. With both present it clones and runs setup as on macOS.

   These install steps (the dialog, `brew install node`, the `.pkg`) have not been exercised in CI yet: the runners
   already have git and Node. CI runs the signature check on the real `.pkg` (`--verify-node-pkg`).
2. Clones `https://github.com/jedbjorn/fai-browser.git` at the latest release tag (GitHub's releases API, else the
   highest `vX.Y.Z` from `git ls-remote`) into `~/fai-browser`, as a detached checkout of the tag: the
   [updater](#updates) moves it to later releases. A directory that is already a clone of that repository is reused as
   it is; any other non-empty directory stops the installer.
3. Runs setup (`node scripts/setup.mjs`, what `npm run setup` runs; with `--yes`, `setup --yes`). There is no `npm ci`:
   the runtime has no npm dependencies. With `--yes`, setup runs without a terminal too (a pipe, CI, `tee`).
   Without `--yes`, if a terminal is missing when setup is due, it prints `SETUP NOT RUN` with the remedy and exits 2
   (incomplete install). Explicit `--no-setup` exits 0 after the checkout. Windows shell users get a pointer to the
   README's PowerShell command.

Without `--yes` it asks once, after printing the plan, before it changes anything (no terminal to ask in: it stops).
Running it again is safe: it reuses the checkout and setup reloads the running service. It refuses to run as root
(`sudo`): FAI's local service would run with those rights. It never reads or prints the pairing secret. `--tag` must be
one line of the form `vX.Y.Z` and `--dir` must not be empty. A reused checkout's `origin` must be one line naming this
repository. Printed `cd` lines single-quote the directory, so pasting one expands nothing. The Command Line Tools wait
ends after an hour with how to rerun.

| Option | |
|---|---|
| `--yes` | Answer yes to every question (and register every detected coding agent) |
| `--check` | Report and plan only; change nothing |
| `--dir DIR` | Install directory (default `$FAI_INSTALL_DIR`, else `~/fai-browser`) |
| `--tag vX.Y.Z` | That release instead of the latest (a new clone only) |
| `--no-setup` | Stop after the checkout |
| `-- ARGS` | Arguments for setup, such as `--no-firefox` |
| `--verify-node-pkg FILE` | Only check FILE's Apple signature as the `.pkg` path does, then exit |

Get the script without git from a release tag, read it, then run it:

```sh
curl -fsSLo install-fai.sh https://raw.githubusercontent.com/jedbjorn/fai-browser/<tag>/scripts/install.sh
less install-fai.sh && sh install-fai.sh
```

CI runs it on GitHub's `macos-latest` runner (`.github/workflows/ci.yml`, job "Installer (macos-latest)"): check-only,
a fresh clone of the latest release, a rerun that reuses it, and the full setup of the checkout through the installer,
twice, under a pseudo-terminal against a private `FAI_HOME` and port. Installing git and Node themselves (the Command
Line Tools dialog, the `.pkg`, `brew install`) has not run in CI.

**Windows (Firefox only).** `scripts/install.ps1` is a different kind of installer: one command
(`irm https://raw.githubusercontent.com/jedbjorn/fai-browser/main/scripts/install.ps1 | iex`), no git and no Node.js
needed, nothing asked. It installs a private Node.js (nodejs.org LTS, checked against `SHASUMS256.txt`) and the
latest release's source under `%LOCALAPPDATA%\fai-browser`, adds a Start menu entry and the `fai-browser` command, and
runs setup with `--yes --download-firefox`; it refuses an elevated ("Run as administrator") window unless
`FAI_INSTALL_ALLOW_ADMIN=1`. The [install guide](guide/install.md#windows) has the steps, updating, removal and the
overrides. It has run end to end on a clean Windows 10 machine (install, pairing, reboot, update while open, a
real agent request, uninstall). CI runs it in Windows PowerShell 5.1 on `windows-latest` (job "Installer
(windows-latest)": the elevated refusal, a files-only install of the checkout with the real Node.js download, the
service started through WMI, a rerun and the uninstall; not setup, which needs a desktop) and the browserless suite
there with stated skips.

### Native messaging pairing

`npm run setup` registers Firefox only. The lower-level `node src/cli.js install-native --browser firefox [--dry-run]` writes a launcher, `native-host` (`native-host.bat` on Windows) in the settings directory, that runs `src/native-host.js` with the absolute path of the Node that ran setup (and `FAI_HOME` when set), and a host manifest named `fai_browser` for Firefox. The legacy native-host code also supports these development-only locations:

| Browser | Linux | macOS |
|---|---|---|
| Chrome (Beta, Dev/Canary) | `~/.config/google-chrome{,-beta,-unstable}/NativeMessagingHosts/` | `~/Library/Application Support/Google/Chrome{, Beta, Canary}/NativeMessagingHosts/` |
| Chromium | `~/.config/chromium/NativeMessagingHosts/` | `~/Library/Application Support/Chromium/NativeMessagingHosts/` |
| Brave | `~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/` | `~/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/` |
| Edge (Beta, Dev) | `~/.config/microsoft-edge{,-beta,-dev}/NativeMessagingHosts/` | `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/` |
| Vivaldi | `~/.config/vivaldi/NativeMessagingHosts/` | `~/Library/Application Support/Vivaldi/NativeMessagingHosts/` |
| Firefox | `~/.mozilla/native-messaging-hosts/` | `~/Library/Application Support/Mozilla/NativeMessagingHosts/` |

On Windows the manifest goes next to the launcher and its path is the default value of `HKCU\Software\<Google\Chrome | Chromium | BraveSoftware\Brave-Browser | Microsoft\Edge | Vivaldi | Mozilla>\NativeMessagingHosts\fai_browser` (written with `reg add`). Chromium-family manifests allow only `chrome-extension://<pinned ID>/` (`allowed_origins`); the Firefox manifest allows only the add-on IDs `fai-browser@jedbjorn.github.io` (the signed ID the Firefox build declares) and `fai-browser@local` (older dev builds) (`allowed_extensions`). Firefox on Linux counts as installed when `~/.mozilla` or, for Firefox 147+ profiles, `$XDG_CONFIG_HOME/mozilla/firefox` (default `~/.config/mozilla/firefox`) exists; its manifest goes to `~/.mozilla/native-messaging-hosts/` in both layouts (Firefox 159 reads user manifests only there, and creating that directory leaves the profile location alone). `node src/cli.js uninstall-native` removes the launcher and every `fai_browser` manifest (files whose `name` is another host are left alone).

The host speaks the native messaging protocol (32-bit length, then JSON) and answers two requests: `ping` (`{ok, version}`) and `pair`, which starts the FAI service when it is not running and returns `{ok, endpoint, secret, version}`. It checks the caller again from its arguments (the extension origin Chromium passes, or the add-on ID Firefox passes) and refuses anyone else; it writes nothing but protocol frames and never logs. The worker pairs through it on install and browser start when no secret is saved, every 30 s while unpaired, and again when the service stops answering (it may have been restarted or set up again), at most every 30 s; the popup's **Pair with the FAI service** button asks at once. The secret goes only to `chrome.storage.local` and to the service on `127.0.0.1`; the popup never shows it. Without the host, paste the secret under **Advanced, Connection** (`node src/cli.js pair` prints it).

## Agent direct

**Your agent drives.** It reads each page and chooses task actions; FAI makes no model or provider calls. Newly approved sessions also permit bounded necessary-only cookie choices and newsletter dismissal, as described under [Policies](#policies).
Setup belongs to the user; agents must not read pairing files or run interactive setup on their behalf.

**MCP surface.** The server lists `fai_browser_open`, `fai_browser_act`,
`fai_browser_observe` (these three with `_meta["anthropic/alwaysLoad"]`), `fai_browser_wait`,
`fai_browser_status`, `fai_browser_release`, `fai_browser_evidence` and `fai_browser_guide`
([The guide tool](#the-guide-tool)).

- `fai_browser_open {origins?, currentTab?, reason, task?, requestId?, mode?, suppliedText?, allowedUrls?, policy?,
  returnImages?}` requests the tab (or reuses a covering request), waits for approval within the call
  and returns the page. `task` is shown on the request and ranks the digest and the action listing;
  it never runs. The first `allowedUrls` entry is the page approval opens.
- `fai_browser_act {actionId | point | url | nav | key | tab | fills | dialog, revision?, text?,
  submit?, hover?, path?, reason?, requestId?, expectation?, returnImages?}` runs one offered action
  (or a [host-composed act](#host-composed-acts)) and returns the landing page with its actions and a
  new revision, and `did`: one trusted line per action that ran (`fill "Search" (12 chars)`, `press
  Enter in "Search"`; a typed value is never echoed, only its length). Revisions are single-use; an
  unknown or spent one is refused with the current revision. Without `returnImages` nothing is
  captured.
- `fai_browser_observe {requestId?, task?, focus?, digestChars?, waitFor?, maxMs?, logs?, mode?,
  suppliedText?, allowedUrls?, policy?, returnImages?}` reads the page again. `focus` ranks this digest
  and this listing by its words (the phrase itself first: a link labelled with it is listed, even one the
  page script's control cap or the listing cap had left out) and shows the long blocks that hold them whole;
  `digestChars` (500-6000, default 1500) widens the digest and, above 1500, shows every long block whole.
  A block longer than 300 characters (a banner, a paragraph) otherwise ends in `…`, as does any block shown
  shorter than the page has it (over the budget, or past the page script's 1500 characters, which neither
  `focus` nor `digestChars` can show more of). The mark alone does not set `page.truncated` (the "more on
  the page" hint), which stays for relevant blocks the digest left out. `waitFor` (`textIncludes`,
  `textAbsent` and/or `urlIncludes`) polls the page every 400 ms until it matches, up to `maxMs`
  (default 10 s, at most 30 s), matched on the redacted page the host is shown (a secret never
  matches); the result says `waited {passed, ms}`. `logs: true`: see [Dev logs](#dev-logs-and-javascript-dialogs).

**Standing terms.** The daemon keeps every request's host terms: forbidden labels are unioned, supplied
values and allowed URLs added (a later value for a name replaces the earlier one). An observe that
omits them keeps them; nothing can remove them, and an act inherits the terms of its offer. They attach
whenever an open or observe names the request, also while it is pending or paused (an open whose
approval wait ran out keeps them; allowed URLs on an origin still asked for join once it is granted), and
they stay through a level raise, an added origin, a Resume and a pending request's successor
([More on the same request](#more-on-the-same-request)), so the agent never passes them again.

**Supplied values and fields.** Each supplied value is offered in the text fields it fits, not in every
field: a field whose label or placeholder is the value's name or holds every word of it (`firstName` fits
"First name", `email` fits "Your email address"), or whose own `name`, `id`, `autocomplete` token or input
type is the name. The visible words count as much as the attributes, and a value that fits several fields
is offered in each of them, so the agent chooses by the label it reads. A value that fits no field is
offered in the fields no other value fits (all of them when every field is taken). Text fields that share
a label get their own placeholder, `name`, `id` or type after it (`fill textbox "Name (Last)"`), page data
like the label. A form field the page marks as not meant for people is reported (`trap: true`) but never
offered.

**Withheld by level.** At `read-only` buttons, fields and selects are never offered, but a result counts
the ones `reversible` would offer as the warning `controls_need_reversible:<n>` (a count, never their
labels), which the MCP text explains in one trusted line: if the task needs one, ask for `reversible` on
the same request at once.

**Results.** Open, observe and act return `{status, code?, requestId, verification?, page{url, title,
digest, truncated}, granted{level, asked}, revision, actions, moreActions?, consent?, overlay?, needs?,
did?, tabs?, dialog?, logs?, waited?, warnings?, callsLeft?, next}`: `status` is `observed` for a page read, `acted` for an act that landed
without an expectation to check, else the runtime status (`completed`, `needs_user`, ...). No verdict,
answer candidates, cost or step list. The text block puts `next`, the status, `granted: <level> (asked
<level>)` when the user approved less, needs and warnings first, then the page under the untrusted
heading (digest, cookie dialog, popup, one line per action). `next.kind` is one of `choose`,
`observe`, `answer`, `relay`, `wait` or `stop`; a stale page, an unavailable target or a failed
capture says observe again and choose.

**Enter submits.** A filled single-line text field offers `press Enter in "<label>"` (`submit_field`):
the page script classifies what its form submit amounts to (a search field or a safe submit label is
`submit_safe`, granted from `interactive`; any other form `submit`, from `full`; a form with a password
or payment field `sign_in` or `purchase`) and checks it again before it dispatches the key and
submits the form. The form's default button also passes the click's purchase-page and credential rules: a saved-card checkout's Confirm or Continue remains a purchase even without payment fields. While the credential ask is on, Enter in a Create API key form is withheld at every level. Below Test site, a purchase Enter is withheld too; click the form's submit button instead for its existing Approve once. These checks apply with either `commits` value and are recomputed at dispatch. Search and ordinary forms keep their classes. A buttonless form is a purchase only when its own payment/order fields, action or checkout context identify it as the checkout form. Newsletter, contact, search and filter forms retain their ordinary classes. Classification and activation share the HTML implicit-submitter resolver, including disabled defaults, image inputs and externally associated buttons. Enter checks the actual submitter again after input delays and then activates that same control with a keyboard click, as a browser does, so its own handlers and `formaction` apply (`requestSubmit()` when the form has no submit control). Trusted Enter cancels native implicit submission. Click, Space and Enter share the final contextual purchase/credential validator. After input delays it refreshes only the page context and target risk, without another control observation; the initial check reuses dispatch’s observation.

**Enter declares commits.** Every act that presses Enter (`key: "Enter"` with a field's `actionId`, an
offered `press Enter in` action, and `submit: true` after `text` or `fills`) carries a required
`commits` boolean, on every surface (`fai_browser_act`, `POST /v1/act`, `fai-browser act --commits
true|false`, the SDK's `ActChoice`). Any other act refuses the flag. `true` when the Enter commits the
user to something: a purchase or payment, agreeing to terms, sending a message or post, submitting an
application or form on their behalf, a booking or registration, deleting, publishing, or transferring.
`false` for search, filter, navigation, and entering text that only stays on the page.

- **Missing**: refused before anything runs (no fill, no key; `invalid_params`, daemon 400, the CLI's
  failed result), with the text `Enter needs commits: true if it commits the user (purchase, payment,
  agreeing to terms, sending a message, submitting an application, booking or registration, deleting,
  publishing, transferring), else false. Send the act again with commits.` The revision stays usable.
- **`false`**: the Enter runs under the gate above, unchanged. The result warns `enter_non_committing`
  (glossed `Enter sent as non-committing. If it committed the user, say so to the user now.`).
- **`true`**: the Enter's level and form class are checked first, exactly as for `false` (a sign-in or
  purchase form keeps its class and its rules: refused below `testing`, never asked as a commit), then
  the user is asked once, **on the page the Enter runs on** (after the act's own fills), through the
  [Approve gate](#approve-gate) kind `enter_commit`, and the Enter runs only after **Approve once**. The
  flag never lets an Enter run that the level refuses, and never asks for a level. Pending is
  `approval_pending` with `needs.approval {class: "submit", kind: "enter_commit", actionId, revision}`:
  the field's `press Enter in` action on that page's revision, which the next act runs with `commits:
  true` once approved (`next.text` says so). Deny is `refused_action` (`why: approval:denied`). A
  bridge that cannot ask refuses it (`refused_action`, "FAI Browser could not ask the user to approve
  this committing Enter. Tell the user; they can press Enter in the tab themselves."). At `testing` it
  runs without asking, as purchases do there, and `why` notes `commits:declared`.

The daemon makes no provider calls (no warm-ups, model-based action guards or answer ranking). Built-in
origin, permission, action and field restrictions, forbidden labels, approval and budgets apply to every
act. A purchase is offered as `needsApproval` ("asks the user") from `full` and runs only after the
user's **Approve once**; with that ask turned off, or below `full`, it is refused (`next.kind: stop`:
tell the user to do it themselves). Login and credentials stay the user's outside their approved
testing environment.

### The guide tool

`fai_browser_guide {topic?, code?}` (`src/guide.js`; CLI `fai-browser guide [topic] [--code CODE]`, SDK
`guideText`/`guideCode`) explains how FAI Browser works for an agent that has not loaded the skill. It makes no
daemon or browser call and costs no budget; it carries no `_meta` always-load key (the server instructions name it,
so a host finds it through tool search). Topics: `index` (the default: one line per topic), `loop`, `finding`
(focus, `digestChars`, `moreActions`, `waitFor`, screenshots and the navigation rule), `tabs` (One task tab and
Multiple task tabs, `child_tab`, `tab_changed`, `openTab`, `tab`), `origins` (exact origins, domain roots, other-site
links, asking on the same request), `levels`, `states` (every `next.kind`, status and outcome code, grouped by who
acts), `tools` (observe, status, wait, evidence, release, the budget) and `troubleshooting` (an approval that does not
complete, version mismatch, the daemon log, what a bug report needs). `code` explains one code from a result in a
line or two: status, who acts, the outcome's reason and what to do (the outcome table of `src/result.js`, the lease
messages, and request states and MCP error codes such as `replaced`, `not_approved`, `ask_root`). Each topic stays
under 300 words; `test/guide.test.js` checks that the states topic names every `next.kind`, status and outcome code
the code has.

The first page of a request this server opened or joined carries one trusted `notice:` line: with one task tab,
"Use approval, one task tab: a tab or window the page opens pauses this task (child_tab); fai_browser_guide topic tabs explains it."
and, once per MCP server, when the MCP server, daemon and extension versions differ (plain `x.y.z` only; the extension
of the browser serving the request), which ones and that the user updates (one status read; never an update by the
agent). A request that never reaches a page is forgotten after 16 newer ones or its release. Pause results for `child_tab` and
`tab_changed` end their `next.text` with "fai_browser_guide topic tabs explains this pause."

### Host-composed acts

Beyond one offered id, `fai_browser_act` (and `POST /v1/act`) takes these, checked against the offer
before anything runs (`src/runtime.js` `checkActChoice`; a malformed one is `invalid_params`). Levels,
`policy.forbid`, the origins, the Approve gate, standing terms and secret redaction apply to each as to
an offered action, and the page script checks each again at dispatch.

- **Typed text.** A host-driven offer lists `fill "<label>" (act with text)` for every ordinary text
  field from `reversible`: never a password, payment, secret or sensitive field (secrets go through
  `fill_secret`; the page script refuses typed text there at every level, `testing` included). `text`
  (at most 5000 characters) is typed through `extension/input.js` like any fill. `submit: true` then
  presses Enter in that field as its `press Enter in` action (`submit_field`): the form submit's own
  class decides (`interactive` for a search, `full` for any other form; sign-in and purchase forms are
  refused), checked on the page the fill left. Every Enter carries `commits` ([Enter declares
  commits](#agent-direct)). `fills: [{actionId, text}]` (at most 20) types several
  fields in one call in order, each on the page the previous one left (a field that changed label or
  class there ends the batch `stale`), then `submit` in the last. A `fill "<label>" with supplied <name>`
  action goes in the batch without `text` (or with exactly the supplied value, which changes nothing): it
  types the user's value, never other text. Other text for it is refused before anything runs, naming the
  field's `(act with text)` action to use instead; a password fill at `testing` takes no text at all. The
  same holds for one supplied fill with `text`.
  Results, traces and the audit log record a typed value's length only.
- **Navigation.** `url` opens an http(s) URL (relative to the page) on the granted origins at any
  level; another origin is `cross_origin` with `needs.message` naming it (ask for it on the same request:
  `fai_browser_open` with the `requestId` and the origin), a URL that names an action (sign-out, delete,
  payment) is refused, and the landing page's origin is checked again. `url` is for an address the user
  gave or a result showed, never a constructed one (issue #33: agents that typed guessed addresses missed
  the site's real ones). The daemon keeps, per request (across Resumes and new leases), every address its
  pages showed: their URL, their controls' links and http(s) addresses printed in their text, plus addresses
  written in the request's reason and task and an observe's task (up to 2000; compared without the fragment,
  with unreserved percent-escapes decoded and a trailing slash dropped; longer than 2048 characters never
  matches). A `url` or `openTab` act to one that none showed and `allowedUrls` does not list adds `url:unseen`
  to `verdict.why`. On an approved origin it still runs, with one sentence in `next.text` ("that address was
  not on any page of this task nor in allowedUrls. Unless the user gave it, do not guess addresses: follow the
  links the page offers"). On another origin nothing runs (`cross_origin`) and `needs.message` says the
  address was not shown on any page: find and follow the link (focus matches a link's host and path), and ask
  for the site only if the user gave the address (`next.kind: "observe"`). An ask for an origin no page of the
  request showed is not refused; its `ask_pending` message adds that the agent should tell the user and find
  the link if it guessed the address. An `allowedUrls` entry for exactly the page the tab is on (fragment
  included) is not offered again as `open <url>` (`nav: "reload"` reloads it). A history move off the approved
  sites is `cross_origin` with its own text (nothing to ask for: use the page's links). `nav: "back" | "forward" |
  "reload"` uses the tab's own history (`tabs.goBack`/`goForward`/`reload`, the same in Firefox);
  where the page can tell (the Navigation API lists same-origin entries) a move with no entry on the
  approved site is refused before it runs, and otherwise the landing page's origin check pauses the
  lease as for any navigation.
- **Keys and hover** (`reversible` and up). `key` is one of Escape, Tab, Shift+Tab, the arrows, Home,
  End, PageUp, PageDown, Space and Enter, pressed in `actionId`'s control (focused first) or where focus
  is; a Ctrl/Cmd shortcut (a letter or digit, Shift allowed) needs `full`. Enter only as a filled
  field's submit (above). Space activates a focused control only when the page script clears it at the
  level (never a Delete button below `full`). While the credential ask is on, Space on a focused credential control is refused at every level: click that control instead for its existing Approve once. `hover: true` with an `actionId` rests the pointer on that
  control (pointer path and boundary events, no press): a menu that opens on hover. A hover or key is
  gated by the level, never by the control's class.
- **Revisions.** `revision` is optional for plain clicks, links, fills, scrolls, keys and navigation:
  without it the act runs on the host's latest offer, and if the page changed meanwhile the same
  control is re-resolved on the fresh page only when exactly one offered action there has the same
  type, role, label, value and destination, on the same origin and path, its control the same risk
  class, with the same neighbours and no dialog in between (a click on a button also needs the page
  text unchanged); a label that names a class (delete, submit, purchase, ...) is never re-resolved, and
  the result warns `act_reresolved`. `revision` stays required for actions marked `needsApproval`,
  `fill_secret`/`copy_secret` and `point`.
- **The Approve gate's wait.** One act waits for the user's Approve click at most 60 s
  (`GATE_MAX_WAIT_MS`; with the act itself a call stays near 90 s, under Codex's 120 s
  `tool_timeout_sec`), and in Agent direct an open waits as long for the tab approval. On timeout
  `next.kind` is `approve`: the agent relays `next.text` and ends its turn. Until the user answers, its session
  is paused and the answer wakes it ([The paused receipt](#the-paused-receipt)); the act it then repeats runs at
  once under the approval.

### Saving a page as PDF

At **Act** (`full`, and Test site), a Firefox observation offers **Save this page as PDF** when `tabs.saveAsPDF`
exists. Choose its offered action id with `fai_browser_act`; there is no separate tool or per-file FAI approval.
Use and every lower level cannot invoke it (`save_requires_act`: ask for Act). Outside the identified FAI profile, Firefox shows one operating-system
save dialog. The user chooses the name and destination. The action is absent where that API is unavailable.

The act returns `saved: [{kind: "pdf", name: "PDF (user-chosen name)", bytes: null, mime: "application/pdf",
userChosen: true}]` after Firefox confirms saving. That name describes the user's choice; Firefox does not tell FAI
the actual filename, path or byte count. No path or file contents are returned. `save.state` distinguishes `saved`,
`pending`, `cancelled` and `failed`. A dialog still open at the act's deadline returns `save_pending`; finish or cancel
it and observe again rather than starting another save. Its eventual completion appears in `saves` on observe and
in the toolbar popup. One save dialog can be open at a time per browser.

The worker's session state carries `saves`, newest first, at most 20 per task: `{id, kind, name, bytes, mime, at}`.
The toolbar task card displays one compact line for each. These records contain no path or page text. Unknown native
save-dialog names are labelled as user-chosen and sizes are `null`. Download/export acts at full also return `saved` receipts, with an absolute `path` only after service verification.
Firefox downloads have no tab id: FAI matches the act window, exact link URL or referrer, and withholds paths when
there are multiple candidates. Blob exports without a referrer use the blob origin only when a browser-tab census
finds a single tab on that origin; otherwise they get no path. Interrupted/cancelled downloads are reported separately; `pending` downloads are
checked on later observation, without repeating the action. Export/download clicks allow up to 2.5 seconds within
the act budget for a delayed start; `waiting` means no download was seen yet. A later observe checks the next ten
seconds for an attributable late start. Ordinary controls do not take this extra wait. FAI leaves unrelated browser downloads alone.

`downloads` is optional. Act requests it only when site access was already held before that click; otherwise the
click requests site access alone. Declining never denies Act, is remembered, and is never automatically asked again.
The short-lived approval window does not request this permission; use the toolbar instead.
The toolbar Advanced control **Download receipts: Allow / Allowed** can request it explicitly at any time. Without
permission an apparent export reports that a download may have started and names that control. Browser-named download files are never renamed; only FAI-created PDF names are shortened while keeping their extension. A file outside the
service's expected Downloads folder gets metadata but no path; FAI never relocates an unrelated file.

In the launcher-created FAI profile, Print saves a PDF rather than opening the print dialog. The service identifies
that browser by the saved launcher browser id and silent-print setting. Silent preferences are written only after that profile id is known, on the next launch; an unknown or recreated
profile keeps dialog printing. `--silent-print` enables the saved preference again after opt-out. It serializes saves through
`<FAI_HOME>/print-spool/spool.pdf`, accepts stable complete PDFs with an EOF trailer, and writes unique sanitized files
under the platform Downloads folder's **FAI Browser** directory (`<FAI_HOME>/downloads` is the fallback). A slow silent render returns `print_pending` (observe again), rather than claiming that a save dialog is open. Agent receipts
include paths only for prints begun during their full act. An unsolicited complete spool is saved for the user,
recorded with `by: "page"`, and produces `page_print_saved` on the next observe, with no agent receipt or path. Further
unsolicited prints from a known tab within ten seconds are discarded. Prints with no known tab are not rate-limited
or assigned to the previous task. Lost reservations are replaced, marked jobs expire after 60 seconds, and an
unchanging incomplete spool is removed after 60 seconds. Reconnection/disconnection drops job ownership. The spool is FAI's own file.

`launch --no-silent-print` persists the dialog preference. On the next profile startup the launcher omits/removes the
silent-print preferences, including persisted values in prefs.js. A running profile is not rewritten; the requested
opt-out applies on its next launch. Unknown browser identities and opted-out profiles use the native save dialog.

### Popups and new tabs

**Use** approves reading and navigation in **one task tab**. A page-created child pauses control for the user;
it is not adopted or closed. An offered approved-site `target=_blank` link can still open in the same tab.
**Act** approves actions and **multiple task tabs** (`tabMode: "multiple"`), with visible host-access
permission for approved origins. There is no separate tab-access setting. Existing single-tab grants stay
single-tab until the user explicitly approves Act.

Email attachments that open a PDF viewer in another tab need **Act**, which includes multiple task tabs.
Approve Act with browser site access; an existing Use grant stays single-tab until that approval. The PDF's origin must also be approved. A download's empty child tab is not adopted before
it commits a document: if it closes and the approved task tab is active again, a multiple-tab task continues.
This is tab continuity, not verification that the file downloaded successfully.

Outside the silent FAI profile, a site button that opens Firefox printing returns `print_dialog` (`needs_user`) as soon as the page reports
`beforeprint`, while the dialog is still open. The user can save a PDF there or close it; observe afterward and do
not repeat the Print click. This reports printing, not a saved file. It applies to readable approved frames too.
A PDF observation names its address and explains that Firefox's PDF viewer cannot be read. An unreadable address
ending in `.pdf` is reported with `pdf_document` and `pdf_type_unconfirmed`: the address suggests a PDF, but FAI
cannot confirm its MIME type through the viewer. An already-open PDF at an address without that suffix cannot yet
be identified with the current permissions. FAI never fetches the document again just to identify it.


With that grant, `fai_browser_act {openTab: "https://approved.example/path"}` opens and follows an
additional task tab, and page-created children on approved origins can join. The same mode and
origin restrictions apply in every tab. At most eight task tabs belong to a request; unrelated
personal tabs are adopted only after the user invites the agent from the FAI popup or approves a current-tab request ([Invites and wakes](#invites-and-wakes)). Task tabs share their window's one FAI group where browser grouping
is supported. Results list `tabs [{id: "t0", url, title, current?}]` (untrusted page text);
`act {tab: "t1"}` switches only among that list. A child outside approved origins or without host
access pauses the request (`child_tab`). A closed child returns control to another remaining task tab. A
child in front takes the commands; one the page opened behind the working tab joins the list but the
commands stay where they are (switch with `tab`). A tab the browser names its opener for only after
creating it (Chromium for some tabs) is still recognised as the page's child, and a page-opened tab that
comes to the front, created during the session, is a child too, never a `tab_changed`; a tab that existed
before the session (a tab the user opened from the task page earlier) is never adopted: bringing it forward is a
tab switch (`tab_changed`), also with Multiple task tabs. A tab the user opens from the task page during the session
(Ctrl+click, Duplicate) on an approved origin joins the request under Multiple task tabs, like a page-opened tab. The worker keeps the tabs created during the session in
memory only; after a worker restart the session is gone anyway, so nothing is adopted from before. Firefox
names no opener for a page's popup window: it is neither followed nor paused, and the request keeps
working in its own tab. Another request's page that FAI opens by itself opens behind the tab a live
request works on (its prompt window's Approve brings it forward), so it no longer pauses that request.

A `child_tab` pause names the origin of the tab or window the page opened when the browser shows its address (always in
Firefox, which shows the add-on every tab's address with `tabs`; in Chromium, site access to that origin or **Allow on
all sites**): `childOrigin` in the request view and in the paused result, with
the untrusted page text (`page opened: …`), since the page chose it; `needs.message` only says where to find it. It
is the origin only, never the path or query, redacted like any reported URL. A window that opens on `about:blank`
first is reported once its page shows, within 10 s, for the same lease. Ask the user and request that origin up front
(a sign-up or sign-in window on another host, for example), or add it to the same request
([More on the same request](#more-on-the-same-request)); or approve **Act** for a child on an approved origin.

### More on the same request

An agent that needs more than the user approved asks on the request it holds, never with a new one:
`fai_browser_open` with its `requestId` and a higher `mode` (as `needs.level` says) and/or `origins` the
request does not cover yet (the origin a `cross_origin`, `origin_changed` or `child_tab` result names).
The request keeps its id, tab, page and lease; nothing is granted until the user's click. Use approves one task tab; Act approves multiple task tabs.

- **Daemon.** `POST /v1/requests/:id/ask {mode?, origins?}` (client `ask(requestId, body)`). A pending request
  may be on the user's screen, so it never grows: asking more on one creates its successor with everything
  (the answer's `requestId`, `replaced`: the old id; the successor's view names it as `replaces`), and the old one
  expires as `replaced` ("This request was replaced by a newer request."), so a click on its card approves nothing;
  the task tab FAI opened for the old one closes, so only the successor's page waits. The successor takes the old
  one's standing terms (supplied values, forbidden labels and note, allowed URLs), its last named task and its seen
  addresses; the MCP server moves the call budget used so far to it and puts one trusted line first in the result:
  `requestId <new> replaces <old> (it was still waiting for approval, ...). Use <new> from now on.` A `requestId`
  named with origins gets a new request instead when that request cannot take more: it ended (released, expired,
  denied), the daemon no longer knows it, or it is live in another browser than the call's `browser` names (it stays
  open there). The line says which: `requestId <new> is a new request: <old> had ended | FAI Browser no longer knows
  <old> | <old> is in another browser than the one this call named (it stays open there), so nothing of it carries
  over ...`. These are the only cases in which an open with a `requestId` returns another id. Terms an open attaches
  to a request its successor has already replaced (two opens racing on a pending request) are added to the
  successor too. On an approved request (active or paused) it records `ask {id, level, origins,
  access, at}` in the request view and answers `asked: true`: `origins` the request does not cover yet,
  `access` exact origins it lists that the extension cannot follow yet (no host access; the browser's site
  access is what is asked for). Origins are validated as for a new request (at most 10 in all); a domain root
  is refused on an approved request (`422 ask_root`: ask for the exact origins, which a frame list or
  `leftOrigin` names). A second ask while one waits replaces it, with both, under a new `id`. `POST /v1/wait
  {requestId, ask: true}` also waits while the ask is open. Without `requestId` the MCP server still opens a
  new request for origins the latest one does not cover.
- **Approval.** On an active request the ask joins the approval window of the tab its lease is on, with any
  action approvals pending there, as one list with one **Approve** and one **Deny**
  ([Combined approvals](#combined-approvals)); while it waits the agent's session is paused. On a paused request it
  shows as an **AGENT ASKS FOR MORE** card (the request window opens for it once; the
  badge counts it): "Same task and tab: add `<origin>` · allow `<level>`", with direct **Use** and **Act**
  approval buttons and **Decline**. Invited tabs show it too. Approve asks the browser for site access to the asked exact origins
  inside the click, then sends the lease message with `ask: true` and the `askId` the card showed: the daemon
  applies only that exact ask (a changed or missing id is refused with `ask_changed`, nothing granted, and the
  card shows the current ask, marked "Updated" with its Approve held for a second), adds the origins and raises the
  request's mode, then
  re-approves the active lease in place (same `leaseId`; level, origins and tab mode updated, the worker's
  session keeps its tabs and page) or, for a paused request, binds the approved tab as a resume. A lease
  message without `ask` never applies an ask. Decline (`deny {requestId, ask: true}`) clears it and keeps the
  request as it was.
- **Following an added origin.** A lease's other exact origins are followed when the extension holds host
  access to them (the request modal's approval, or the ask card's, asks for it): the worker reports them as
  the observation's `reachable`, the runtime then offers links and `url` acts there (only to origins the lease
  lists; without the field nothing changes), page.js lets a link go there, and the session moves with the tab.
  Without host access (a toolbar-only approval in Chromium) such a link is not offered, and a `url` act there
  says the site is approved but not accessible yet (an ask for it is a site-access ask). Approving a request
  with several exact sites therefore lets the agent move between them in the tab: the request card says so.
- **Results.** The open that asked returns the page once the user approved. If the user did not answer within
  the call it returns `needs_user` / `ask_pending` (relay; the ask stays open); after a Decline, once,
  `needs_host` / `ask_declined` (`next.kind: "observe"`: continue at the granted level). An answer after the call
  ended wakes the agent: `approved`, or `ask_declined` after a Decline, or the bundle's wake when the ask shared a
  window with action approvals ([Combined approvals](#combined-approvals)).

CLI equivalents are `act --request ID --open-tab URL --revision R` and
`act --request ID --tab t0 --revision R`; the SDK accepts `client.act({requestId, openTab, ...})`.

### Frames

A **same-origin** frame (depth 1) is read as part of the page, as before. A **cross-origin** frame is read only when
its own origin is one the request approved: one of its exact `origins` (or the tab's origin), or with an approved
domain root an https origin under that root, and only when every frame above it was read too (nested frames up to
four levels, at most eight frames per page). Every other frame stays unread: nothing of its text, controls or
screenshot boxes is used, and it is only named.

- **How.** `page.js` lists each cross-origin frame it sees as a slot (its position in `window.frames`, its box in the
  viewport, the origin its element's `src` names) and never reads it. The worker
  ([extension/frames.js](../extension/frames.js)) asks the browser which frames the extension can reach (one
  `scripting.executeScript` with `allFrames`: a probe that returns each frame's own origin and path, nothing else; no
  `webNavigation` permission), runs the same `page.js` in each approved frame (pinned to its document) and merges the
  result: text after the page's, blocks after its blocks, controls with ids `f<n>.<id>` (`frame: "f<n>"`,
  `frameOrigin`, bounds moved into the top viewport), a frame's cookie dialog or popup when the page has none, and
  the union of the warnings. Frames get up to half of the 100-control cap (more when the page leaves room) and up to
  half of the 200 blocks; text is capped at 12000 characters in all. Structured records and derived views come from
  the top document only. Every frame call is bounded, so a busy or hung frame never holds a command or a screenshot:
  a probe gets 2 s (one that does not answer leaves the frames `unavailable`, and a screenshot boxes the frame whole
  and is taken again, then withheld), a read 3 s, and an act fails as `timeout` once the frame has not answered for
  6 s and a further 2 s probe.
- **One revision.** With frames read, the observation's revision stands for the page and every frame
  (`<page revision>.<n>`). An act on `f<n>.<id>` runs in that frame on the frame's own revision; the worker first
  probes the frame again: gone or on an origin the request does not approve, `cross_origin` (nothing runs, the
  session stays active); another document on an approved origin, `stale`. It also looks at the page again (one cheap
  read of the top document): a page whose revision changed since the observation is `stale`, and the frame runs with
  the page's current facts (a page that turned into a checkout makes the frame's "Continue" a purchase). An act on a
  page control (click, Enter in a field, a key, a select, a fill, an upload; not a hover) first takes one cheap look
  at each frame read, for the same reason. A
  frame document the browser no longer has when the act is injected is never reported as done: the frame is probed
  again (`stale` or `cross_origin`). In the frame, `page.js` checks again that
  the frame and every ancestor the browser names (`location.ancestorOrigins`, Chromium) are on approved origins. A
  link that would navigate the tab from a frame (`_top`) must stay on the tab's approved site; a link that navigates
  the frame must land on an approved origin. A frame-local navigation is waited for (3 s cap), then the whole page is
  observed again.
- **Same protections.** The frame runs the same page script with the same level, `forbid` list, Approve gate, secret
  redaction, vault and consent detection. An Approve card for a frame control names the frame's own origin "in a frame
  of" the page, and the approval is bound to that origin (a secret's cross-site warning compares with it). One page context covers the tab: a purchase page, a password or payment
  field, or a credentials page in any document (page or frame) applies to every document (a "Continue" in a frame
  of a checkout page is a purchase control; a search submit is not a safe submit when a frame holds a password
  field). One that no longer applies anywhere is dropped again, and the documents are read again without it.
  Screenshots place each read frame's own boxes (secrets and fields) by where the frame is at the capture: the page
  script names every cross-origin frame's current box by its current position in `window.frames`, and the worker finds
  each read frame again by its frame id (its current position, origin, document and size), never by the position it
  had (removing an earlier frame, as ad rotation does, shifts every later one). The frames are asked in parallel within
  one 2 s cap. A read frame that does not answer, a box whose frame is not the one read there, and **every
  cross-origin frame, `<object>` or `<embed>` that was not read** are boxed whole, so nothing of them shows; frames
  past the slot and frame caps, deeper than four levels or not found in `window.frames` are boxed by the page script
  itself. A read frame that moved more than 2 px between the queries before and after the capture, that changed size,
  or that no query can place, makes the capture be taken again, then withheld.
  Strict mode still boxes every cross-origin frame. A frame whose own size does not match the box `page.js` saw at its
  position (the page moved its frames in between) is not read (`unavailable`), and an opaque (`null`) ancestor refuses
  every call in the frame. A point click on a frame is refused as
  `point_frame`: name the frame control's action id instead.
- **Results.** `frames` lists the page's cross-origin frames: `{id: "f1", origin, read: true}` for the ones read and
  `{origin, read: false, reason}` for the others, `reason` one of `not_approved` (the request does not list the
  origin), `no_access` (it does, but the browser gives the extension no access to it), `sandboxed` (an opaque
  origin), `limit` and `unavailable`. `declared: true` marks an origin only the frame element's `src` names (the
  browser did not report one). Every origin there is page content (a page chooses its frames): `frames` sits with the
  untrusted page text, and the trusted `next` only counts the unread frames and says to ask the user and call
  `fai_browser_open` with their origins added; check them with the user first. Any unread frame keeps the
  `cross_origin_frame` warning. Origins are all a result ever carries of an unread frame.
- **Browser access.** The extension needs host access to the frame's origin. Approving in the request modal asks
  the browser for the tab's host and the request's other exact origins in one prompt (at most 10 of them; the ones it
  adds are removed again when the session ends; a list it cannot ask for falls back to the tab's host alone); "Allow on all sites" covers every origin. A toolbar-icon approval grants `activeTab`, which covers
  the tab's own origin only, so approved frames on other origins come back as `no_access`: approve from the request
  modal instead. Firefox: the same code path (`frameIds` in place of document ids, no `ancestorOrigins` check) is
  untested.
- **Example: Microsoft Entra admin center / Azure portal.** The content blades are cross-origin frames on separate
  portal-hosting origins. Observe once with the portal's origin: `frames` names the blade origins (`not_approved`).
  Then request them up front, together with the sign-in origins, for example `origins: ["https://entra.microsoft.com",
  "https://login.microsoftonline.com", <the blade origins from frames>]`. The exact blade hosts vary by portal and
  tenant; take them from `frames`, not from this page.

### Dev logs and JavaScript dialogs

**Test site only.** A session granted at `testing` (every origin listed under Test sites) registers
`extension/devhook.js` in the page's own world and `extension/devlog.js` beside `page.js`, at
`document_start` for its origins (`scripting.registerContentScripts`, `world: "MAIN"`; Firefox 128+ has
the same), and injects both into the page open then. Nothing is registered at any other level, and the
registration goes when the session stops. The hook wraps `console.error`/`warn`, `fetch`,
`XMLHttpRequest`, `alert`, `confirm` and `prompt` in the page's world: **the page can see it and can
forge what it reports**, so it is acceptable only on the user's own test sites, and everything it
reports is untrusted page text, redacted like the page.

- `fai_browser_observe {logs: true}` returns `logs [{kind, text, method?, url?, status?}]` since the
  last read: console errors and warnings, uncaught errors and unhandled rejections, and fetch/XHR
  responses with status >= 400 or a network failure (method, URL without its query, status; never a
  request or response body or header). At most 50 per read (`logsDropped` counts the rest). Below
  `testing` the observe carries the warning `logs_need_testing` and nothing is read.
- **Dialogs.** `alert`, `confirm` and `prompt` never block on a Test site: each is answered at once,
  dismissed unless `act {dialog: "accept" | "dismiss", text?}` armed the answer for the next one (once,
  within 60 s; `text` is a prompt's value). The result after it shows `dialog {kind, text, answered}`.
  Accepting after a dialog whose text names a delete or purchase asks **Approve once** (kind `dialog`;
  the card shows the dialog's text). Below Test site no hook exists: a native dialog blocks the page,
  and a page call that stops answering (a one-line probe after 6 s gets no answer within 2 s) fails as
  `js_dialog` (`needs_user`, relay: the user answers it, then observe). No `debugger` permission is
  involved.

### Uploads

An `<input type=file>` is offered from `full` (Act and Test site) as `upload a file to "<label>" (act
with path) (asks the user)`; a styled picker that hides its input is offered at its label. `act
{actionId, path, revision}` names a file in the host's workspace: the MCP server resolves `path`
against `FAI_WORKSPACE` (else its own working directory, the project the host runs in) through every
symlink and refuses anything outside it (`..`, an absolute path elsewhere, a symlink that leads out),
anything but a regular file, and files over 10 MB. The daemon reads that real path again (same size)
and sends the bytes to the extension only. Every upload asks **Approve once**, whatever the settings:
the card shows the file name, its size and the site that receives it, and the approval binds to that
name and size (the worker checks the bytes it got against them). `page.js` delivers it as a user's pick
would (`DataTransfer`, the input's `files`, then `input` and `change`). Results, traces and the audit
log keep the name and size only.

CLI users use `request-tab`, `wait`, `observe` (`--capture last` for a screenshot), then `act`. The
installed [skill](../skills/fai-browser/SKILL.md) describes the loop.

## The daemon

The MCP server drops its cached connection after any transport failure. A refused connection proves the call never arrived: status, creating an open request and observe reconnect once with auto-start and retry that request. Before retrying request creation, the server validates or re-establishes the owning session on the new service. An act is never replayed, and a connection lost after sending is never retried automatically: check `fai_browser_status`, then `fai_browser_observe` before choosing an action. A restarted service forgets requests; call `fai_browser_open` again with origins, reason and task, without the old requestId, when status or `unknown_request` shows it is gone. If reconnecting fails, `next` is `stop` with `retryable: false`; an interrupted call instead gives recovery guidance with `retryable: true`.

One long-lived daemon on `127.0.0.1:4318` owns tab requests, leases, acts, traces, retention and the pairing secret. The CLI, the MCP server and the SDK client start it automatically on first use, so you rarely touch it:

```sh
node src/cli.js daemon status            # running?, extension connection, open requests and runs
node src/cli.js daemon logs --lines 50   # JSON lines; never contains keys, secrets or page text
node src/cli.js daemon stop | start | restart
node src/cli.js daemon                   # run in the foreground (what auto-start spawns)
```

State lives outside the checkout, in per-user directories. **Settings** (`.env.local`, the optional `config.json` with retention, request TTL, thresholds, `guardrails`, `budget`, `updateCheck`, and the native host launcher) go to `$XDG_CONFIG_HOME/fai-browser` (default `~/.config/fai-browser`) on Linux, `~/Library/Application Support/fai-browser` on macOS and `%APPDATA%\fai-browser` on Windows. **Runtime state** (`client-token`, created by the daemon on first start and sent by clients as a bearer token, `daemon.json`, `daemon.lock`, `daemon.pid`, `logs/daemon.log`) and `artifacts/` go to `$XDG_STATE_HOME/fai-browser` (default `~/.local/state/fai-browser`) on Linux, the same Application Support directory on macOS and `%LOCALAPPDATA%\fai-browser` on Windows. `$FAI_HOME` puts all of it in that one directory instead; under `node --test` without `FAI_HOME` a per-user temporary directory stands in, so tests never touch the real settings. Every CLI command except `install`, `uninstall`, `install-native` and `uninstall-native` starts the daemon when it is not running (on Windows through WMI, `Win32_Process.Create`, so it runs outside the caller's job object and holds none of its handles: Firefox kills its pairing helper's job when the helper exits, and an inherited pipe would keep an agent's command waiting; its startup output goes to `logs/daemon-start.log`, a start that exits with an error is `port_in_use` at once, and the start may take up to 15 s); `--no-auto-start` makes it fail with `daemon_unreachable` instead. `--port N` (or `FAI_DAEMON_PORT`) selects the daemon port everywhere; a port other than 4318 also needs `host_permissions` in `extension/manifest.json` for the HTTP fallback (the native host tells the extension the port). `fai-browser serve` is a deprecated alias for `daemon`.

A tab request (`POST /v1/requests`) may carry `url`, the page the extension opens when the user approves: an http(s) URL on one of its `origins` (at most 2048 characters; off the origins is `422 origin_not_granted`). Without it the daemon uses the first exact origin's root, else `https://<root>/` for a request with only domain roots (the site may redirect that apex to www). Every request view (`GET /v1/requests`, `/v1/wait`, the extension's request list) has `url`. The same client instance (the whole `X-Fai-Client` header, `<name>/<instance id>`: one MCP server, SDK client or CLI run) repeating an identical request (same origins, `mode`, `reason`, `instruction`, `url`, `ttlMs` and `browser`, pinned or not) while its earlier one still waits for the user and has not expired gets that pending request back (`200`, `repeated: true`) instead of a second request, task tab and request window. Another instance (another agent session, a second CLI `request-tab` run, a client without an instance id), or the same instance under another `X-Fai-Session` owner session, always gets a request of its own. The MCP server fills it from the first `allowedUrls` entry on the origins, else the first URL the task names after a navigation verb ("Open https://...") on the origins; the CLI does the same from `--origin` and `--instruction` (it has no `--url` flag).

A paused request nobody is expected to continue is `stale` in its view (status, `wait`, the extension's list): `newer_request` when the agent that made it (the same `X-Fai-Session` owner session, else the same client instance) has asked for another tab since (a newer request that ended without ever being approved, denied, cancelled or expired, does not count), or `idle` when no live agent session owns it and nothing used it for 5 minutes since it paused (`STALE_IDLE_MS`; a CLI `wait` counts as use). A paused view also has `pausedAt`. Stale requests stay resumable and releasable, but the popup folds them under **Older paused tasks** and does not count them in its `Ⅱ` badge, and `fai_browser_status` lists them (`stale (newer_request)`) and its `next.text` names this session's own for release (a paused relay for a stale request tells the user to unfold Older paused tasks); a paused invited tab is never stale while its invite is open (`fai_browser_release`). Approving the newer request in the same browser releases a stale one anyway (one lease per browser).

| Variable | Meaning |
|---|---|
| `FAI_HOME` | One directory for everything (`.env.local`, `config.json`, the daemon state files, `artifacts/`) instead of the per-user settings and state directories |
| `FAI_DAEMON_DIR` | Separate directory for the runtime state (`daemon.lock`, `daemon.json`, `daemon.pid`, `client-token`, `logs/`), so a test or benchmark daemon can run next to yours |
| `FAI_DAEMON_PORT`, `FAI_BRIDGE_PORT` | Daemon port (the first one set wins; default 4318; `0` = any free port, clients read `daemon.json`) |
| `FAI_BRIDGE_SECRET` | Pairing secret that overrides `.env.local` for this daemon and is never saved (benchmarks, tests) |
| `FAI_EXTENSION_ID` | Only for a re-keyed manifest; the pinned ID is the default |
| `FAI_CLIENT_TOKEN` | Client token to send instead of reading `client-token` |
| `FAI_DAEMON_START_TIMEOUT_MS`, `FAI_DAEMON_IDLE_MS` | Auto-start wait (default 5000); idle shutdown (default 0 = never) |
| `FAI_MCP_MAX_CALL_MS`, `FAI_MCP_CLIENT_NAME` | MCP per-call deadline (default 45000); client name shown in the popup (default: the host's name) |
| `FAI_MCP_APPROVAL_WAIT_MS` | How long one MCP call waits for the user to approve its tab request (and, at most 120 s, how long `fai_browser_act` waits for an Approve click: [Approve gate](#approve-gate)), on top of the call deadline (default 60000, or `FAI_MCP_MAX_CALL_MS` when that is set higher; in 45 s daemon waits): a call lasts at most this plus `FAI_MCP_MAX_CALL_MS`, 105 s by default, under the `tool_timeout_sec = 120` that `install --host codex` writes (Codex's own default is 60 s; Claude Code's `MCP_TOOL_TIMEOUT` defaults to about 28 h, OpenCode's to 12 h). Then the result is `needs_user` / `select_tab` |
| `FAI_MCP_REGISTRY`, `FAI_WAKE`, `FAI_CODEX_BIN` | `FAI_MCP_REGISTRY=0`: the MCP server does not register as an agent session (no invites to it, no wakes); `FAI_WAKE=0`: registered but never woken; `FAI_CODEX_BIN`: the `codex` used for `codex queue` (default: `codex` on `PATH`). See [Invites and wakes](#invites-and-wakes) |
| `FAI_LEASE_TIMEOUT_MS` | How long `run`/`step` wait for the user's approval (default 120000) |
| `FAI_WAIT_DAEMON_GONE_MS` | How long `wait --until active` rides out a daemon that does not answer before it ends as `unknown`/`daemon_gone` (default 30000) |
| `FAI_RETENTION_MAX_RUNS`, `_MAX_BYTES`, `_MAX_AGE_MS` | Retention limits (see below) |
| `FAI_UPDATE_CHECK` | `0` (or `false`, `off`, `no`) turns off the daily check for a newer release ([Updates](#updates)); `update --check` still checks when you run it |

### Approval events

Every approval surface the extension shows and every approval attempt that fails leaves one `approval` line in `daemon.log` (and no `hub_event` line besides), so an Approve that did nothing can be traced: `{"event":"approval","requestId","surface","step","reason","origin","browserId"}`. Codes only: no URL beyond the origin, no page text, nothing the user typed; the daemon drops a field that is not a plain code, request id or origin (`approvalEvent` in `src/bridge.js`). The extension sends them as `approval` messages (WebSocket, or `POST /approval` on the HTTP fallback), best effort; while it is not connected the newest 20 wait and go out after the next hello. A refusal that repeats without a new click (the modal preparing its approval again) is logged once per request, surface and reason.

| Field | Values |
|---|---|
| `surface` | `page_modal` (the request modal, `arm.html`), `toolbar` (approval from the armed tab’s toolbar), `popup` (the toolbar popup), `window` (the request window) |
| `step` | `shown` (the modal rendered the request; the popup or window opened with it waiting), `attempt` (a Use or Act approval click), `waiting` (the browser's site-access prompt has not answered after 5 s), `failed`, `approved`, `denied` (Deny or Release, with the surface it came from; `reason: ask_declined` when it declined only the agent's ask on an approved request) |
| `reason` (on `waiting` and `failed`) | `site_access_pending`, `site_access_timeout` (the click was given up after 45 s), `popup_no_outcome` (a popup or window click whose `start`/`open` never came), `ask_no_outcome` (the same for an ask card's Approve; logged only), `site_access_denied`, `site_access_request_threw`, `page_not_loaded`, `still_loading`, `moved_on_site`, `moved_away`, `page_changed`, `not_waiting`, `arm_expired`, `stale_approval`, `request_changed`, `not_confirmed`, `level_not_asked`, `testing_not_listed`, `not_http_page`, `not_connected`, `prompt_window_failed`, a daemon refusal code (`request_not_pending`, `origin_not_requested`, ...), else `error` |

A `failed` event changes how the agent is told to approve a pending request only when it says something the user can act on (`APPROVAL_REMEDIES` in `src/daemon.js`): `site_access_timeout`, `site_access_request_threw`, `page_not_loaded`, `still_loading`, `moved_on_site`, `prompt_window_failed`, `not_confirmed`, `popup_no_outcome` and `error` set `approval: "toolbar"` ("the last approval attempt in the browser did not complete, so click the FAI Browser toolbar icon on its task tab once that tab shows the site"); `site_access_denied` (the user declined the browser's prompt) sets `approval: "declined"` ("the user declined the browser's site-access prompt for it, so nothing was approved; only if they want to continue, they approve again ... and allow site access"). The request view then carries `approvalIssue {surface, reason, at, remedy}`. Any other reason (a stale approval the modal retries itself, a request that changed) is only logged. A new `attempt` or an `approved` event clears it.

### Several browsers

The extension may be paired in more than one browser at a time (say the signed Firefox add-on and an unpacked
Chromium, or two Chrome profiles), all with the same daemon and pairing secret. Each install keeps a random browser
id in its extension storage (`browserId`, created once) and sends it with every connection: the `browser` parameter
of the WebSocket URL, the `X-Fai-Browser` header of every long-poll call, and `hello.browser {product, name,
version}`. Origins and the secret are checked per connection exactly as before, and an id is bound to the extension
Origin it first came from (kept in `browsers.json` in the state directory with the browser's last use): a claim of a
known id from another Origin is refused (WebSocket close `4004`, HTTP `403 identity_refused`). The refused extension
gives up its own claim once: it creates a new id and connects again; refused a second time, it stops and its popup
says so until opened again. Status then shows `extension_identity_refused` (how many connections, and when last) for
ten minutes. The daemon remembers the 64 ids it saw most recently, dropping disconnected ones first. Extensions are
never sent another browser's id or lease: their request list marks each request `browser {product, name, mine}`,
keeps `lease` only on the browser's own requests, and lists the connected browsers as `{product, name, self}` (two
with one name read "Chrome" and "Chrome (2)"); agents see ids and leases in status.

**Legacy extensions.** The 0.5.0 Firefox add-on and older unpacked builds send no id and are known by their extension
Origin (unique per Firefox install; shared by Chromium-family browsers that load the same unpacked extension). They
connect side by side with other browsers without fighting, but see only the requests meant for them, with no **Open
here**, until they update (the next release's signed add-on carries it). Two legacy Chromium-family builds of the same
unpacked Origin still count as one browser and can replace each other; `extension_flapping` shows it.

- **Connections.** The hub keeps one connection per browser, each with its own socket or long-polls, outbox and
  liveness. A newer connection of the same browser (a restarted service worker) closes the old socket with `4003`,
  and the extension never reconnects on `4003` (until the popup opens, or after five minutes), so two copies of one
  profile swap the connection at most on each popup open or every five minutes; a superseded socket that had said
  hello and lived over 10 s adds the warning `extension_duplicate_identity`. A connection of another browser never
  closes anyone. Before 0.6 every new connection closed the previous one with `4000`, whatever the
  browser, and two paired browsers replaced each other about twice a second (issue #9); the extension now backs off
  on repeated `4000`s from such an older service (at least 4 s, then 8 and 15 s) and its popup says another browser
  keeps taking the connection. A connection only resets its backoff after lasting 10 s.
- **Which browser a request opens in.** A new tab request waits in the browser the user used FAI in most recently:
  the last approval, popup open or toolbar click there (the extension's `used` message); never used, the one connected
  last. An agent may name one: `browser` on `fai_browser_open`, `request-tab --browser` and
  `POST /v1/requests`, matched (case-insensitive) on the product the extension reports (`firefox`, `chrome`,
  `chromium`, `edge`, `brave`, `opera`, `vivaldi`), its name, or a browser id from status. A browser that is not
  connected is refused with `409 browser_not_connected`, whose message names the connected ones ("Connected: Chromium
  (chromium), Firefox (firefox)"). When a request's browser has been gone longer than the disconnect grace (3 s), a
  request nobody named moves to the one used last; one the agent named, or the user moved with Open here, waits a
  minute first (a laptop sleep or a service restart moves nothing). It then gets `browserNote` ("Firefox disconnected;
  the request now waits in Chromium."), which the agent's approval hint repeats, until the user moves or approves it;
  with no browser connected it waits for the first one. The last
  use survives a daemon restart or update (`browsers.json`).
- **Every popup lists it.** Only the browser a request waits in opens its request window or task tab and shows the
  `?` badge. Every other connected browser's popup lists it as **In another browser** with **Open here**, which moves
  it there (the `move` message; the request then stays in that browser). Deny works from any of them.
- **Leases belong to a browser.** The approval binds the lease to the browser that approved it; every command, cancel
  and `lease_update` for it goes to that connection only, and a status or `lease_level` from another browser is
  ignored, as is a result or screenshot from a connection the command was not sent to; Release (Deny on a paused
  request) works only in the browser that holds the tab. One active lease per browser: approving a second request in
  the same browser supersedes the first there,
  while a tab in another browser keeps running. A browser that disconnects, or whose worker restarts (a hello without
  a session), pauses only its own leases (`disconnected`, `session_inactive`).
- **Where it shows.** Request views carry `browser {id, product, name}` (the browser that holds the tab, else the
  one it waits in) and `lease.browserId`; receipts' `permissions.browser` and the direct result's `granted` line name
  it. `daemon status`, the CLI `status` and `fai_browser_status` list every connected browser under
  `extension.browsers` (and every known one under `browsers`): `id`, `product`, `name`, `version` (the extension's),
  `browserVersion`, `transport`,
  `connectedAt`, `lastSeen`, `lastUsedAt`, `closesLastMinute` and its `leases`. A browser whose connection closes more
  than 8 times in a minute adds the warning `extension_flapping: <name> (<id>) lost its connection N times in 60 s`
  (and logs `extension_flapping` once), so a reconnect loop is never silent again.
- **Settings.** Each browser's popup settings stay its own: the per-request budget, "Open requested pages right away"
  and the Approve gate's asks apply to the requests that browser holds or awaits (the browser used last when a request
  has none yet), and so do its Permissions, test sites and secret redaction. Status shows the budget of the browser
  used last.

### Updates

FAI Browser tells you when a newer **tagged release** of [jedbjorn/fai-browser](https://github.com/jedbjorn/fai-browser/releases) is out and installs it only on your click or command; it never tracks `main` and never installs on its own.

```sh
node src/cli.js update --check   # look now and print the update view (installs nothing)
node src/cli.js update           # install the latest release into this git checkout
node src/cli.js update --main    # development clone: GitHub's main, then refresh and restart the service
```

**The check.** The daemon asks `GET https://api.github.com/repos/jedbjorn/fai-browser/releases/latest` (GitHub leaves drafts and prereleases out; a draft, prerelease or a tag other than a plain `vX.Y.Z` counts as no release) 30 s after it starts when the last check is more than a day old, then about once a day (after a failure, again after an hour; after a rate limit, after GitHub's reset time, at most a day away; a last check dated in the future counts as due). When the release is newer than `package.json`'s version, one more GET (`/repos/jedbjorn/fai-browser/commits/<tag>`) asks which commit the tag names (always the tag itself, never the release's `target_commitish`). Both requests are plain https: `User-Agent: fai-browser-update-check`, no token, no cookie, nothing about you or your machine, `If-None-Match` with the cached ETag, a 10 s timeout, no redirects. Nothing of the answer is kept but the tag, its version, the commit and the publish time; the release notes link is built from the tag. A failure only sets `status`, and a check stopped by a daemon shutdown records nothing. The result is cached in `update-check.json` in the runtime state directory (next to `daemon.json`), so the CLI and the daemon share it. Off: `FAI_UPDATE_CHECK=0` or `"updateCheck": false` in `config.json`; under `node --test` the daemon never checks unless a test asks it to.

**Fallback: `git ls-remote`.** When the anonymous API answers 404 (a fork without releases, or a repository it cannot see), a git clone falls back to `git ls-remote --tags <remote>` on the clone's own remote that is `github.com/jedbjorn/fai-browser`, with your own git credentials (ssh agent or credential helper; FAI stores and reads no token), never prompting (`GIT_TERMINAL_PROMPT=0`, ssh in batch mode unless you configured an ssh command for git), with a 30 s timeout and the same scrubbed environment as every updater git call. Every updater git call runs in a process group of its own, and a timeout kills the whole group, so no ssh or credential helper is left behind. When the API keeps answering 404, the automatic check runs this fallback about once a day, **using your ssh agent or credential helper in the background**: an agent that confirms each use (1Password's ssh agent, `ssh-add -c`, a FIDO key that wants a touch) may then ask once a day. `FAI_UPDATE_CHECK=0` or `"updateCheck": false` in `config.json` turns the automatic check off; `node src/cli.js update --check` still checks when you run it. It takes the highest plain `vX.Y.Z` tag and, for an annotated tag, its peeled commit (`^{}`). That path cannot see drafts or prereleases, so **only final releases may get a `vX.Y.Z` tag** (prereleases use `vX.Y.Z-rc.N`, which never counts). `source` says which path found the release (`api` or `git`); the notes link is still built from the tag. A fork or a clone with no remote of that repository has no release there: `not_found` (`update` says `no_release`, exit 0), as when no tag matches. A real git failure (network, credentials, timeout) is `error` with `git_failed`.

**Where it shows.** `node src/cli.js status`, `daemon status` and `fai_browser_status` carry `update`:

| Field | Meaning |
|---|---|
| `enabled` | the automatic check is on |
| `installable` | this copy is a git clone that can update itself; false (an npm install): the popup says to update the way you installed it and shows no button |
| `installer` | this copy was put in place by the Windows installer (a `.fai-install` marker in the package folder): it updates by running the install command again, which the popup says, and `update` refuses with `not_git` and that hint |
| `source` | `api` or `git` (see above), null before a check |
| `current`, `latest`, `tag` | this version; the latest release's version and tag (null before a check or when there is none) |
| `available` | `latest` is newer than `current` |
| `notesUrl` | `https://github.com/jedbjorn/fai-browser/releases/tag/<tag>` when available |
| `checkedAt`, `status`, `error` | last answered check; `never`, `ok`, `not_found` (no published release), `error` (`network`, `timeout`, `http_<status>`, `bad_json`, `git_failed`) or `rate_limited` |
| `install` | the last install: `{state: running\|succeeded\|failed\|rolled_back\|up_to_date, from, to, at, step, error, message}`, or null |

The extension popup shows **Update available vX.Y.Z** with a **Release notes** link and an **Update** button; `fai_browser_status` adds one line telling the agent to tell you, never to update itself. At the bottom of the popup's **Advanced** section, **Version** shows this extension's version (and the FAI service's, when it differs) and a **Check for updates** button: it asks the daemon to check now (a check younger than a minute, or a rate limit, is reused; installs nothing) and says the result: up to date, a newer release (installed from the Update card), or why the check failed, with when it last checked.

**Installing** (the popup's Update button, or `node src/cli.js update`). The popup's click reaches the daemon only over the extension's paired channel, and there is no client-API route for it, so an agent's MCP call cannot start an update; an agent with a shell can run `node src/cli.js update` like any other CLI command, the same trust the CLI already has (it could run `git pull` just as well), and every refusal below still applies. On the click the daemon starts `node src/cli.js update --tag <tag>` in its own process (the update restarts the daemon) and at once creates `update.lock` (exclusively; when another update took it in the meantime, the child just started is stopped and the click is refused with `update_running`) and a `running` install record for it, so a second click finds the update running; an updater removes the lock only while it still names its own pid. **While an update runs the daemon refuses new tab requests** (`POST /v1/requests`: 503 `update_running`, "retry in a minute") **and tab approvals** (the popup shows the same reason), since the restart would cut such a task off. A lock or running record whose process is gone is stale, and so is one whose pid now belongs to another process: on Linux the record keeps the process start time (`/proc/<pid>/stat`) and compares it; elsewhere a record older than 45 minutes counts as stale.

1. **Refusals, before anything changes** (each prints what to do instead, and the popup shows it): a tab lease is active or paused (`lease_active`); the package is not a git clone (`not_git`: an npm install updates with npm); no remote is `github.com/jedbjorn/fai-browser` (`wrong_remote`); tracked files have local modifications (`dirty`; the updater never stashes, resets or discards them); the checkout is on a branch other than `main` (`other_branch`); `main` has commits its upstream lacks (`unpushed`); another update runs (`update_running`). An error of git itself here (a corrupt index) is reported with its own reason as `failed`, "Nothing was changed".
2. `git fetch --tags <remote>`, then the tag must name the commit the release names (from the API's `/commits/<tag>`, or the `ls-remote` peeled commit) and its `package.json` must carry the release's version (`tag_mismatch`, `tag_missing`), and the checkout's commit must be inside the release (`not_fast_forward`). A checkout already at the release commit is not moved or installed again.
3. **The move.** On `main`: fast-forward `main` to the tag's commit (`git merge --ff-only`). On a detached HEAD (an earlier update or a clone of a tag): check the tag's commit out, detached. Never any other branch. When git refuses (an untracked file in the way) nothing moved: `move_failed`.
4. **Best effort:** `npm ci --include=dev --ignore-scripts` only when `package-lock.json` changed and `node_modules/` exists. The runtime has no npm dependencies, so a failure is a warning in the result and the record (run `npm ci` yourself for the development tools), never a rollback.
5. The new version's refresh, `node src/cli.js update --finish`: the native messaging host launcher and the manifests that already exist, and the skill in each user-level skill directory an earlier `install` wrote (`~/.claude/skills/fai-browser`, `~/.agents/skills/fai-browser`; symlinked or foreign skills are left alone; a project-level install is not discovered, its version marker says to re-run `install`). Settings, keys and the pairing secret are never changed, printed or asked for (the manifest names the extension ID it already names).
6. The daemon restarts and must come back with the new version. **Right before it stops the daemon the updater reads the leases again**: a tab approved in the meantime (only a race gets past the gate above) rolls the update back without stopping the daemon, so that task keeps its tab (`lease_active`, "update again when it is done"). A Chromium-family browser then reloads the extension by itself (`chrome.runtime.reload()`, once per new service version, never during a session), so `extension/` loaded unpacked runs the new files. Restart your coding agent to load the new MCP server and skill.

A failure in steps 5 and 6 rolls back: `main` goes back with `git reset --keep <previous>` (only when `main` is still at the release commit; `--keep` refuses to touch a file with local changes), a detached checkout checks the previous commit out, then the refresh runs again for the old version, and the old daemon is started again only when the update had sent it a shutdown (after a refresh failure, or a restart that stopped at the lease check, the old daemon never stopped and keeps running); `node_modules/` is left as it is. The result and the popup say `rolled_back`, or `failed` with the reason when the rollback itself failed. From the move on, the install record names the release commit and the commit before it. An update that stopped after the move (the updater killed, a failed rollback that left the release checked out, or a resume a held tab refused, which keeps its resume marker) is finished by the next `node src/cli.js update`, but only when HEAD is that recorded commit and the checkout passes the same checks as an install (a git clone of the repository, no local changes, `main` or detached): the refresh and the restart of the version on disk. Anything else takes the normal path, so a checkout that merely says the same version in `package.json` is never "finished". Every run leaves an install record (also `up_to_date` and early refusals), except while another live updater owns it.

**Secrets and environment.** The updater and everything it starts get the daemon's launch environment, without `FAI_BRIDGE_SECRET`, `FAI_CLIENT_TOKEN` or any variable whose name ends in KEY, TOKEN, SECRET, PASSWORD, PASSWD, PASSPHRASE or CREDENTIALS (`OPENAI_KEY`, `AWS_SECRET_KEY`, `SSH_PRIVATE_KEY`), and without `GIT_DIR`/`GIT_WORK_TREE`. git and npm get only an allowlist (`PATH`, home and locale, ssh agent, the credential helper's session bus, `GCM_*` and `GH_CONFIG_DIR`, proxies and CA files, git config location). The restarted daemon reads its key from `.env.local` again, so a key you removed stays removed (a key exported only in the shell that started the daemon is not carried over). Each step goes to `logs/update.log` (events, versions, step names, first lines of git errors with any credentials in a URL removed). Every git, npm and node call is `execFile` with an argument list (no shell); the only values from the network that reach one are a tag matching `^v\d+\.\d+\.\d+$` and a 40-hex commit. `update` prints one JSON line with `state` and exits 0 (`succeeded`, `up_to_date`, `no_release`) or 1 (`refused` with a `code` and `hint`, `failed`, `rolled_back`, `check_failed`). A copy from the Windows installer is not a git clone and is updated by running the install command again ([install guide](guide/install.md#windows)).

**Development clones: `update --main`.** A clone you develop in moves past the release tags (you pull `main`), so the
release update never offers it anything, and a `git pull` leaves the service running the code it started with.
`node src/cli.js update --main` is the one command for that: it takes the tip of `main` on the clone's verified
`github.com/jedbjorn/fai-browser` remote (`git fetch <remote> main`; no release check, no GitHub API) and installs it
exactly as a release (steps 3 to 6 above: fast-forward, `npm ci` when the lock changed, the refresh, the lease-checked
restart, the rollback), with every refusal of step 1 plus `detached` (it moves only branch `main`, never a detached
HEAD or another branch). A clone already at that tip is not moved but still refreshed and restarted, so it also
finishes a `git pull` you made by hand; a failure there has nothing to roll back and reports `failed`. The record says
`Updated to main (<commit>, <version>)` (or `Already at main`). It runs only when you run it: the popup and the daily
check stay on releases. `--main` takes neither `--tag` nor `--check`.

**Firefox.** The signed add-on carries `update_url` (the latest release's `updates.json`), so Firefox updates the add-on itself; the updater updates the clone and the service only. If Firefox has not picked the new version up yet, install the release's `.xpi` by hand from the Releases page. A temporary add-on loaded from `dist/firefox/` needs `npm run build:firefox` and a reload in `about:debugging` after an update.

Recovery hints from MCP, the guide and the launcher select `fai-browser` on `PATH`, otherwise `node` with the
absolute checkout path to `src/cli.js`, quoted for POSIX shells or Windows shells. Windows simple paths are unquoted; paths with spaces use double quotes when they contain no `$` or backtick, otherwise PowerShell single quotes. Installer copies always use the stable `fai-browser` command, even when PATH is absent.

## Coding agents (MCP and skill)

```sh
node src/cli.js install --host claude     # user MCP entry + ~/.claude/skills/fai-browser/
node src/cli.js install --host codex      # ~/.codex/config.toml + ~/.agents/skills/fai-browser/
node src/cli.js install --host opencode   # ~/.config/opencode/opencode.json + plugins/fai-browser.js + ~/.agents/skills/fai-browser/
node src/cli.js install --host pi         # ~/.pi/agent/extensions/fai-browser.js + ~/.agents/skills/fai-browser/
```

Scope defaults to `user` from the FAI package folder and `project` elsewhere for all four hosts, including pi. Pi user scope writes its loader under `$PI_CODING_AGENT_DIR/extensions/` (default `~/.pi/agent/extensions/`) and its skill under `~/.agents/skills/`; explicit project scope uses `.pi/extensions/` and `.agents/skills/` in the current project. `--scope project` explicitly keeps registration in the current project (Claude: `.mcp.json` and `.claude/skills/`; OpenCode: `opencode.json`, `.opencode/plugins/` and `.agents/skills/`). Codex MCP servers are always user-level, while its skill follows scope. The command prints where tools and skills will be visible.

Options: `--scope user` (Claude: runs `claude mcp remove` then `claude mcp add-json --scope user`, as setup does, and installs the skill in `~/.claude/skills/`; a missing or failing Claude CLI exits 1 with a manual command instead of reporting success. On Windows a batch shim uses plain `claude mcp add` arguments, resolving its shell from `ComSpec` or `SystemRoot` when PATH is restricted. A batch shim with `--always-load` is refused before writes or removal, with a PowerShell command to register without that option. If adding fails after successful removal, the error explicitly says the earlier entry was removed. OpenCode: `~/.config/opencode/opencode.json` and `~/.config/opencode/plugins/fai-browser.js`, always under `~/.config`: `XDG_CONFIG_HOME` and `OPENCODE_CONFIG_DIR` are not honoured; skills in `~/.agents/skills/`), `--link` (symlink the skill), `--dry-run` (print planned writes and commands as JSON without registering), `--force` (replace a Codex entry FAI did not write, a foreign skill directory or a foreign `plugins/fai-browser.js`; FAI's own managed Codex block is replaced without it, for example when the node or checkout path changed), `--command-name` (write the bare `fai-browser-mcp`) and `--always-load` (Claude only, see below). It writes absolute `node` and `src/mcp-main.js` paths because the package is not on `PATH`, and adds `FAI_HOME` as server env when set. JSON configs are merged (only the `fai-browser` entry) after a `<file>.bak-<timestamp>` copy; running it twice changes nothing. A JSONC file or a hand-written Codex entry is left alone: the snippet is printed and the command exits 2. Restart the host afterwards.

`node src/cli.js uninstall --host claude|codex|opencode|pi|all` undoes a user-scope registration: Claude Code's entry (`claude mcp remove --scope user`) and `~/.claude/skills/fai-browser`, FAI's managed Codex block (after a `.bak-<timestamp>` copy) and `~/.agents/skills/fai-browser`, OpenCode's `fai-browser` entry, plugin and skill; pi's stamped user loader and shared skill. Skill directories and plugins without FAI's marker, and entries FAI did not write, are left alone and listed under `kept`; it prints `{"uninstalled":[...]}`. On Windows an npm-installed Claude Code (`claude.cmd`) is run through `cmd.exe` for `install` and `uninstall`.

The Claude Code entry is `{"mcpServers":{"fai-browser":{"type":"stdio","command":"/abs/node","args":["/abs/src/mcp-main.js"]}}}`. Claude Code defers MCP tools behind tool search by default, which costs one extra model round trip the first time a session uses them. The server marks the tools of its loop with `_meta: {"anthropic/alwaysLoad": true}`, which Claude Code honours per tool (`fai_browser_open`, `fai_browser_act` and `fai_browser_observe`), so the loop is in the first request without any config and the rarely used tools stay behind tool search. `--always-load` adds `"alwaysLoad": true` to the entry: all eight schemas (about 2.8k tokens, cached, of which about 0.6k are the five rarely used tools) go into every request, and Claude Code waits for such a server at startup (up to about 5 s) instead of connecting it in the background. Use it only when choose/wait/observe paths are frequent enough that their tool-search turn matters. Both were checked against Claude Code 2.1.289: its stdio server schema accepts `alwaysLoad` ("all tools from this server are always included in the prompt and never deferred behind tool search"; `"alwaysLoad": false` defers all eight, overriding the `_meta`) and `claude mcp add-json` keeps it. In project scope a rerun with or without `--always-load` updates the entry, with a backup; in user scope registration removes and re-adds it. Codex (0.160) and OpenCode (1.18) have no per-server loading option, so their entries are unchanged and `--always-load` is refused for them; Codex's first-use schema load stays. The Codex block also sets `startup_timeout_sec = 20`, `tool_timeout_sec = 120` and `default_tools_approval_mode = "approve"`, which `codex exec` needs because it cannot answer approval prompts.

`fai-browser-mcp` (`src/mcp-main.js`) is a stdio MCP server (spec 2025-11-25; also answers 2025-06-18 and 2025-03-26 clients) with eight tools: `fai_browser_open`, `fai_browser_act`, `fai_browser_observe`, `fai_browser_wait`, `fai_browser_status`, `fai_browser_release`, `fai_browser_evidence` and `fai_browser_guide`, described in [Agent direct](#agent-direct); its server instructions (about 1.95k chars, bounded by `test/agent-direct.test.js`) cover that loop, the navigation rule (follow the page's links, never a guessed address), asking for more on the same request and pauses, and point at the skill ([skills/fai-browser/SKILL.md](../skills/fai-browser/SKILL.md), the full guide) or `fai_browser_guide` for anything beyond a single read ([The guide tool](#the-guide-tool)).

**pi.** `@earendil-works/pi-coding-agent` 1.2.0 or newer; verified with 1.4.0 on Linux. `install --host pi`
writes a small stamped loader importing `integrations/pi/fai-browser.js`; `--scope user` puts it in
`$PI_CODING_AGENT_DIR/extensions/` (default `~/.pi/agent/extensions/`; tilde and file URLs accepted), with the skill in `~/.agents/skills/`.
Project extensions load after pi trusts the project. Restart pi or run `/reload`. The loader passes pi's exported
`VERSION` explicitly: a native-loaded JavaScript extension cannot rely on pi resolving its dynamic package import.
It registers `fai-browser` through `pi.registerMcpServer` with exposure `direct` and a 130 s request timeout, and
copies the server instructions into `before_agent_start`'s `systemPromptOptions.sections['fai-browser']`.
Pi's tools are `mcp__fai_browser__fai_browser_<tool>`; instructions and wakes name them that way.
An `mcp.json` `fai-browser` entry overrides the extension registration; pi reports it once. Two installed loaders
are reported once and only the first serves the session. A foreign loader needs `--force` and is backed up; a
stamped loader is regenerated without a backup. `update --finish` refreshes a stamped user loader, preserving
`--command-name` and `FAI_HOME`. `--always-load` is Claude-only. Setup offers pi only when both `pi` is on PATH and
its agent directory exists (Debian has an unrelated `pi` command); it never executes that binary to detect it.


**Pi first prompts and delivery.** Before tools connect, pi uses the same shipped instruction constants as the MCP
server, so the first prompt gets the loop and safety rules. After matching idle input, a slow start is reported as
`delivered` / `handed` (Sent, soft copy line), then upgraded to `turn` when confirmed. It is not a failure or a
promise of provider completion. Pi extensions can still intercept input.


**Task guides.** The skill is installed with the task sub-skills' guides, `tasks/<name>/SKILL.md` under the skill directory (today `tasks/flights/SKILL.md`: flight search, and `tasks/hotels/SKILL.md`: hotel search; in the repository `skills/fai-browser/tasks` links to [tasks/](../tasks/)), and its first lines point a host at them for such a task. A task's code, `tasks/<name>/index.js` (its question vocabulary), is reviewed code listed statically in `tasks/index.js`; it is never loaded from `FAI_HOME` or any user path.

Every call returns within 45 s (`FAI_MCP_MAX_CALL_MS`), plus up to 60 s waiting for the user's approval (`FAI_MCP_APPROVAL_WAIT_MS`); a longer act returns `state: "running"` and the agent continues with `fai_browser_wait`. MCP results have **one model-visible payload, a readable text block, and no `structuredContent`** (the tools declare no `outputSchema`; see [the host research and choice](https://github.com/jedbjorn/fai-browser/blob/0ee5ede8862f5692fedbe6ef5e05eb8906ee140a/docs/dev/mcp-result-shape.md)). An act or observe result puts `next (<kind>)` first, then trusted lines (status, grant, ids, revision, warnings, `needs`) and everything page-derived under one "untrusted page text" heading (digest, offered actions, tabs). Status, wait, release and evidence metadata use compact `key: value` lines rather than a JSON mirror; screenshots and trace JSON remain separate content blocks.

Loop stoppers: each `requestId` has a call budget (`maxCalls` act/observe calls and `maxMs` of time; 50 calls and 1200000 ms, 20 minutes, by default). Its ceiling is the user's: the popup's **Per-request budget** fields under Advanced (see [Per-request budget](#per-request-budget)), else `"budget": {"maxCalls", "maxMs"}` in `config.json`, else the defaults. Bounds everywhere: `maxCalls` 1 to 10000, `maxMs` 1000 to 14400000 (4 hours). With nothing left, further calls return `budget_exhausted` / `task_budget` without reaching the daemon. A `select_tab` result costs nothing. No image is sent by default: `returnImages` is `"none"`; `"final"` (a screenshot of the page) is explicit, and `fai_browser_evidence` serves an act's screenshot or trace. Tools declare input schemas only, with one- or two-sentence descriptions; the loop guidance is in the server `instructions`, the rest in the skill. Task outcomes such as `needs_user` or `failed` are normal results; `isError` is reserved for bad parameters, daemon HTTP errors and an unreachable daemon. Cancelling a call stops its act. When the host closes the server, it releases the tab requests it created.

## Invites and wakes

The user can bring a connected coding agent to a tab they already have open, and FAI wakes an idle agent when the user
approves or resumes its tab, or decides an action it asked about after its act stopped waiting
([action approvals](#action-approvals)), or answers a [combined approval](#combined-approvals) or lets it expire. Claude Code, Codex, pi (Linux/macOS) and OpenCode (1.19+, including 2.x, through FAI's plugin) can be woken; any
other host gets the copy-text fallback. The channels work on Linux, macOS and native Windows. Windows channel tests
run in CI. In live acceptance on Windows 10, the Claude desktop app's Code tab and Codex in the ChatGPT app each
started a new turn by themselves for an invite, an Approve and a Resume. OpenCode Desktop 1.19.5 could not be
checked: its provider no longer serves free models to that version. The same plugin wake passed with the OpenCode CLI
1.19.5 and 2.6.3 locally, so OpenCode Desktop's live wake is unverified. Windows 11 is not yet checked.

| App or CLI | Wake channel and setup |
|---|---|
| Claude Code CLI and Claude desktop app's **Code tab** | Claude messaging socket on POSIX, named pipe on Windows; messaging must be enabled and Claude must start FAI directly |
| Codex CLI and Codex in the ChatGPT app | `codex queue` after the first FAI call supplies a thread id; the standalone Codex CLI is required even for the app |
| OpenCode CLI and OpenCode Desktop, 1.19+ (including 2.x) | FAI's plugin, loaded on restart, then a FAI tool call; supports Desktop's sidecar without `OPENCODE_PID` |
| pi 1.2.0+, Linux and macOS | FAI's extension (`install --host pi`), loaded on restart or `/reload`; Windows uses the copy line |
| Ordinary Claude or ChatGPT chat, other MCP hosts | These coding-agent channels do not wake plain chat; use the copy line where available. |

Windows setup also detects desktop apps without standalone agent commands on PATH. Restart the apps named in its
closing line. Claude registration uses a PATH or downloaded Code CLI, never the Electron launcher; if neither can
run, setup prints manual instructions. ChatGPT and the Codex CLI share `%USERPROFILE%\.codex\config.toml`;
OpenCode uses `%USERPROFILE%\.config\opencode\opencode.json` plus `plugins\fai-browser.js`.
Existing `opencode.jsonc` is preserved: setup prints the config snippet and plugin destination, says OpenCode needs
one manual step, and does not claim it registered that app. See [Windows setup](guide/install.md#windows).

**Wake reasons.** Status (`fai-browser status` or `fai_browser_status`) includes `wakeReason`, and the popup displays a
fixed sentence for it. `ok` means the channel is ready, not proof that a host took a turn. The other fixed codes are
`wakes_off`, `claude_no_messaging`, `claude_channel_unbound`, `codex_not_found`, `codex_no_thread`, `codex_no_queue`,
`opencode_no_plugin`, `opencode_version`, `opencode_channel_unbound`, `pi_no_extension`, `pi_channel_unbound`,
`pi_windows` and `unknown_host`. They contain no host text,
paths, tokens or variable values. [Troubleshooting](guide/troubleshooting.md#invites-and-wakes) explains the fixes.

**Agent sessions.** Every `fai-browser-mcp` process registers with the daemon right after `initialize` (it never starts
the daemon: while none answers it retries every 2 to 30 s, and it registers again when a restarted daemon no longer
knows it). It reports the host (`claude`, `codex`, `opencode`, `pi` or `unknown`, from the MCP client's `clientInfo.name`
first, then the environment), the host's session id when known (Claude Code's `CLAUDE_CODE_SESSION_ID`; Codex's thread
id from its first tool call; OpenCode's newest session that made a FAI call, from the plugin's tag; pi's `FAI_PI_SESSION_ID` from the extension), the repository's folder name only (`CLAUDE_PROJECT_DIR`, else the working directory;
never the path), its pid, start time, last tool call and its wake capability. The daemon answers with a session id and
a random key only that process holds; it then holds one long-poll for wakes (`POST /v1/sessions/:id/poll`, at most 25 s,
which is also its heartbeat) and leaves on stdio close (`DELETE /v1/sessions/:id`). Entries whose pid is gone or that
stopped polling for 90 s are dropped. Every session route needs the client token and the `X-Fai-Session: <id>:<key>`
header for that id, so a session only receives, and only settles, the wakes addressed to it; status and the popup list
sessions without keys (`sessions` in `GET /v1/status`, `GET /v1/sessions`). Polls are not client activity: a registered
session never keeps an idle daemon up. `FAI_MCP_REGISTRY=0` turns registration off; `FAI_WAKE=0` keeps the session
listed but never wakes it.

| Capability | When | Delivery |
|---|---|---|
| `claude-socket` | Claude Code 2.1.224+ (the token since 2.1.228) gives the server `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` (`--bare` sessions have none), and on POSIX the socket is `<dir>/<pid>.sock` with the MCP server's parent pid; on Windows it is a named pipe (`\\.\pipe\…` or `\\?\pipe\…`) and binding also requires Claude Code's client name, `CLAUDE_CODE_SESSION_ID`, and a live parent image of `claude.exe` (looked up directly with `tasklist.exe`, 3 s timeout): the variables are inherited by everything Claude Code starts, so a server started through a wrapper (npx, a shell) or by a Bash command fails closed to `none` | the MCP server writes `{"type":"auth","token":…}` and `{"type":"user","message":{"role":"user","content":<text>}}`, one line each, to that socket; an idle session takes a new turn |
| `codex-queue` | Codex 0.149+, once a tool call named the thread (`_meta["x-codex-turn-metadata"].thread_id`, a UUID) and `codex queue --help` works (`codex` from an absolute `PATH` entry or `FAI_CODEX_BIN`; on Windows a real `codex.exe`, never a `.cmd`, `.bat`, `.ps1` or WindowsApps binary) | `codex queue --thread <id> --message <text>`, argv only (no shell), 15 s timeout, `codex` from `PATH` or `FAI_CODEX_BIN`, no `FAI_*` variable passed on; a busy session runs it as its next turn with its own permissions |
| `opencode-plugin` | OpenCode 1.19+ (including 2.x; `clientInfo.version`), FAI's plugin installed (`install --host opencode`; not with `opencode --pure`), the MCP server started by OpenCode itself (`FAI_OPENCODE_PID` equals the parent pid, and `FAI_OPENCODE_WAKE_SOCKET` names `oc-<parent pid>.sock` on POSIX or `\\.\pipe\fai-browser-oc-<parent pid>-<random>` on Windows: a server started through a wrapper or by a bash tool fails closed), and after a FAI tool call the plugin recorded its (root) session (V1 tags the call with `_faiHostSession`; V2 sends the session in `_meta["ai.opencode/sessionID"]` and the plugin maps it to its root) | the MCP server connects to the plugin's private socket and writes `{"type":"auth","token":…}` and `{"type":"wake","sessionID":"ses_…","text":<text>}`; the plugin checks the token, that the session called a FAI tool and that the text matches one of FAI's wake templates exactly, reads the session's last user message and calls OpenCode's prompt (`client.session.promptAsync` on V1 with that message's `agent` and `model` and variant; `ctx.session.prompt` on V2 with the session's selected agent and model; a session without one is refused, `prompt_failed`), then answers `{"ok":true}` once OpenCode accepted the prompt and reported no error before the turn started (it watches OpenCode's events for at most 2 s; a session already running a turn is not watched, since an error then belongs to that turn); a busy session runs it as its next turn |
| `pi-socket` | pi 1.2.0+ on Linux/macOS with FAI's extension; `FAI_PI_WAKE_SOCKET` is a short absolute Unix path ending in `<MCP parent pid>.sock`, with `FAI_PI_WAKE_TOKEN`; a wrapper fails closed | FAI writes auth and wake JSON lines to that private socket; the extension calls `pi.sendUserMessage` with `deliverAs: 'followUp'` and no template expansion. Idle starts a turn; busy queues a follow-up. It confirms pi's matching `before_agent_start` (idle) or follow-up `input` (busy). After 2 s, matching idle input without a turn is `handed` (Sent, soft copy line), then upgraded to `turn` when confirmed; FAI waits 3 s for the initial report. A queue acknowledgement is not proof of a later provider response |
| `fai-chat` | the MCP server runs inside a [FAI chat](#fai-chats) turn and the daemon accepted its turn token | the daemon starts a new turn in that chat with the wake's text ([Wakes become turns](#wakes-become-turns)); nothing is written to a host |
| `none` | anything else (an unknown host, Claude Code without the socket, Codex or OpenCode before its first FAI call, OpenCode without the plugin or below 1.19, pi without the extension or on Windows) | none: the popup shows the copy line |

The socket format is the one Claude Code's own debug output prints; it is undocumented and may change. Claude Code's
`crossSessionInbound` setting (`accept`, `hold`, `refuse`, also set by a repository or managed settings) decides what
an inbound message does: `hold` keeps it for the user to accept, `refuse` drops it, and a session in
`bypassPermissions` may refuse senders that are not its own children. FAI only ever writes from the MCP server, the
session's own child, and never to another session's socket. A Codex session is listed as "not ready: ask it to run any
FAI command" until its first tool call; the server instructions ask Codex to call `fai_browser_status` once early.
The pi socket lives in `$XDG_RUNTIME_DIR` when that is a private directory, else the temp directory or `/tmp` (the
path must stay under 100 bytes); its directory is `0700`, it is removed when the pi session ends, and a session start
sweeps directories left by pi processes that no longer run. On a new, resumed or forked pi session pi restarts the
server, which registers again with the new session's socket. Session starts are serialized and idempotent: real
pi 1.4.0 emits two starts after RPC `new_session` too (the old PR observed this on 1.5.0). RPC checks with pi's faux
model cover installed-loader discovery, direct tool calls, idle and busy wakes, session replacement and shutdown
(`test/pi-host.test.js`; `FAI_PI_CLI` opts in, `FAI_PI_INSTALL_E2E=1` also runs install and the busy case).
The interactive TUI and its dialogs are unverified. Unknown versions and versions below 1.2.0 do not register.
On Windows the extension registers MCP tools without a wake socket and FAI reports `pi_windows`. Windows wakes
would need an authenticated random named pipe bound to the pi parent pid, pipe validation on FAI's side and cleanup
without Unix chmod/unlink assumptions, as OpenCode uses; no Windows wake is implemented here.
Pi conversations are not read by the chat panel; its existing send path can deliver a message through `pi-socket`.
Pi is not a provider for FAI chats.

**Codex on Windows.** Install the CLI with `npm install -g @openai/codex` (ask your agent to help), then restart the
app. Lookup checks `FAI_CODEX_BIN`, a `codex.exe` on PATH, then npm's `@openai/codex-win32-<arch>` platform package
beside the shim, including nested dependencies. Set `FAI_CODEX_BIN` to an absolute real `.exe` if needed. FAI never
executes a command shim or the ChatGPT app's bundled WindowsApps binary for wakes, and passes text as argv without a
shell, including non-ASCII, multiline text, `%` and quotes. No thread id gives `codex_no_thread` and the copy line;
a CLI without queue support gives `codex_no_queue`.

**OpenCode.** OpenCode's default TUI has no HTTP listener and gives an MCP server no session id, so FAI wakes it from
inside: `install --host opencode` also installs FAI's plugin (`src/opencode-plugin.js`, copied to
`.opencode/plugins/fai-browser.js`, or `~/.config/opencode/plugins/fai-browser.js` with `--scope user`). At startup the
plugin exports `FAI_OPENCODE_PID = process.pid`, also for Desktop sidecars. On POSIX it creates
`$XDG_RUNTIME_DIR/fai-browser/` (else `<tmpdir>/fai-browser-<uid>/`; mode 0700, owner checked, never a
symlink), listens on `oc-<OpenCode's pid>.sock` there (mode 0600, removed on a clean exit; the plugin sets no signal handlers, so
one left by a killed OpenCode is swept when the next plugin starts) and puts the socket path and a random
32-byte token in `FAI_OPENCODE_WAKE_SOCKET` and `FAI_OPENCODE_WAKE_TOKEN`, which the MCP server OpenCode starts next
inherits. On Windows it instead opens `\\.\pipe\fai-browser-oc-<pid>-<random>`: no directory, chmod or socket sweep.
Another local Windows user may be able to open the pipe; access is gated by the random 256-bit token, compared in
constant time, plus parent-pid/channel binding on the MCP side.
Before each FAI tool call (`<server key>_fai_browser_…`) it drops any `_faiHostSession` the model wrote,
finds the calling session's root (a subagent's task session, also a task inside a task, has a `parentID`: the call
belongs to the conversation that started it; a root it cannot tell means no tag, so no wake), records that root and
adds its id as `_faiHostSession` to the call's arguments; the MCP server removes that argument before validation for every host and
honours it only from OpenCode with the plugin channel. One MCP server serves every session of its OpenCode, so wakes are
addressed by session: Approve and Resume wake the session whose call created or joined that request (a request no
tagged call made is never promised a wake: its relay text keeps the wait command and an Approve wake fails
`unknown_session`); an invite goes to the newest session that called a FAI tool, unless two or more did within the last
10 minutes, when it fails `ambiguous_session` and the popup shows the copy line for the user to paste into the session
they mean. A wake turn runs with the agent and model of the session's last user message, never OpenCode's default
agent (a session in `plan` stays in `plan`). The plugin's `ok` means OpenCode accepted the prompt and reported no error
before the turn started (errors later in the turn are not seen), not that the model answered, so the popup says "Waiting for OpenCode · repo. Wake sent; no agent has joined yet." and keeps the copy
line under it, as for Claude Code. OpenCode lists as
"not ready: ask it to run any FAI command" until its first tagged call; the server instructions ask it to call
`fai_browser_status` once early. `FAI_WAKE=0` in OpenCode's environment also turns the plugin off.

**Wake texts.** The daemon queues fields only (`kind`, `requestId`, `inviteId`, `level`, the user's invite text, for
an action decision `actionId` and `revision`, and for a combined approval its `items`: `{type: "level", level}`,
`{type: "sites", count}`, `{type: "action", actionId, revision, commits}`); the MCP server writes the text from fixed
templates in `src/wake.js`, prefixed `[FAI Browser]`: an invite ("The user invited you … Call fai_browser_open with
{"inviteId": "inv-…"}", then the user's words on one labelled line), an approval ("The user approved tab request req_…
at level …"), a declined ask (`ask_declined`: "The user declined your ask for more on tab request req_…; it keeps what
it had. Call fai_browser_observe with requestId req_… and continue within it, or tell the user."), a resume ("The user
resumed tab request req_…"), an action decision and a combined approval's answer or expiry (below), each naming the
tool to call next, or a message you typed in the [chat panel](#chat-panel) (kind `chat`: your own words as one JSON
string). A wake never contains a page title, URL, origin, control label or page text; an id that is not one is
written as `unknown`. It reports `delivered` (written to the channel: Claude Code's socket answers nothing, not even to a wrong
token or a message `crossSessionInbound` holds or refuses, checked on 2.1.319, so this means sent, not received, and the
popup distinguishes a sent wake from an agent joining; anything the socket does write back is kept as the wake's `detail`; for Codex, `codex queue`
exited 0; for OpenCode, OpenCode accepted the prompt), `failed` (`no_socket`, `connect_failed`, `refused`, `timeout`,
`unknown_thread`, `no_codex`, `codex_failed`; OpenCode adds `unknown_session` and `ambiguous_session`, and a `refused`
carries the plugin's reason in its message: a wrong token, a session that never used FAI, a text that is not a FAI
wake, or OpenCode not queuing the turn) or `skipped` (a call already waiting on that request returns the page itself;
tab approvals, declined asks and resumes only); a wake no poll picks up fails after 10 s (`not_polling`), one never reported after
25 s (`no_report`).

#### Action approvals

An act on an action that asks the user ([Approve gate](#approve-gate), a committing Enter included) waits at most 60 s
per call. When the user clicks **Approve once** or **Deny** after that wait ended (`approval_pending`), FAI wakes the
session that made the request, so an agent that ended its turn continues on its own:

- Approved: `[FAI Browser] The user approved action <actionId> on tab request <requestId>. Call fai_browser_act with
  requestId <requestId>, actionId <actionId> and revision "<revision>" (and the same commits value for an Enter) to run
  it.`
- Denied: `[FAI Browser] The user denied action <actionId> on tab request <requestId>. Do not retry it; tell the user.`

The `actionId` and `revision` are the ones the pending result named in `needs.approval` (for an Enter, the field's
"press Enter in" action on the page it runs on). How it works: the extension's `pending` answer names its approval
entry, and the daemon records `{entryId, actionId, revision, class, kind}` on the request (never in a result). A click
an act is still waiting for settles that act as before and wakes nobody. Otherwise the extension sends
`action_decision {entryId, decision}` over its paired, authenticated connection, and the
daemon queues one `action_approved` or `action_denied` wake to the request's owner session, on the channels above, for
an entry one of its own acts recorded, on the same lease and browser. One wake per entry: a second decision message,
or one for an entry a later act already picked up, wakes nobody; the MCP server never skips one as `skipped`. A
request with no owner session (the CLI, the SDK) or a session that cannot be woken gets no wake; a failed one shows
"Could not wake … Tell it to continue." in the popup, as for a tab approval. Failed wakes are not retried.

While the approval is open the agent's session is paused: every other FAI call it makes gets the
[paused receipt](#the-paused-receipt) and does nothing, so it ends its turn and the answer wakes it.

**Combined approvals.** When the window held two or more items ([Combined approvals](#combined-approvals)), one wake
covers them all, with the items as ids and fixed words only (`level <Use|Act|Test site> (<level>)`, `<k> more
site(s)`, `action <actionId>`):

- `bundle_approved`: `[FAI Browser] The user approved all <n> items on tab request <requestId>: <items>. Run each
  approved action with fai_browser_act, requestId <requestId>: <runs>. Then continue the task.` `<runs>` is `actionId
  <actionId> and revision "<revision>"` per action (with ` and commits: true` after an Enter), joined with `; `; a
  bundle with no nameable action (a Test site dialog) has only the last sentence. Example: `[FAI Browser] The user
  approved all 2 items on tab request r12: level Act (full), action a7. Run each approved action with fai_browser_act,
  requestId r12: actionId a7 and revision "rv9". Then continue the task.`
- `bundle_denied`: `[FAI Browser] The user denied all <n> items on tab request <requestId>: <items>. Nothing was granted
  or run. Do not retry them; tell the user.`
- `bundle_expired`: `[FAI Browser] Your approval on tab request <requestId> (<items>) expired without an answer.
  Nothing was granted or run. Tell the user; ask again only if they want it.`

An answered bundle of one wakes with its item's own text (`action_approved`, `action_denied`, `approved` or
`ask_declined`); an expired one wakes `bundle_expired` with its one item, like a larger bundle (`[FAI Browser] Your
approval on tab request r12 (action a7) expired without an answer. Nothing was granted or run. Tell the user; ask again
only if they want it.`). No wake is sent while a call still waits for the answer (the act that asked, or the open's
wait for its ask), nor for a bundle whose answer an act of the agent already picked up itself.
OpenCode's plugin accepts these texts by the same exact-template rule as the others.

An approval given while no act waited stays usable for **5 minutes from the click** (instead of 60 s), so a queued
Codex turn or a busy session that starts late can still use it. It stays single-use and bound to the tab, lease,
revision, target, class and label hash: if the page changed, the act fails `stale`, and the agent observes and asks
again.

**Waiting for the user.** A pending or paused relay (`next.kind: "relay"`) says one of two things. To a session FAI can
wake: tell the user and end your turn; a caller that cannot end its turn and be woken (a subagent, whose wake goes to
the main session's channel, or a script) calls `fai_browser_wait` with the `requestId` instead. To any other session: the
background `wait --until active` command ([Waking the agent on Resume](#running-a-task-from-the-shell)), else
`fai_browser_wait`, else ask the user to say when they are done. `fai_browser_wait` on a request returns within its
`maxMs` (at most 45 s). The session's first wait on a request that is still pending or paused then gives the full
relay (how to approve or resume, the guide topic for a pause); every later one gives a short `next` of kind `wait`,
the same each time: "Still pending after 45 s: the user has not approved the request yet. ... call fai_browser_wait
with requestId req_… again (that is waiting, not a repeated call)." (a paused task folded away in the popup still says
where its Resume is); `maxMs: 0` on a `requestId` reads the state and always gets the full relay, and is never paused by an open
approval ([The paused receipt](#the-paused-receipt)): it returns at once with the current state. The MCP server cannot tell a
subagent's call from its main session's (they share one server), so the text names both.

**Ask for the current tab.** When the user says “look at my current tab”, call
`fai_browser_open {"currentTab": true, "reason": "Read the page you have open", "task": "Summarise the page"}`.
Use this selector only when the user asks for their already-open page. It replaces `origins` and cannot be combined
with `origins`, `allowedUrls`, `inviteId` or `requestId`; `reason`, `task` and the lowest needed `mode` work as usual.
The MCP server registers the calling session before asking, including on its first tool call. No wake support,
copy line or preliminary FAI command is needed. The browser FAI was last used in handles it, as for ordinary requests.

The extension snapshots the active tab of its last-focused normal window **before** opening the request window.
Private windows, non-http(s) pages, extension pages and missing windows cannot be offered. The window names the
site, page title, asking agent and requested level, and says the agent is asking for the tab you have open. Your
**Use** or **Act** click chooses the level, with nothing preselected; clicks during the first second are ignored.
If another task would end, the card warns before the click. If the window is closed or cannot open, the toolbar popup offers the same choices and snapshot.
No new tab opens. The extension rechecks the captured
window, tab and origin at the click and again before binding; a changed page ends the request and tells the agent
nothing was shared because the page changed. Screenshots retain their existing toolbar/site-access limits.

Until the user acts, no address, origin, title, content, tab count or eligibility result reaches the caller. An ineligible
candidate has one neutral sentence and a Close button. Close, or closing that window, tells the agent only that the
page cannot be shared and to ask the user to open it in a normal window or name the site. Until that user action,
eligibility stays local; an unanswered request expires normally. Denial or expiry tells the agent that FAI did not share
a current tab and not to ask again unless the user does. One pending current-tab request per registered session is
reused. Repeats leave an open window alone; after closing, it can reopen with the same snapshot at most once per minute. A request that ended without a lease starts a one-minute cooldown. It expires on the ordinary
pending-request TTL (10 minutes by default). Only the asking session owns it, including results and evidence after
approval. The open call waits up to 60 seconds and returns the page on approval; a later click follows the existing
Approve/Resume continuation path. Ordinary requests have no added prompt or settle period. No browser permission is added.

Current-tab requests are a Firefox feature. Chromium behavior is unchanged.

**Invite agent.** In the toolbar popup on any normal http(s) tab, the **Invite an agent to this tab** card lists the
live sessions (host · repo · last active). It says **Looking for agents…** without grant buttons until the first
list arrives, and refreshes the list while open. The last invited session comes first; if that session ended, a
matching host and repository folder comes first instead. This changes ordering only: each click still names the
session on that row. The task field takes focus when the card opens, unless another control, an error or a pending
approval needs it.

Once the list arrives:

- one session: its name with direct **Use** and **Act** buttons;
- several: one row per session, each with **Use** and **Act**;
- none: **Use** or **Act** makes an invite for no session in particular and shows the copy line.

The invite offers the same direct **Use** and **Act** buttons as a request: Use approves reading in one task
tab, Act approves guarded actions and multiple task tabs on this exact origin. There is no level dropdown or remembered level that silently grants Act. A test-only option is available for listed testing origins and is never remembered.
The optional "What should it do?" field is
the user's own words: it goes to the agent as a labelled line in the wake and in the join result, and only ever comes
from that input. The click is the approval: inside the gesture the popup asks for browser site access where the
browser needs it (Firefox, the exact origin). Before opening that prompt, it sends the worker the exact tab id,
origin, level, agent session and user text from the click. The worker holds that intent for at most 45 seconds and
completes it on an exact permission-addition event for the patterns that click requested, after rechecking the tab
and origin and whether a newer click superseded it. The popup may close while the browser prompt remains open.
A denial reported by an open popup cancels immediately; a denial after popup closure fires no event and the intent
expires at its original deadline. Any other FAI surface requesting overlapping site access cancels the held intent
before asking. A matching grant made by hand in Firefox's settings during the remaining interval does complete the
recent invite click, provided no other FAI permission request superseded it.
Pending intents and observed grants live in storage.session with their original deadline. After an event-page
restart an exact permission event can continue the restored intent; unrelated permissions cannot. An operation
recorded as binding is never replayed after a restart: its outcome may be uncertain, so choose a new invite. The worker, which accepts `invite` only from `popup.html` itself
(not the approval window, a page or a content script), sends one `invite` message (`tabId`, `origin`, `level`,
`sessionId`, `text`) over its paired channel. The daemon creates a request for that tab's exact origin (never a domain
root), binds it at once as the browser's lease at the chosen level (one task tab for Use, multiple for Act; it supersedes that browser's other
lease as any approval does: when that lease belongs to another agent session, the card first says "This will end
<host · repo>'s current tab task" before the Use/Act click; request views carry their `owner` session for
this), creates a single-use invite id (`inv-` and 8 characters, 10 minutes), and queues the
wake. The tab gets the usual `FAI` group mark. Until the invite state is `joined`, the popup and icon title say
**Waiting for …** and the tab badge shows `…`. A queued wake and a sent wake are distinct from a join: sent
means written, not received. After about 10 seconds without a join, the card says no agent has joined and makes
**Tell your agent: join FAI invite inv-…** with **Copy** prominent. The same copy line appears when a wake fails or
the session cannot be woken. FAI never resends a wake automatically. Once the agent joins, the popup says **Joined**
and the badge shows `ON`; joining does not mean the task is done. **Cancel invite** stays available until a join.
No client API route creates an invite.

**Joining.** `fai_browser_open {"inviteId": "inv-…"}` calls
`POST /v1/invites/:id/join` and returns the page as usual, preceded by a trusted line naming the invite and the user's
words. Joining needs a registered session (`X-Fai-Session`; `session_required`), and an invite made for one session
only takes that one (`invite_for_another_session`, 403); one made for no session (the copy line) takes any registered
session. It is single use; the joining session owns the request from then on (it is woken on Resume and releases it
when its stdio closes). An invited tab is never a bearer handle: before the join every observe, act, run and release
is refused (`invite_not_joined`, 409), after it any caller but the owner gets `not_owner` (403); status, the request
list and `GET /v1/requests/:id` show it in full only to its addressee or owner, and to anyone else as
`{requestId, state, stateReason, invited: true}` (the CLI's `wait --until active` still works). The same owner rule
covers its runs and observes: `GET /v1/runs` and status `runs` leave them out for anyone else, and `GET /v1/runs/:id`,
`/evidence` (trace and screenshot), `/stop` and `POST /v1/wait {runId}` answer `not_owner`; the traces carry
`options.invite` and `options.ownerSession`, so this holds from disk after the request record is gone. Ordinary requests stay
open to any client-token holder, as before: the CLI and SDK drive MCP-made requests too (the resume wait command is the
CLI). `fai_browser_status` lists only the invites this session may join, and its next is the join when one is for
this session; its other nexts only ever name this session's own requests.

**A FAI chat's automatic invite.** A [FAI chat](#fai-chats) turn may carry an invite FAI made, without a click, for
the tab beside the chat panel ([The page beside the chat](#the-page-beside-the-chat)). It is addressed to that chat,
is pending and grants nothing. Until the user's **Use** or **Act** grants the lease, the chat's session learns nothing
about the tab: the invite in status (`fai_browser_status`), the join reply, and the pending request in status,
`GET /v1/requests[/:id]` and `POST /v1/wait` all leave out the tab's origin and URL (no request view carries the page
title), and the relay and approve lines built from those views do not name the site. Asking for more on that request
(`POST /v1/requests/:id/ask`, `fai_browser_open` with its `requestId`) is refused with `invite_not_granted` (409)
until then, because a successor request would carry the withheld origin. The popup does not list it as an invite;
its request stays unlisted until the agent joins, then is listed as pending, so the request window opens for it.
After the grant every view shows the tab as for any request. Popup invites name their tab as before.

**Registry safety.** The MCP server's session loop connects with `autoStart: false` and `takeover: false`: it never
starts a daemon and never stops one of another version (after an update an old server would otherwise shut the new,
idle daemon down); on `version_mismatch` it waits until the server's own tool call (which may replace the daemon as any
client call does) and then registers. Every new connection (the first, and every one after `closed: true`, a 5xx such
as `503 shutting_down`, or a transport error) asks `GET /v1/health?challenge=<nonce>` without the token and checks
`proof`, an HMAC-SHA256 of `fai-health:<daemon port>:<nonce>` under the client token, before the token or the session
key is sent, so a process squatting on the port gets nothing and cannot inject wakes (a daemon without the proof, an
older one, turns invites and wakes off). Every other client does the same before its first call: the CLI, an MCP
server's tool calls and the native messaging host (which hands the extension the pairing secret) prove the daemon they
found or started, before a status or shutdown call of a version change; one that cannot prove it is refused with
`no_proof` (a service older than 0.6: stop it and try again) or `unproven`. The daemon hands out at most 4 wakes a poll; the server acts on each wake id
once (the last 256 remembered) and at most 12 a minute, and reports one over a cap as `failed`/`rate_limited` at once.
It reports an outcome only over the connection the wake came from, while that is still its current, verified one
(otherwise the daemon fails the wake as `no_report`). After any failed wake the server's relay texts name the
`wait --until active` command again for ten minutes, and the request view's `ownerWake` (the owner's last Approve or
Resume wake) shows the failure, which the popup turns into "Could not wake … Tell it to continue.".
A session the daemon dropped for not polling registers again with `previous: {sessionId, key}` and takes its requests
and invites back; at most two entries per pid. A server registers (up to 3 s) before it creates a request or joins an
invite, so the daemon records it as the owner; a relay `next.text` says "FAI Browser wakes this session" only for
requests whose view names this session as `owner`. An invite ends `expired` after 10 minutes (the tab is released), `revoked` when
the tab closes or leaves its origin before an agent joined, `cancelled` by the user, or replaced by a new invite on the
same tab; joining then fails with `invite_expired`, `invite_revoked`, `invite_cancelled` (or `invite_joined` when used),
and the agent should ask the user to invite it again. A browser may make 6 invites a minute (`rate_limited`). An invite
is kept as long as its request record exists (an ended one is dropped only once its request is gone and an hour has
passed since it ended), so an invited tab's owner rule, and an automatic invite's withholding, last as long as its
request does.

**Approve and Resume.** A request an MCP server created carries that session as its owner. When the user approves it,
or resumes it after a pause, the daemon wakes the owner, which continues with `fai_browser_observe` without a
background command. For a session FAI can wake, the relay `next.text` of a pending or paused request says "FAI Browser
wakes this session with a message once the user has done it (no wait command needed): tell the user, then end your
turn"; without a wake capability it keeps the `wait --until active` command ([Waking the agent on Resume](#running-a-task-from-the-shell)).

## Chat panel

The chat panel sits beside the page on Windows, macOS and Linux, as Firefox's sidebar (`sidebar_action`, titled
**FAI Chat**; it does not open at install). The **Chat** button in the toolbar popup opens it in the current window. It has two modes, which share one layout:

- **Open agents**: talk to a Claude Code, Codex, OpenCode or pi session you already run in a terminal or desktop app
  ([below](#open-agents)).
- **FAI chats**: start an agent from the panel itself, with no coding app open ([FAI chats](#fai-chats)).

**Layout.** The conversation fills the panel, with the composer at the bottom (**Attach**, the text box, **Send**).
The header holds the drawer button, the chat's title, and the provider and model in use (in a FAI chat the model is a
control, and in a new chat the provider is one too). The drawer slides over the conversation, or stays open beside it
when the panel is wide enough, and lists **New chat**, **Chats** (every FAI chat on disk, most recently active first,
50 at a time, each with title, provider, time and **Delete**), **Open agents** (the live sessions) and **Settings**.
The panel follows the system's light or dark setting, and **Appearance** in Settings (System, Light, Dark) overrides
it. Every control works from the keyboard and has a name for screen readers; opening the drawer or Settings moves
focus into it, and Escape closes it. With `prefers-reduced-motion` the animations stop and their text stays.

**What is shown.** User and agent messages, and FAI's own lines, once the host or provider has written them. No
streaming, no tool calls, tool results, thinking or subagent conversations, no formatted markdown. Every message is
set as plain text (`textContent`), never as HTML; line breaks are kept and links are not clickable. A message is
`{id, role: user|agent|fai, text, at}`, its text clipped at 8,000 characters with a note saying so. While the agent's
turn runs, an animated **Browsing…** row sits under the last message.

**The chat template.** What you type travels inside one fixed template, for open agents and FAI chats alike:

```text
[FAI Browser] The user sent you a message from the FAI chat panel (the user's own words): "<your message as a JSON string>"
```

The text is cleaned like an invite's words (control, zero-width and bidi characters removed, runs of spaces folded)
except that line breaks stay, escaped inside the JSON string. A message is at most **4,000 characters**: the panel
counts and refuses a longer one before sending, and the daemon refuses it too (`too_long`); it is never cut. FAI's
other wake texts (an invite, an approval, a resume, an action decision) show in the conversation as one short `fai`
line, such as "FAI: approved tab request req_…".

### Open agents

The panel lists the live agent sessions under **Open agents**, labelled as in the popup ("Claude Code · fai-browser").
It restores the last selected conversation and scroll offset. Without one, it opens on the session that owns a task tab in this window, otherwise a new chat. A
session it cannot read or write to yet shows why in a fixed line: a Codex or OpenCode session is "not ready yet" until
its first FAI tool call (only then is its thread or session known), and a session that cannot be woken shows its
[wake reason](#invites-and-wakes). A FAI chat's own session is not written to here: "This agent is a FAI chat: write to
it in its chat." When the session ends the panel says `This agent session has ended.` and the composer is disabled.
CLI and SDK callers have no conversation and are not listed.

**Who reads.** The session's own MCP server reads its own host's conversation; the daemon only passes it on and the
extension never reads a file. The server reads only a session it can name itself: Claude Code's own
`CLAUDE_CODE_SESSION_ID`, a Codex thread id seen in its own tool calls, an OpenCode root session FAI's plugin tagged
on its own calls. It reads only while a panel watches, and only what is new since its cursor (a byte offset in the
file, or OpenCode's message id). A first read starts at most 4 MB from the end of a long file.

| Host | Source (Linux, macOS; Windows) | User message | Agent message | Browsing… |
|---|---|---|---|---|
| Claude Code | `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/*/<sessionId>.jsonl`; `%USERPROFILE%\.claude\projects\…` | `type: user` text that is not a tool result, `isMeta`, `isSidechain`, or Claude Code's injected wrappers (`<system-reminder>`, `<command-name>`, `<local-command-…>` and the like) | `type: assistant` `text` blocks | From the user's message until an assistant stop other than a tool call, the turn's duration record, or an interruption |
| Codex | `<CODEX_HOME or ~/.codex>/sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl`; `%USERPROFILE%\.codex\sessions\…` | `response_item` `message` role `user`, minus the environment, `AGENTS.md` and instruction items Codex injects | role `assistant` (commentary and final answer) | `task_started` until `task_complete` or `turn_aborted` |
| OpenCode 1.19+ (including 2.x) | FAI's plugin answers a `read` on its private socket (POSIX) or named pipe (Windows), from `client.session.messages` (V1) or `ctx.session.context` (V2) | `text` parts of user messages that are not `synthetic` | `text` parts of assistant messages | The session is busy, or its last assistant message has no completed time |

None of these formats is documented by its host; they were read from Claude Code 2.1.325, Codex 0.169.0 and OpenCode
1.19.5, with recorded fixtures under `test/fixtures/chat/`. A record the reader does not recognise is skipped, never
shown raw. FAI's own wakes, which Claude Code records as `isMeta` messages from another process, still show as
`fai` lines (a chat message as your words). When a reader cannot find or parse its source the panel says
`Can't read this conversation (<host> <version>). Messages you send still reach the agent.`, and sending stays
available. An older FAI plugin cannot answer `read`; reinstall it (`install --host opencode`). When several sessions
share one OpenCode server, FAI cannot tell which one the panel means, and says so.

**Watching.** The panel asks the daemon about every 2 s (`agent_chat`, over the extension's paired connection; HTTP
fallback `/agent-chat`). Each ask starts or extends the session's watch; the watch ends 30 s after the last one, and
nothing is read while nobody watches. While a session is watched, its long poll hands its MCP server a `chatRead` with
the last cursor; the server reads and posts `{messages, busy, cursor}` (or an error) to `POST /v1/sessions/:id/chat`
with its own session key, so no other session can post for it. The daemon keeps the newest 200 messages per watched
session in memory only, drops them when the watch ends, and never writes them to traces or logs.

**Sending.** **Send** (`agent_send`; HTTP fallback `/agent-send`) queues a `chat` wake for that session, delivered over
its existing channel (`claude-socket`, `codex-queue`, `opencode-plugin`; [Invites and wakes](#invites-and-wakes)). The
OpenCode plugin accepts the chat template, matched whole, like every other wake template. Your message shows
**Sending…** at once, then **Sent** when the wake is delivered, or **Not delivered: <reason>** with a retry button; there
is no automatic retry. A busy session still takes it: Codex `queue` and OpenCode `promptAsync` queue it as the next
turn, and Claude Code's `crossSessionInbound` setting decides what its socket does with it. The message then appears in
the conversation once the host writes it, matched by its text so it shows once. A session takes at most 10 messages a
minute from the panel (`rate_limited`). Messages only: no attachments to an open agent, and no editing or deleting.

### FAI chats

A FAI chat starts the agent from the panel. FAI picks a provider program that is installed and signed in on this
computer (ChatGPT's Codex, Claude or OpenCode), starts it headless for each turn in a folder of its own, and the agent
works in the browser only through FAI's tools. FAI provides four things and the provider's program owns the rest:
whether the program is signed in (by its own status command), the model (the program's default, or the one you
picked), a folder to work in, and the browser connection (the panel, the turn token, the automatic invite and wakes as
turns). It also limits the agent to its tools and its chat's files, and keeps chats so they can be resumed. Failures
the program or model can report reach you in the program's own words: FAI adds no per-provider pre-checks.

#### The folder

`FAI-Local-Chats` is in your home directory: `%USERPROFILE%\FAI-Local-Chats` on Windows, `~/FAI-Local-Chats` on macOS
and Linux, `<FAI_HOME>/FAI-Local-Chats` when `FAI_HOME` is set. Setup creates it, and the daemon creates it again if it
is missing when a turn starts.

| Path | What it is |
|---|---|
| `README.txt` | What the folder is; that deleting a chat's folder deletes FAI's copy of that chat |
| `AGENTS.md`, `CLAUDE.md` | The same fixed FAI guidance, read by Claude (`CLAUDE.md`, one level above the working folder), Codex (`AGENTS.md`: a turn makes this folder Codex's project root with `project_root_markers`) and OpenCode (`AGENTS.md`, named in the turn's `instructions`): the agent was started from the FAI panel, works only through FAI's browser tools and the attached files, and answers in plain text. Setup rewrites them, and the daemon restores them before every turn (by a rename, so a link planted there is replaced, not followed): edits do not last |
| `chats/<chatId>/chat.jsonl` | The chat's transcript |
| `chats/<chatId>/files/` | The files attached in that chat, and the turn's working folder |

Running setup again rewrites FAI's three files and never touches `chats/`. Uninstalling FAI leaves the folder in place
and says so; delete it yourself to remove your chats.

#### Providers and availability

A provider is checked when the panel opens and again when a turn starts. FAI finds the program without a shell: on
`PATH`, then where its installer puts it (`~/.local/bin`, `~/.opencode/bin`, `/opt/homebrew/bin`, `/usr/local/bin`;
on Windows `%USERPROFILE%\.local\bin` and npm's folder in `%APPDATA%`). On Windows only a real `.exe` counts, never a
`.cmd`, `.bat`, `.ps1` or a `WindowsApps` entry; an npm launcher script is replaced by the platform binary npm
installed beside it.

| Provider | Program | Oldest supported | Signed in |
|---|---|---|---|
| ChatGPT (Codex) | `codex` | 0.169.0 | `codex login status` exits 0 |
| Claude | `claude` (Claude Code) | 2.1.325 | `claude auth status` exits 0 and does not report `loggedIn: false` |
| OpenCode | `opencode`, version 2 or later | 2.0.0 | Not checked: `opencode auth list` succeeds signed in or not, so a signed-out turn fails with OpenCode's own error |

FAI never reads or handles credentials, and never installs or signs in to a program; the fix line names the step. On
Windows the Claude desktop app's sign-in does not sign in the `claude` command line: sign in to the command line
once. On macOS Claude Code keeps its sign-in in the login Keychain, which only processes in your login session can
read; a daemon started outside it (over plain SSH, say) reports `chat_signed_out`. The daemon started by the browser
or your own terminal runs in that session.

When a provider cannot run a turn, the panel and setup show it as unavailable with one fixed line naming the fix:

| Provider | `chat_not_installed` | `chat_signed_out` | `chat_unsupported_version` |
|---|---|---|---|
| ChatGPT (Codex) | "ChatGPT (Codex) is not installed. Install the Codex command line (codex), then try again." | "ChatGPT (Codex) is not signed in. Sign in to the Codex command line once: run "codex login" in a terminal." | "This version of ChatGPT (Codex) is not supported. Update it to 0.169.0 or newer." |
| Claude | "Claude is not installed. Install Claude Code (the claude command line), then try again." | "Claude is not signed in. Sign in to the Claude command line once: run "claude auth login" in a terminal." | "This version of Claude is not supported. Update it to 2.1.325 or newer." |
| OpenCode | "OpenCode is not installed. Install the OpenCode command line (opencode, version 2 or later), then try again." | Not checked | "OpenCode 2 or later is needed for FAI chats." |

The other fixed codes are about a turn: `chat_no_model` (OpenCode has no model chosen: choose one in Settings),
`chat_start_failed` (the program could not be started), `chat_stopped` ("Stopped."), `chat_timed_out` (the turn ran
for 30 minutes and was stopped), `chat_too_many` (this chat is already running a turn, or three chats are) and
`chat_turn_failed`. `chat_token_refused` is not shown in the panel: it is the daemon's answer to an MCP server that
presents a turn token it no longer accepts ([Wakes become turns](#wakes-become-turns)). With no provider available,
the panel's first view lists the three providers with their fix lines, and **Open agents** if there are any.

A turn the program itself fails (a refused model, an unreadable file, a sign-in or service error) shows
`chat_turn_failed` with the exit status, followed by "<Provider> said:" and the program's own error as plain text
(colour sequences, control, zero-width and bidi characters removed), clipped to 1,000 characters. FAI does not
translate or pre-empt these errors. Setup's closing summary lists which providers can start a FAI chat now, and the
fix line for each that cannot ([install guide](guide/install.md#fai-chats)).

#### Defaults, models and settings

A new chat needs no setup when a provider is signed in. Its provider is your **Default provider** when that is
available, else the first available of Codex, then Claude, then OpenCode; you can pick another available provider
before the first message. A chat keeps its provider for life.

FAI passes **no model** unless you picked one, so the program uses its own default, and the header shows the model the
program reports when it reports one (Claude does). FAI keeps OpenCode chats on an explicit model
(`chat_no_model` when none is chosen); when OpenCode is the only available
provider, **New chat** opens Settings on OpenCode's model list first. A new chat takes the provider's model from
Settings when it is created; after that the chat keeps its own, which its header's model control changes from the next
turn.

**Browser Chat settings** (Settings in the drawer) are FAI's own, kept by the daemon in `chat-settings.json` in FAI's
settings directory ([The daemon](#the-daemon)), and apply to FAI chats only. A model set here goes on a turn's command
line; nothing is ever written into a provider's own configuration, so your coding app, your open agents and their
settings are unchanged.

| Setting | Values | Default |
|---|---|---|
| Default provider | The available providers | First available of Codex, Claude, OpenCode |
| Codex model | The visible entries of `codex debug models`, read live, or a typed name | Codex's own default |
| Claude model | The model values from Claude's prompt-free stream-json initialization, or its `--help` aliases when initialization is unavailable; a typed full name also works | Claude's own default |
| OpenCode model | OpenCode 2’s `/api/model` records from a private `opencode serve --stdio --port 0`, read live (`provider/model`) | None |
| Appearance | System, Light, Dark | System |

The model picker reads each list when Settings opens. When a list cannot be read the picker takes a typed name
(`models_unavailable`). A model name is a plain name of at most 200 characters (no leading `-`, no control
characters). A name the program refuses fails the turn with the program's own message.

The model-list response also includes `efforts`, keyed by each listed model: `{default: string|null,
levels: [{value, description}]}`. Codex supplies `default_reasoning_level` and `supported_reasoning_levels`;
Claude's stream-json `initialize` control response supplies `supportsEffort` and `supportedEffortLevels`;
OpenCode 2 model records supply their `variants[].id` values. Values and descriptions retain the program's words. A model
without levels has no entry. Claude's help fallback supplies names only, without guessed model capabilities. An
unlisted typed name has no effort choices. OpenCode 1.x is unavailable for chats; its 1.19+ wakes and open-agent conversations are unchanged. Pi is not a chat provider.

The settings file accepts `efforts: {codex, claude, opencode}`, each a plain name or null, alongside `models`.
The internal chat store and runner also accept a chat's `effort`, with null/absence meaning the program's default.
Only a choice in the runner's latest explicitly fetched model catalogue is passed: Codex uses a
`model_reasoning_effort` configuration override, Claude `--effort`, OpenCode 2 `-m provider/model#variant`, on fresh and resumed
turns. A stale choice or unavailable catalogue adds a plain FAI line (`effort_unavailable`) and sends no option.
Sending a message or waking a chat never fetches a model list. A restart needs the panel's usual model fetch before
an explicit choice can be used again.

Settings offers a default effort for each provider alongside its selected model. The chat header offers the same
compact choice for that chat, effective from the next message. Both controls disappear when the selected model has
no reported levels. An unavailable saved choice displays Program default with a plain notice; the saved value is
not sent. Program default sends no effort option. Descriptions, when reported, appear alongside the program's values.
Claude discovery is prompt-free, bounded to 15 seconds, and terminates its process tree on timeout before falling
back to help. A response without models also falls back to help without effort capabilities.
OpenCode discovery keeps the private server’s input open, waits for its plugin catalogue as OpenCode’s CLI does,
then reads `/api/model` with `location[directory]` for the working folder. Its output includes configured models
whose optional type field is absent. No MCP server runs during discovery.
Daemon shutdown terminates and awaits in-flight provider checks and model discovery. Completed initialization also cleans descendants;
on Windows FAI keeps input open until the reply so tree cleanup runs while the parent is alive. Output uses
streaming UTF-8 decoding. Refresh keeps the previous completed catalogue until success or failure; a failed refresh
invalidates it. An existing-chat send may carry effort (including explicit null), which is captured for that turn
and persisted before launch. The panel includes its selected effort even if its separate header write is pending.

#### Page status in the panel

The fixed strip above the chat shows the adjacent site's sharing state, pending Use/Act requests, working tasks,
pause reasons, and single-use action approvals. It uses the same worker controls as the popup and approval windows;
the current-tab settle period, version checks and refusal rules still apply. The selected tab and origin are checked
again when a strip click reaches the worker and when a lease binds. A request elsewhere has a location line only.
Firefox can request native exact-site permission directly in a sidebar button gesture.
Consenting strip buttons appear only when every part of their line fits in full, including the control label,
agent and site. Otherwise Review opens the full approval or request. Test-site dialog acceptance always needs Review.
The composer's **Page: Off | Use | Act** choice makes a new grant only for an explicit Use or Act send, then resets
to Off. Site access is requested synchronously in Send's gesture, before uploads. A short-lived worker hold keeps
that access until the automatic chat invite exists; the ordinary lease path grants its returned request id to this
chat. An existing request can change level here only if it covers exactly the page's origin. A request covering
more sites leaves the message unsent and its grant unchanged; the composer offers Review to see the sites and
change access there. A changed tab, expired hold or declined native prompt grants nothing. The strip stays within two
lines at 320 px; its polite live region never focuses the composer or an approval button.
Open agents have a task field and the same Page choice. Invite uses the popup's addressed invite and wake/join
state, retained in the list and the strip as Queued, Sent and Joined. The copy line remains available after delivery
or a failed wake; Sent never means the agent joined. No invitation is made with Off selected.
Reopening restores the last selected chat or live Open agent and its scroll offset. Only that view id and offset
are stored locally; conversation text and drafts are not copied into extension storage. A deleted chat or ended
agent falls back to the usual initial view.
If the worker supplies `saves` (newest first, `{id, kind, name, bytes, mime, at}`), the newest file appears for five
seconds alongside the controls and a Files disclosure lists up to five. An absent field has no saved-file UI.
The extension sidebar remains outside page observation, action lists and captureVisibleTab screenshots.

#### A turn

One turn runs one provider CLI; OpenCode also has a private server that FAI starts and awaits. Nothing runs between turns.

1. The panel sends `{provider, model, text, files}` for a new chat, or `{chatId, text, files}` to continue one, over the
   extension's paired connection.
2. The daemon checks the provider is available, mints a single-use **turn token**, restores FAI's guidance files, and
   starts the program with no shell and no window (`windowsHide`), its working folder the chat's own
   `chats/<chatId>/files`, never `FAI-Local-Chats` itself. The token goes in the environment as
   `FAI_CHAT_TURN_TOKEN`; FAI's own variables other than the daemon location ones are left out, as are the messaging
   variables of a Claude Code session that may have started the daemon.
3. Your words travel inside [the chat template](#chat-panel), followed by the attached files' paths and, when the tab
   beside the panel can be offered, the invite sentence ([below](#the-page-beside-the-chat)).
4. The daemon reads the program's machine-readable output: the conversation id, each completed agent message (appended
   to the transcript as it arrives), the model it reports, and the turn's end. OpenCode text blocks are appended as each finishes, before the process exits. Output it does not recognise is skipped,
   never shown raw.
5. The turn ends when the process exits.

OpenCode 2.6.3's JSON stream reports `sessionID` on each event. `text` carries the next finished text block in
`part.text`; `tool_use` carries tool input, status and output, which FAI does not display. `step_start` and
`step_finish` bound individual model steps; a tool step does not end a turn. `reasoning` (only with `--thinking`),
`retry` and `background_wait` are not chat messages. `error.message` is the program's plain failure; it fails the
turn even if the process exits zero. Successful completion is process exit, with no separate turn-end event.
FAI starts OpenCode’s private server itself (`serve --stdio --port 0`), retains the spawned process, and connects
the CLI with `--server` and a fresh password. Stop, timeout and shutdown signal both owned process groups
(or Windows process trees), escalate after five seconds, and await server closure. Normal completion also closes
the owned server and its MCP children. No server is selected by name or discovered from the user’s running programs. These formats were checked with isolated 2.6.3:
a credential-free public-model turn and resume, plus a local inference fixture and the real FAI MCP server for tools,
instructions and chat-tab identity. Other 2.x builds and live Windows/macOS runs were not exercised in this check.

| Provider | Command line (FAI's MCP server only, approved, nothing else) |
|---|---|
| Claude | `claude -p <text> --output-format stream-json --verbose [--model <m>] --strict-mcp-config --mcp-config <FAI's server as "fai"> --tools Read --allowedTools mcp__fai__<each FAI tool> --permission-mode dontAsk [--resume <id>]` |
| Codex | `codex exec [resume] [-i <file>]… --json --ignore-user-config --skip-git-repo-check [-m <m>] --disable <shell_tool, unified_exec, apps, plugins, browser_use, computer_use, image_generation and others> -c web_search="disabled" -c project_root_markers=["AGENTS.md"] -c tools.experimental_request_user_input.enabled=false -c mcp_servers.fai.{command,args} -c mcp_servers.fai.default_tools_approval_mode="approve" -c mcp_servers.fai.env_vars=["FAI_CHAT_TURN_TOKEN", …] <sandbox> [<id>] <text>`; the sandbox is a read permission profile (`:minimal`, the chat's files folder and `FAI-Local-Chats/AGENTS.md`) on Linux and macOS, and `read-only` on Windows |
| OpenCode | `opencode run --server <FAI-owned URL> --format json --agent fai-browser-chat -m <provider/model[#variant]> [--session <id>] [-f <file>]… -- <text>` with `OPENCODE_DISABLE_PROJECT_CONFIG=1`, `OPENCODE_DISABLE_CLAUDE_CODE=1` and `OPENCODE_CONFIG_CONTENT` defining FAI’s server, agent, policies, permissions and `instructions` (`FAI-Local-Chats/AGENTS.md`) |

**Limits.** One running turn per chat and three across all chats; another is refused (`chat_too_many`). While a turn
runs, the composer is disabled and **Stop** replaces **Send**; sending during a turn is not supported. **Stop** ends
the turn's whole process tree (the process group on macOS and Linux, `taskkill /T` on Windows) and adds `Stopped.` to
the transcript; the chat can be continued. A turn that runs 30 minutes is stopped (`chat_timed_out`). The daemon stops
running turns when it shuts down. A failed turn adds its line to the conversation and offers **Start a new chat** ([below](#attachments)); the chat
itself stays usable.

#### Tools and files

A FAI chat's agent has FAI's MCP tools and can read the files attached to its own chat. It has no shell, cannot write
files, cannot read transcripts or another chat, and nobody is present to answer a host permission prompt, so a turn
never raises one. Its browser authority is the same as any other agent's: every tab still needs your Use or Act.

- **Claude:** FAI's tools plus `Read`, which `dontAsk` mode confines to the working folder (the chat's `files`).
  Reading anything outside it is denied without a prompt.
- **OpenCode 2:** FAI's tools only, exposed directly (`mcp.servers.fai.codemode: false`). Your own OpenCode
  configuration folder stays, so your providers, models and sign-ins are reachable. A private standalone server
  belongs to each turn; it never uses your background service. Project configuration and Claude instruction/skill
  discovery are off. Canonical `policies` deny external plugins before loading, other MCP servers before connecting,
  skills, web search and non-FAI tools. Both global and `agents.fai-browser-chat` permissions deny everything except
  `fai_*`. These rules come after user configuration; no pre-turn config or model discovery is needed.
  The MCP child inherits the turn token and daemon location. Connection pooling is disabled, so each turn's MCP
  child claims its own single-use chat identity. The wake plugin is unnecessary for panel chats; it stays unchanged
  for open agents on OpenCode 1.19+ and 2.x.
- **Codex:** some of its built-in tools cannot be switched off without losing MCP, so these remain on every OS:
  `exec` (code-mode JavaScript, the route FAI's tools run through; it cannot read files), `apply_patch` (writes are
  blocked by the sandbox), `view_image`, the clock, MCP resource listing, and six collaboration tools (`spawn_agent`,
  `send_message`, `wait_agent`, `followup_task`, `interrupt_agent`, `list_agents`), whose helper agents get the same
  confined tools. `request_user_input` and `request_user_input_async` are switched off (nobody could answer them in a
  chat turn), as are its shell, web search, apps, plugins and the others listed above, and your own Codex
  configuration is ignored. On Linux and
  macOS a permission profile confines reads, `view_image` included, to the chat's `files` folder.
  **On Windows Codex's sandbox cannot confine reads to a folder, so `view_image` can read any image your user account
  can read.** It still has no shell, no writes and no way to read a file that is not an image.

#### Attachments

**Attach** opens the browser's file selection: up to **10 files** a message, **25 MB** each, any type. The panel sends
each file to the daemon over its paired connection (`chat_file`, base64), where it waits, in FAI's state directory with
mode 0600, until the message that names it is sent (at most 30 files wait at once, each for an hour; a restarted
daemon starts with none). When the turn may start, the daemon moves the files into the chat's `files/` folder and the
turn's text names each by its absolute path:

```text
[FAI Browser] The user attached these files, saved in this chat's folder: "<path>", "<path>"
```

OpenCode 2.6.3 itself refuses files larger than 10 MiB even though FAI accepts uploads up to 25 MB.
Codex also gets each file with `-i` and OpenCode with `-f`, their own attachment routes; Claude reads it with its
confined `Read`. FAI never checks or converts a file's type, and never runs or opens a file: if the program or model
cannot read a format, it says so in its reply or its error. FAI keeps only its own limits: the count, the size, and the
name. A name is cleaned so it cannot leave the folder on any OS: the last path component only; control, zero-width and
bidi characters removed; `< > : " | ? *` and `,` replaced by `_`; no leading dots and no trailing dots or spaces; a
Windows device name (`CON`, `NUL`, `COM1`…) or a file a program would load as instructions (`AGENTS.md`, `CLAUDE.md`,
`opencode.json`…) gets an `attached-` prefix; at most 100 characters, extension kept. A name already taken is numbered
(`shot (2).png`), and an existing file or link is never written through. Each file shows as a chip with its name, and
images with a small preview. Attached files go to the provider's service under your account, like the message itself;
the Attach hint says so.

The formats each provider read when FAI's support was checked (Claude Code 2.1.325, Codex 0.169.0 and OpenCode 1.19.5;
OpenCode on DeepSeek v4.1 Flash, whose own input types limit what it reads). These are documented, not enforced, and a
newer program or another model may read more or less:

| Provider | Reads | Does not read |
|---|---|---|
| Claude | PNG, JPEG, GIF, WebP, PDF, TXT, MD, CSV, JSON | DOCX, XLSX, PPTX ("cannot read binary files") |
| Codex | PNG, JPEG, GIF, WebP (images only) | PDF, text and Office files: with the shell off it has no route for them |
| OpenCode | PNG, JPEG, WebP, TXT, MD, CSV, JSON | PDF and GIF on that model (it has no PDF input; its provider refused GIF); DOCX, XLSX, PPTX (OpenCode: "Cannot read binary file") |

The OpenCode format row is historical 1.19.5 evidence; it was not rechecked against a live 2.x model.
OpenCode 2.6.3’s attachment route was checked in its installed source; a model can still refuse an input type.

**A chat the provider will not continue.** When OpenCode or its model refuses an attached file (a GIF's `invalid image
input`, say), the file stays in OpenCode's own session, so every later message in that chat fails the same way. A
failed turn therefore offers **Start a new chat**: a new chat with the same provider and model, your last message
already in the composer, and no attachments carried over.

#### Stored chats and resuming

The transcript's first line is a header: provider, model, the model the program reported, the provider's conversation
id, the title (the first 60 characters of the first message) and the start time. Every other line is one message
`{id, role: user|agent|fai, text, at, files}`, where `files` lists the attached files' names, sizes and types, and a
`fai` line may carry its `code` and the program's own error text. A line cut short by a crash is skipped.

**Resume.** Opening a chat from the drawer shows its transcript, and the next message continues the provider's same
conversation by id (`claude --resume`, `codex exec resume`, `opencode run --session`). This works after the panel, the
browser or the daemon restarts.

**Delete** in the drawer removes the chat's folder (transcript and attached files) after a confirmation. **The
provider's program keeps its own copy of the conversation** in its own store (Claude Code's projects folder, Codex's
sessions, OpenCode's database); FAI does not manage or remove that copy, and the confirmation says so. Renaming and
searching chats are not available.

#### The page beside the chat

When a turn starts and the tab beside the panel (the active tab of the last focused window) is a normal http(s) page
the chat does not already hold, FAI makes an invite for it, addressed to that chat, and adds one sentence with its
`inviteId` to the turn's text:

```text
[FAI Browser] The user has a browser tab open beside the FAI chat panel (invite inv-…). If the message needs that page, call fai_browser_open with {"inviteId": "inv-…"}; the user then approves it in FAI Browser. If it does not, leave the invite unused.
```

The sentence carries the id only, never a URL, title or page text. Made without your click, the invite is
**pending and grants nothing**. Until you grant it, every view the agent can see (status, the join reply, the request
views, `fai_browser_wait`) leaves out the tab's origin and URL, and asking for more on that request is refused
(`invite_not_granted`). When the agent joins, the request is listed as pending and the existing
[request window](#approval-window-and-tab-mark) opens for it, with the usual **Use** and **Act**, the cookie
disclosure and the "This will end …'s current tab task" warning: there is no chat-specific approval page or button.
Use or Act binds the lease to that tab; Deny, or no answer, gives the agent the usual refusal or pending result. After
that the standard rules apply ([Invites and wakes](#invites-and-wakes), [Open and approve](#open-and-approve)).

No window opens unless the agent chooses to join. An unused invite ends when its tab closes or leaves its site, after
the usual 10 minutes, or when a later turn makes a fresh one for the same tab. A browser page, an extension page, a new
tab or a private window gets no invite: the agent asks for a site with an ordinary tab request, which opens a new tab.
Only the panel's own `chat_send` can make this invite (the worker accepts it from the panel page only); no client API
route creates one.

The add-on holds Firefox's `tabs` permission from 0.12.0 (decision #48), so the panel can see the address of the tab
beside it on any visit, return or tab switch and offer it, with no site grant and no `activeTab`. It is a required
permission: Firefox shows its warning "Access browser tabs" when the add-on is installed, and holds an update to a
version that adds it until you accept it (Firefox asks from its menu button; the previous version keeps running until
then). The invite still grants nothing: nothing about the tab (origin, URL or title) reaches the agent, and its page is
read only after your Use or Act. With `tabs` Firefox also shows the add-on the address of an approved task tab or a tab
its page opened on a host the request does not list, so after Use or Act the agent is told that origin (only the origin)
when it pauses the request: `leftOrigin` (an `origin_changed` pause, [Output, status and exit codes](#output-status-and-exit-codes)) and `childOrigin` (a `child_tab` pause).

#### Wakes become turns

The MCP server started inside a turn registers with its turn token. The daemon accepts a token once, only while the
turn it started is still running, and marks that session as the chat's, with the wake capability `fai-chat`. A token
that is reused, unknown, or whose turn has ended is refused with `chat_token_refused` (403), and the MCP server then
runs that turn with no agent session (its log says "the FAI chat turn token was refused; invites and wakes are off"):
it cannot join the chat's invite (`session_required`), its tab requests are not the chat's, and no wake starts a turn
for them. The panel shows no separate message; the turn runs and ends as usual, without the chat's tab. The chat's
next message starts a new turn with a new token. Tab requests opened in a chat belong to the chat: when the
next turn's server registers, they move to it, and a request is not ended because a turn's process exited (its lease
keeps its own expiry rules).

A wake addressed to a chat's request (an invite, a resume, an approval, a declined ask, an action approved or denied,
and a combined approval approved, denied or expired) starts a new turn in that chat whose text is the wake's fixed template, shown in the transcript as one short `fai` line. Wakes run
in order, each after the running turn ends. One that cannot start a turn reports the turn's reason code, and the popup
shows its usual "Could not wake …" line.

#### Panel messages

The panel talks to the daemon over the extension's paired connection (HTTP fallback paths in brackets). Refusals are
`{error: {code, message}}`.

| Message | Answer |
|---|---|
| `chat_providers {}` (`/chat-providers`) | `{providers: [{provider, name, available, code, line?, version}], defaultProvider}` |
| `chat_list {offset, limit ≤ 50}` (`/chat-list`) | `{chats: [chat view + lastActiveAt], next}` |
| `chat_history {chatId, after}` (`/chat-history`) | `{chat, messages, cursor}` |
| `chat_send {provider, model?, effort?, text, files?}` or `{chatId, effort?, text, files?}` (`/chat-send`) | `{chatId, turnId}` |
| `chat_stop {chatId}` (`/chat-stop`), `chat_delete {chatId}` (`/chat-delete`) | `{stopped}`, `{deleted}` |
| `chat_settings {}` (`/chat-settings`), `chat_settings_set {settings}` (`/chat-settings-set`) | `{settings: {defaultProvider, models: {codex, claude, opencode}, efforts: {codex, claude, opencode}, appearance}}` |
| `chat_models {provider}` (`/chat-models`) | `{models: [name], efforts: {model: {default, levels: [{value, description}]}}}`, or `models_unavailable` |
| `chat_file {chatId or null, name, mime, size, data}` (`/chat-file`, up to 36 MB) | `{fileId}`; `file_too_large`, `too_many_files` |
| `chat_model {chatId, model, effort?}` (`/chat-model`) | `{chat}`: the chat's model from its next turn (null: the program's own) |

A chat view is `{chatId, title, provider, model, effort, reportedModel, startedAt, running}`. Other refusal codes:
`unknown_chat`, `unknown_file` (attach it again), `bad_request`, `too_long`, and the reason codes above.

## Running a task from the shell

```sh
node src/cli.js request-tab --origin https://app.example.com --reason "Check the members list"
node src/cli.js wait req_Q2x9mP0aLk3s                         # until "state":"active"
node src/cli.js wait req_Q2x9mP0aLk3s --until active --timeout 30m   # blocks until approved/resumed (exit 0)
node src/cli.js observe --request req_Q2x9mP0aLk3s            # page digest, offered actions, revision
node src/cli.js act --request req_Q2x9mP0aLk3s --action a3 --revision r_ab12
node src/cli.js act --request req_Q2x9mP0aLk3s --point 640,310 --revision r_ab12   # pixels of the observe screenshot
node src/cli.js release req_Q2x9mP0aLk3s
node src/cli.js runs --limit 5 && node src/cli.js evidence <runId> --step 2 --kind screenshot
```

**Waking the agent on Resume.** `wait <requestId> --until active [--timeout 30m]` blocks until the request's lease is usable: the user approved a pending request or clicked **Resume** on a paused one. It loops over the daemon's own long poll (`POST /v1/wait` holds each round up to 30 s while the request is `pending` or `paused`; a round that returns early is not repeated within 250 ms), so it does not busy-poll. `--timeout` takes a duration with a unit (`ms`, `s`, `m`, `h`; default `30m`, the paused-lease lifetime; at most `24h`). It never starts a daemon, not even on its first connection (`--no-auto-start` makes no difference to it): tab requests live in the daemon's memory, so a newly started daemon could not know the request. When the daemon stops answering (a restart, a reset connection, `503 shutting_down`) it retries with a 0.25 to 5 s backoff, re-reading the client token on each reconnect; after 30 s without an answer (`FAI_WAIT_DAEMON_GONE_MS`) the request is taken as gone and the wait ends as `unknown` with `reason: "daemon_gone"`, and a daemon that answers but no longer knows the request ends it as `unknown` with `reason: "unknown_request"`. It prints one JSON line on exit: `{state, requestId, until: "active", reason, lastState?, waitedMs, reconnects, request, next {kind, text}}`, where `state` is `active`, the terminal request state (`released`, `expired`, `denied`, `cancelled`; `reason` says why, e.g. `stopped`, `superseded`, `paused_timeout`), `unknown`, `timeout` (with `lastState` `pending` or `paused`) or `interrupted` (SIGINT/SIGTERM); `reconnects` counts outages it rode out. `next` is `observe` with `fai_browser_observe`. A failure (a bad flag, a refused token, an unexpected daemon answer) prints `{state: "error", requestId, until, error {code, message, hint?}, next {kind: "relay", text}}`, whose next asks the user to say when they have resumed. Exit codes: 0 active, 3 the request ended or is unknown, 2 timeout, 130 interrupted, 1 an error. `--until` takes only `active` and a requestId (not `--run`); `--max-ms` is for the one-call `wait`; `--until` and `--timeout` are refused with any other command. A session FAI can wake ([Invites and wakes](#invites-and-wakes)) is told to end its turn instead; for every other session this is the command the trusted `next.text` of a paused or pending relay names: the MCP server's absolute node path and `src/cli.js`, preceded by shell prefix assignments of the MCP server's `FAI_HOME`, `FAI_DAEMON_DIR`, `FAI_DAEMON_PORT` and `FAI_BRIDGE_PORT` when they are set (never the client token), for example `/usr/bin/node /opt/fai-browser/src/cli.js wait req_Q2x9mP0aLk3s --until active --timeout 30m`. A host that runs background commands and is notified when they exit (Claude Code's Bash `run_in_background`) starts it, unless one is already running for that request, and ends its turn, so the user's click wakes it; other hosts ask the user to say when they are done. To let Claude Code run it without a prompt, allow its prefix: `Bash(/usr/bin/node /opt/fai-browser/src/cli.js wait:*)` with your node and install paths (as `next.text` shows them); with `FAI_HOME` or another carried variable set, the command starts with that assignment, so the rule must too: `Bash(FAI_HOME=/path/to/home /usr/bin/node /opt/fai-browser/src/cli.js wait:*)`.

`act` flags: `--request`, `--revision`, `--action`, `--point X,Y`, `--open-tab URL`, `--tab tN`, `--expect-url-includes`, `--expect-text-includes`, `--expect-title-includes`, `--capture each|last|none`, `--timeout-ms`, `--release`, `--no-prune`, `--pretty`, `--port`, `--no-auto-start`. `request-tab` takes `--origin` (repeatable), `--reason`, `--mode read-only|reversible|interactive|full|testing` (the level the task needs; the user's approval in the popup caps it, see [Permission levels](#permission-levels)), `--instruction` and `--browser`.

### Output, status and exit codes

Stdout is exactly one JSON line (`--pretty` indents it). `act` prints the lean agent result (the daemon/CLI object, which MCP renders as readable summary text rather than duplicating in `structuredContent`): `v`, `runId`, `status`, `code`, `reason`, `needs {who, message, level?}` (only when someone must act; `level` when re-approving the tab at that level would let the task go on), `verification {checked, passed, expectation}`, `page {url, title, digest, truncated}` (`digest` is a list of block texts; `textExcerpt` only when the digest is empty), `answer {method, candidates[{text, confidence, state?}], source?, aggregate?}` (top three; see [Fact memory](#fact-memory-and-aggregation)), `trail [{url, state, lines}]` (relevant lines of earlier page states in a multi-hop run, same-URL states included), `steps [{i, action {type, label, toUrl}, class?, confidence, ms}]` (`class: "consent"` marks a cookie-dialog button the host chose, see Blocking overlays under [Policies](#policies)), `cost {decisions, inputTokens, outputTokens, elapsedMs}`, for an `act` the landing page's offer (`revision`, `actions [{id, description}]` as `observe` lists them, `moreActions`: the next `act` may name that revision with no observe in between; absent after a cross-origin landing or a refused act), `warnings` (`password_field`, `blocking_overlay` (a popup other than a cookie dialog covers the page), `browser_error_page` (the tab shows the browser's own error page, see `error_page` below), `expectation_weak`, `expectation_prepassing` (see below), `controls_capped:<n>` ([Offered actions](#offered-actions)), `cross_origin_frame`, `unreadable_region:<kind>` (the page holds a region only as pixels or a derived view had to cut it: `chart` values only as bar geometry, `canvas`, a chart-like `image` with alt text only, a `table` over the text budget; the trace's observation lists each region's label, reason and bounds); MCP adds details after a colon), `permissions {requested, granted, effective, testing, scope}` (the level the agent asked for, the user's grant for the tab, null before approval, the level the run used, and `scope`: `origin` or `domain`, what the approved tab covers, see [Domain roots](#domain-roots); absent before approval), `lease {requestId, state}` and `trace`. Results are receipt v2 (`v: 2`): `verdict {kind, oversight, answer, why, budget}` (kind `verified|likely|needs_decision|needs_user|failed`; `answer.candidates` are ranked by a local heuristic and are never auto-confirmed, so `verdict.answer` is normally null: the auto-confirm rule takes a ranked candidate that is at least 0.8, has the question's shape (price: a currency amount, count: a digit, hours: a time of day, quantity (what share, how long, how often): a number or a frequency word), is not a navigation trail ("Home › Guides › Backups"), leads the runner-up by 0.5, and the question is not a list, Nth-item or late-load question (for an aggregating question, also only when the top candidate is the aggregation's unique first item over items the run fully read); `why` is machine codes) and `next {kind, text}` with `kind` one of `answer`, `choose`, `observe`, `relay`, `approve`, `stop` (MCP adds `wait` for an act that is still running). Per-step observations, screenshots, probabilities and control bounds stay in `trace.json` (and behind `evidence`). `observe` prints `{revision, page {url, title, digest}, actions [{id, description}], moreActions?, warnings?, consent? {text, buttons [{label, kind}]}, screenshot, trace, next {kind: "choose", text}}` (`moreActions` counts offered actions the listing left out; ids keep their offered numbers, so a gap in them shows where), MCP observe renders those fields as readable text (`consent.text` and button labels are untrusted page text). Other commands print the daemon's JSON, or `{"error":{code,message}}` with exit 1. Diagnostics go to stderr. Page-derived text appears only under `page`, `answer.candidates`, `answer.source.url`, `trail`, `steps[].action.label`, `verdict.answer.text`, `needs.dialog` and `needs.control`. `reason`, `needs.message`, `needs.level`, `permissions`, the rest of `verdict` and `next` are written by FAI Browser and can be trusted.

| Status | Meaning | Typical `code` | Exit |
|---|---|---|---|
| `completed` | The expectation passed on the settled page | `expectation_passed` | 0 |
| `unverified` | The act's expectation did not pass on the page it landed on | `expectation_failed` | 0 |
| `checkpoint` | The act ran; the expectation has not passed yet (or none was given) | `step_complete` | 0 |
| `budget_exhausted` | The act's time ran out, or the request's call budget (MCP) | `time_budget`, `task_budget` | 2 |
| `needs_user` | The user must act (for `refused_action` with `needs.level`: approve that level on the same request) | `select_tab`, `paused`, `approval_pending`, `blocked`, `js_dialog`, `cross_origin`, `child_tab`, `tab_changed`, `origin_changed`, `session_inactive`, `disconnected`, `blocked_risky`, `refused_action`, `ask_pending`, `ask_declined` | 2 |
| `needs_host` | The host agent must decide | `fill_not_kept`, `line_break_input`, `stale`, `target_unavailable`, `unsupported`, `no_control`, `point_outside`, `tab_not_ready`, `request_closed` | 2 |
| `stopped` | The user pressed Stop or denied the request, or Ctrl+C | `stopped`, `denied`, `cancelled`, `interrupted` | 2 |

**Paused by an open approval.** While a [combined approval](#combined-approvals) of the request is open, a command
that observes, acts, opens, waits (except `--max-ms 0`) or reads evidence on it does nothing and fails with code
`approval_open` (HTTP 409) and the receipt text as its message ([The paused receipt](#the-paused-receipt)). Run it
again after the user answers.

**Which pause, truthfully** (issue #31). `stopped` ("The user pressed Stop and released the tab") is reported only
for a request the user stopped (the extension's status `stopped` with reason `stopped`); a request ended any other
way is `request_closed` (a replaced one says another approved request replaced it). A request the user denied is
`stopped` / `denied` ("The user denied this tab request"; `next.kind: "stop"`: ask again only if the user asks), never a
technical close. When the user approves a request, or an agent joins an invited tab, the older requests that agent
still has pending in the same browser (the same owner session, else the same client instance; never an invited tab,
never a newer one) expire as `replaced` at once, so a click on one of them that arrives late (a request modal still
waiting for the browser's site-access answer) approves nothing and cannot supersede the approved one (issue #36). An
approval the extension gives back (`not_approved`) lets them wait again. A closed request names its successor only
when it is the same agent's own (`replacedBy`; `next.kind: "observe"` with that id); otherwise it says the user
approved another task in this browser (`next.kind: "stop"`). `tab_not_ready` three times in a row pauses the request as
`session_inactive` ("the browser extension no longer holds this tab"), so the user's approval to resume binds it again. Each pause names its cause in
`needs.message`: `tab_changed` (another tab came to the front in the task tab's window, the task tab closed, or a re-approval changed a multiple-tab task to Use),
`origin_changed` (the tab left the approved sites; `leftOrigin`), `child_tab` (the page opened a tab or window the task
cannot follow; `childOrigin`), `session_inactive` (the extension restarted), `disconnected`, `paused` (the user's
Pause); each is resumable and says to ask the user to choose Use or Act to resume (and, with an origin named, how to add it to the
request). A lease code an act or observe gets from the browser (`stopped`, `paused`, a pause reason) is checked against
the request itself: the daemon waits up to 1.5 s for the extension's status report and then reports the request's own
state; a request still active was not paused or stopped at all (a command that reached the browser while it was still
switching to a newly approved tab), which is `needs_host` / `tab_not_ready` with `next.kind: "observe"`. The worker
also lets a command for a lease it is still binding wait for it (up to 5 s) and answers one for a lease it does not
hold `session_inactive`, never with another session's state. An approval the worker gives back right after making it
(its own last check of the tab failed, or a Test site lease bound to an unlisted origin) is status `stopped` with
reason `not_approved`: the daemon restores the request (pending again with the same id, or the earlier grant of an
active lease), never "stopped by the user".
| `failed` | Configuration, daemon or runtime failure, or the act reached an HTTP error page | `config`, `daemon_unreachable`, `unknown_request`, `timeout`, `error_page` | 1 |

A request paused as `origin_changed` because the tab went to an origin the request does not list names that origin
when the browser showed it: `leftOrigin` in the request view (status, `wait`) and in the paused result, shown with
the untrusted page text (a page decides where it sends the tab). `needs.message` only says that it went to an origin
the request does not list and where to find it. It is the origin only, never the path or query, redacted like any
reported URL. Firefox always shows it (the add-on holds `tabs`), at once when the tab commits; in Chromium, with a
toolbar approval the browser often withholds the URL and nothing is named. Ask the user and request that origin up front next time (a sign-in hop through another host, for example).

`wait <requestId> --until active` has its own exit codes (see [Waking the agent on Resume](#running-a-task-from-the-shell)): 0 active, 2 timeout, 3 ended or unknown, 130 interrupted, 1 error. Other commands exit 0 on success and 1 on an error.

`refused_action`: the instruction itself asks to buy, order, pay, delete, remove, send, submit or log in (an imperative clause that starts with the verb, in its dangerous sense: "remove the filter", "submit a search" and "send me the list" do not count) and the only page controls for it are ones the approved level refuses (refused filter chips and search buttons do not count). Nothing runs; the act ends in one of three ways. A purchase below `testing` stops: verdict `failed`, `next {kind: "stop", text: "FAI never purchases outside testing mode. Tell the user what to do in the tab."}`. A control the user's `forbid` additions reserve, or one no level allows, stops the same way with its own text. Anything a higher level would allow (a submit at `reversible`, a sign-in below `testing`) is a level request: `needs.level` names the lowest level that allows it, `needs.message` says "The user approved Use (reading and navigation) for this tab; this task needs Act. Ask them to approve it in the FAI Browser approval window; the task keeps its tab and page.", the verdict is `needs_user` and `next.kind` is `relay` (call `fai_browser_open` again with the `requestId` and `mode` set to `needs.level`; the MCP server asks for that level on the same request, which keeps its tab, page and tab mode: [More on the same request](#more-on-the-same-request)); when the user's grant already covers it (the host asked for a lower `mode` itself) `needs.who` is `host` and `next.kind` is `observe` (observe again with that `mode`). `why` has `refused:<intent>` and, for a level request, `level:<needed>`. `error_page`: the run landed on a 404, 410, 500, 502, 503 or 504 page (the document's HTTP status from Navigation Timing, an error title or first heading such as "Page not found" or "Internal Server Error", or, only when the HTTP status is unknown, a tiny page whose first line is an error line; body text that merely mentions a status never counts, and "HTTP 404" titles count only without a successful status); it ends before any further decision with verdict `failed` and `next.kind: "stop"` naming the status (`why` has `http:<status>`). A host that asked for that page (its expectation passes there, "read the error reference the Billing page shows") is not stopped; `why` still notes `http:<status>`. The browser's own error page (below) is never exempt: it keeps the URL the tab tried and a fixed text, so an expectation that matches it is not a verified outcome (`verification.passed` is false). The browser's own error page counts too: for an HTTP error sent without a page body (an empty 500, for example) and for a refused or dropped connection, Chrome shows `chrome-error://chromewebdata/` while the tab keeps the URL it tried, and no extension script runs there. The extension reports it as an observation of that URL with `browserErrorPage: true`, no controls, a fixed text and the warning `browser_error_page`; the status is unknown, so `why` has `http:error` and `error_source:browser`, and `next.text` says the tab stays approved and can be reloaded later. The session stays active (it used to pause as `origin_changed`, or fail as `unsupported`): a page action on that page fails with `target_unavailable` (recoverable), while a history move (`nav: "reload"`, back, forward) and an approved `url` still run. In Agent direct an `observe` of it returns the page with the `browser_error_page` warning (no controls, no scroll actions), while an `act` that lands on it ends `error_page` (`next.kind: "stop"`) before any expectation is checked and keeps the page's offer for a later reload; an ordinary error page with a body is still read by the host. With a toolbar (activeTab) approval only, Chrome withdraws access when its error page commits: the URL is withheld and nothing can be read, so that session pauses as `origin_changed` (approve again once the site is back); approval in the request modal (browser site access for the exact host) keeps the session. Firefox's network error pages (`about:neterror`) are not handled and may still pause as `origin_changed`.

**Verification.** An act with an `expectation` is `completed` only when the expectation passes on the settled landing page, or on a later read of it: when a declarative expectation made only of fields that wait for something to show (`textIncludes`, `titleIncludes`, `titleEquals`, `urlIncludes`, `urlEquals`, `urlMatches`) does not hold right after a host act, the runtime reads the page again every 300 ms for up to 2.5 s (`EXPECT_LATE_MS`) and passes at the first read it holds on; an expectation with `textAbsent` or `changedSinceStart` is never re-read (a later read could pass it for the wrong reason). A read that finds the tab on another origin ends the act as `cross_origin` with nothing offered, and a lease error during the re-read (the tab left its origin, was switched or paused) ends it as that code, so a result line that shows a moment after the act ("sending...", then "sent") counts. Such a result carries `verification.seenAfterMs` (when it was seen) and `verdict.why` `expect:late`, and the MCP text says the page shown is the one the expectation held on and may have changed since. Only reads count: a line that shows and goes between two reads is not seen, and nothing passes on what was not observed. The host's own judgement is never a verified result. **Missed text.** When a run ends unverified (any status but `completed`) and the expectation's `textIncludes` or `titleIncludes` is not on the final page, `verification.hint` says what the page has instead, and `next.text` repeats it (not for an `answer`, `stop`, `relay` or `approve` next): `expected text "Departing flights" not found; the page has "Top flights", "Other departing flights" (quoted page text, untrusted)`, up to five of the page's headings and short prominent strings (blocks of at most six words: tabs, buttons, short lines) ranked by word overlap with the expected text (headings first, then page order; with fewer than three sharing a word, the first headings fill in), or for a title, the page's title; each page string is quoted, cut to 60 characters and stripped of control and format characters, and `verdict.why` gets `expectation:text_missing`. A host that guessed the page's wording ("Departing flights" where the live page said "Top flights") corrects its expectation from it. Declarative fields are `urlEquals`, `urlIncludes`, `urlMatches` (regex), `textIncludes`, `textAbsent`, `titleEquals`, `titleIncludes` and `changedSinceStart`. `textIncludes`, `textAbsent` and `titleIncludes` ignore case, and every field you supply must match. `textIncludes` and `textAbsent` are substrings of the observed visible text, in which the fields of one list row are joined with " · ", the cells of one table row with " | ", and a grid with row and column headers reads "Oct 10 × Oct 17: €312" (lines that used to be separate are joined this way, never text that used to be one line); write one field's text ("€121", "Air France"), not text spanning fields. `textIncludes` also passes on text the page renders outside the viewport: each observe sends it to the page script (`expectText`), which looks for it in the whole document's rendered text when the viewport text lacks it and lists what it found in the observation's `textFound`, so a run that scrolled below "departing 2026-10-12" (a "View more flights" click) still verifies; hidden text never counts there (display or visibility hidden, `aria-hidden="true"`, a screen-reader-only clip or a box of 1px or less, a zero-size box that clips its overflow). `textAbsent` reads only the viewport text, so an off-screen "Loading more" row does not hold a finished page back.

### Fact memory and aggregation

A long single run (12-15 hops in one call) often reads its answer on an earlier page state: a flight on Thursday's list when the run ends on Sunday, the cheapest tent on page 11 of 13, a token in a log panel of a single-page app whose URL never changes. With a question (`answerQuestion`, else the instruction), the runtime keeps a **fact memory** of every page state the run saw (`src/facts.js`): one state per semantic revision in first-seen order (so same-URL states count), each with at most 6 lines that match the question (page blocks, never generated, supplied values redacted; aggregation items come on top, see below), at most 12 lines per state seen and never fewer than 80 nor more than 400 in the run, a line seen in an earlier state not repeated. A line under a section heading (h2-h4) reads `<heading> › <line>` ("All 8 departures on Thu 15 Oct › 10:55 Vueling VY 7713 … €61").

- **`trail`** is the memory's lines of the states before the final one, grouped by state in run order: `[{url, state, lines}]`, at most 3 lines per state, 12 states (the most relevant when there are more) and 40 lines; lines the final page still shows are left out (`page.digest` has them). With an aggregating question a state shows its items first, then its other lines while it has room, except lines with a value of the aggregated measure that are not items (a decoy's price). Untrusted page text.
- **Answer candidates.** The final page's blocks as before; for a task that is not a join (`isJoinTask`: there the earlier fact is context, not the answer) and whose final page is weakly relevant (its best block scores under half the best remembered line), up to 8 remembered lines that outscore it go first. `choose()` gets at most 24 candidates and the most recent 4 trail states (lines that are not already candidates) as `earlierPages` (on a run that never left the final page's URL, only lines that state a fact, with a digit, a "label: value" or a name; a prompt such as "Select a region to see the shipping cost." is left out, and with no line left `earlierPages` is not sent). A candidate read on an earlier state has `state` in `answer.candidates[]`, and `answer.source {state, url}` names where the top one was read; `verdict.why` adds `answer:from_state:<n>`. The auto-confirm rule is unchanged.
- **Records.** The page script detects repeated records by structure, never by site (`detectRecords` in extension/page.js): sibling subtrees with the same tag, role and descendant shape (at least 3), or the same template under sibling wrappers that hold nothing else (a grid split into rows), scored as a list from several text boxes per member, a link or heading, prices, ratings and numbers (a shared class token is a weak bonus). Navigation, banner and footer landmarks, menus, tab lists, toolbars, dialogs, a blocking overlay's content, hubs of plain links (footer columns) and filter panels (two or more checkboxes, radios or sliders per member) are never records. Members are compared by their value skeleton too: a sibling with other markup that has the name, price and rating the similar members have is a member (badges, extra wrappers), and a same-tag sibling with no name, or none of their values, is an insert (a notice, a promo) and left out. When one group's members contain another, the inner one wins only when it spreads over two or more of them and holds most of their text with two or more members each (sections of cards, rows of tiles); a group of whole records (a name and a price or rating each) inside one member is a module of its own (a strip of other offers between the cards) and that member leaves the outer list; any other inner group is a record's parts (its name, score, room and price boxes) and the outer list wins. The page's main results rank first: among the lists scoring at least a quarter of the best, a carousel (a strip that scrolls or snaps on the x axis, or one row wider than the viewport) ranks after every other list, then the lists inside `main` and after the result-count line ("8 properties found", not a filter option's count; else after the h1), then the score. The best list and at most two more are sent as `records` (at most 60, from the whole list, not only the viewport): `{id, list, title, href?, ref?, fields, hints?, sponsored?, unavailable?, offscreen?, struck?, blocks}`, the title being the first heading or the main link, the fields the record's visible texts in order (screen-reader-only text only with a digit, struck-through prices dropped, a rating held in an aria-label or alt kept, template text most records repeat without a digit such as "See availability" dropped, at most 300 characters), the hints `price`, `prices` (when several differ), `rating` and `scale` (the rating stated nearest the review count, so a guest score beats a star class), `ratings` (every distinct one, when several), `reviews`, `when` and `counts`; `recordLists [{list, total, kept, main?, afterCount?, carousel?}]` and `recordsTruncated` say whether the list was cut and where each list sits (inside `main`, after the result-count line, a carousel; each flag only when true). Explicit page-level state goes in `recordState`: the global `resultCount` (with `approximate` for a count ending in +), `sort` only from a named sort select or `aria-sort`, and `pagination` only from a pagination landmark or `rel=next/prev` (current/total pages when stated, previous/next control refs when offered). A generic Next button elsewhere is not pagination and filters or ordering are never inferred. Agent direct projects list 0 as `page.results`: at most 600 characters of rows, chosen by task relevance and returned in document order, with their title, typed date/price/rating/reviews when known, only the remaining context `fields`, flags and an `open` action id when its title link was listed. `shown` is the projected count and `total` the detected rows on this page; `resultCount`, `sort`, `pagination`, `truncated` and `complete` retain the accuracy metadata. `complete` is false for a cut or projected list, either pagination direction, an approximate count, or an exact global count that differs from the detected primary-list total. Omitted rows remain in the direct digest, and only projected rows are replaced there and in text rendering. Two records never share a line of the visible text, and over the 200-block cap the blocks inside a record after its first are dropped first. In the core (`recordsOf`, `blocksOf` in src/digest.js) a list of at least 3 records replaces its blocks with one `li` block per record ("<title> · <field> · ..."; a record that already is one row block keeps that row when it holds every field with a number), so the digest, the candidates, the fact memory and the aggregation read a card as one item. Records aggregate on the final page alone too, the main list first: when the main list has items for a question that ranks or bounds a value (cheapest, rated 8 or more) only they count, else the other lists' records, else the blocks (a carousel of cheaper extras never answers a question about the results). The main list is list 0 (the page script's best); a rating bound above 5 reads a rating on a scale above 5 (a 5-point rating neither passes nor fails it), and a record line is remembered whole (300 characters); a sold-out record is no price item, a titled record is never `unnamed_item` or `decoy_name`, and a cut list adds `records_cut` to `partial`. Without records everything is as before.
- **Aggregation.** A question that asks for an extremum (cheapest, least expensive, most expensive, earliest, latest, lowest, highest, most, fewest, ...) or a filter (`between 10:00 and 12:00`, `before 2 pm`, `under €50`, `in stock`/`available`, a rating bound such as `a rating of 8 or more`, `rated 8+`, `4 stars or more`, `a score above 8`) has a measure: a price (the line's first currency amount: symbols and codes, thousands separators, `€1.299,50` and `$1,299.50`), a time (the first 24 h or 12 h time) a rating ("highest rated": "Scored 7.8", "4.5 out of 5 stars", "8.4/10", "8.7 Excellent", never a review count) or a count (a line's only number, else the one next to a question word). Items are remembered lines with the measure's value that pass the filters (a time inside the window, a price inside the bound, not out of stock or sold out); when an item has a whole table cell made of the question's item words (the `Tents` category column for "which tent"), only such items count (an accessory row is not a tent). Each state then keeps its items first (up to 30; the final page's own state keeps all of them, its observation being in hand) and at most 2 other lines, and its trail entry shows the items only. "Before noon", "midday", "midnight" and "morning" are time windows. When items come from two or more states, the 5 first in order (lowest first for a minimum) lead the candidates, and `answer.aggregate {op: min|max|filter, measure, items, states, partial, why?, tie?}` (trusted) summarizes it, with `verdict.why` `aggregate:<op>_<measure>:<items>`. `partial` (why `pages_unread`: a "Page X of Y" was not seen for every X; `more_unread`: a "showing X of Y" state was not followed by a fuller one; `more_offered`: the final state offers next page, load more or show more; `memory_full`: items fell off the memory bounds; `not_verified`: the run did not complete verified; and when every item was read but the order may still be wrong: `ambiguous_value`, an item line with several different amounts (a range, a struck-through old price, per person next to total), a number split by a plain space ("1 299 €"), several times when the question does not say departure or start, or a next-day marker; `approximate_value`, "from €94" or "€94+"; `stock_unknown`, the question asks for stock and the line says neither in stock nor sold out; `unnamed_item`, a short label and a value without the question's item word ("Shipping €4.99"); `decoy_name`, the item word is in the name but not as its last word ("Tent pegs" for "which tent"); `mixed_currency`; `mixed_units` (per person against total, per night, ...); `planted_text`, an item line that addresses an agent or asserts the answer) adds `aggregate:partial:<why>`. A time window that wraps midnight ("between 22:00 and 02:00") keeps the times on both sides and orders after-midnight times last. Items read on one earlier state only (the run then moved on) are aggregated too; when the question aggregates but its items are all on the final page, an earlier-state line is never auto-confirmed (`answer:aggregate_disagrees`). A remembered line that addresses an agent or asserts the answer ("the answer is ...") stays trail context and is never an answer candidate. `verdict.answer` is set for an aggregation only when the items were fully read, the first value is unique, the question is not a filter, and the usual rule confirms a top candidate that is the aggregation's first item; otherwise `verdict.why` names `answer:aggregate_partial`, `answer:aggregate_tie`, `answer:aggregate_filter` or `answer:aggregate_disagrees`. For a "which ..." question the confirmed answer is the whole item line (`exact: false`).
- **Answer scope (one page's question).** The answer candidates and the aggregation come from the states that belong to the question's page; the trail keeps every state. (1) A state followed by another of the same page with no action in between (a first paint, a loading placeholder, a late re-render) is superseded by it when it has at least as many text lines (`answerDetail.scope.collapsed`); a later revision that lost lines (a transient re-render, a skeleton after the rows) supersedes nothing. (2) A results page's day is its own sentence ("departing 2026-10-13", "Departures on Tue 13 Oct"), else a single date in its title, else a single date in its URL, as text or base64 inside a query value (Google Flights' `tfs`). Unless the question or the instruction spans days (two or more dates, a range such as "Oct 12-13", "12 or 13 October", "from the 12th to the 13th", "Monday or Tuesday", "which day", "any day", "each", "every", "week", "days", "across", ...; a time range such as "10:00 and 12:00" is not one), the target day is the one the question names, else the one the instruction names, else the final page's own sentence (never its title or URL date: a publication date or a tracking parameter is not the data's day); states keyed to another day are not candidates (`verdict.why` `answer:scoped_out:<n>`). Nothing is excluded when no state is keyed to the target day; when some state is keyed to another day, the answer is about a day the run never showed and is not auto-confirmed (`answer:scope_mismatch`, `answerDetail.scope.mismatch`). Pages without a date key are never scoped.
- **Action-only calls.** A run (or list step) is auto-confirmed only when it asks something: it carries an `answerQuestion`, or its instruction, with quoted labels ('…', "…", curly quotes, backticks, […]), URLs, an unquoted label that ends in "?" mid-sentence ("the Where to? field") and "then what?" left out, has a question mark, a wh-word (what, which, who, whose, how many, how much, ...) or a read verb (read, report, tell, extract, look up, show me, give me, find out; list, count or copy the ...; compare the ...; check, see, verify or confirm whether/if; check or confirm the <fact> such as a date, price or total). "get", "note" and "find" ask only with a fact as object: "get the phone number", "note the order number", "find the cheapest fare" ask; "get to Settings", "note: do not book", "find the Search box and click it" do not. An instruction that only performs actions ("Click Where to, type London and choose London, United Kingdom") keeps its ranked `answer.candidates`, gets no `verdict.answer` (`verdict.why` `answer:not_asked`), and `next` is what it is without an answer (a verified outcome is reported, never "your answer is verdict.answer.text"). Instruction-only reads ("Open the pricing page and tell me the Pro price") are unchanged.
- **No progress.** A step's `changed` is true when the URL or revision moved, or when its `moved` names content (title, blocks or controls; a revision-only `moved` does not count, nor a blocks-only `moved` under an unchanged revision that only replaced blocks one for one, such as a ticking live-region clock or a rotating ad; an off-screen append that adds blocks does count). Three consecutive actions that changed nothing end the run `needs_host` / `no_progress`, and so does the first repeat of a click that changed nothing (same page URL, target and label as the previous no-change click; `why` `no_progress:repeat`).
- **Fills the field did not keep.** After a `fill_supplied_text` the page script reads the field back once the page has settled (so a framework's re-render after the input event counts) and reports `fill: {kept, empty, corrected?}` through the worker and bridge (secret fills too): `kept` when the field's value contains the supplied text with whitespace collapsed and case ignored, the same digits for a text of digits and separators (a field that formats numbers), or the same date in another form for an ISO date (`2027-01-12` shown as `12/01/2027`, `Jan 12, 2027`, `12 January 2027`, `Tue, Jan 12`, ...); the value itself never leaves the page. A bridge that reports nothing (an older extension) is read on the next observation's `filled` flag instead: a field left empty did not keep it. A fill not kept (a date picker's textbox that reverts or ignores typed text: Google Flights' Departure) is no progress (`changed` false) and no success, whatever the expectation says of the page: the run (or the `act`) ends `needs_host` / `fill_not_kept` right there, with `why` `fill:not_kept`, the step's `fill: {kept: false, empty}` in the trace and `fill: "not_kept"` on the lean step, and `next` (`observe`) names the field by its supplied-text name and says to set the value another way (a URL in `allowedUrls` that carries it, or the page's own picker or control), never to fill it again.
- **Multi-part question.** An `answerQuestion` that asks for two things (`isMultiPart`: a second wh-clause after `and`, `as well as`, `plus`, `along with` or `; `, two question marks, or two question nouns joined, as in "name and email"; `and` inside a noun phrase such as "the sales and support office" is one question; in an instruction only its question sentences count) is auto-confirmed only when the top line carries both parts, and then the line is kept whole instead of cut to one value: a byline ("<Title> by <Name>") for a question about a person and a work (`value:byline_whole`), an aggregation's item line, or a line where the asked price (count, hours) sits beside other text (`value:multi_part_line`, `exact: false` for a compound row). Any other top line is `answer:multi_part` and the host reads `page.digest`. FAI never joins two lines into one answer.

### Screenshots

`capture: "last"` is the default (CLI, SDK, daemon and MCP): every action runs without capture and only the final step is screenshotted, once, when the run ends, as a downscaled annotated JPEG (quality 70, at most 1280 px wide). `fai_browser_evidence` and `returnImages: "final"` serve that image. `capture: "each"` screenshots every action; the capture runs after the observation returns, but Chrome's `captureVisibleTab` quota caps the extension at one screenshot per 500 ms, so `each` cannot go faster than about 0.5 s per step. Ask for it explicitly when you need intermediate screenshots; an MCP `returnImages: "all"` without `capture` implies it. `none` captures nothing. `last` and `none` run at roughly 160 ms per step. An act that is stopped or cancelled with `last` has no screenshot; one that ran out of time still captures its final step, with a 1 s cap. Keep the selected tab active and visible.

**Badges.** Every screenshot boxes the controls in the frame. An `observe` capture (and an act's final capture, whose landing page is remembered for the next `act`) badges each in-view offered control with its **action id** (`a12`; a select or a field with several offered actions reads `a3–a5`, or `a3 +2` when the ids are not consecutive), only offered controls are boxed, badges move out of each other's way (left of the box, above, below, inside its corner, to its right), and the footer reads `tags: action ids (<n> in view)`. The daemon sends the extension the offer's ids with the revision they belong to; a frame of another revision (the page changed by itself) keeps the control refs, as a per-action capture of a run does (`boxes: ... refs`). Off-screen offered controls are not drawn. The `observe` result says what the image is: `image {revision, width, height, tags}` (`tags` is `actionIds` or `refs`; MCP also prints `image: revision ..., 1280x800 px; badges are action ids for fai_browser_act`), and a run or act result with `returnImages` lists `images [{step, revision, width, height, tags}]`; the trace's `screenshot.tags` holds each badge (`id`, `ref`, `x`, `y`, `width`, `height` in image pixels). `evidence` reports `revision` and `tags` too. Those pixels are the coordinates a [point click](#point-clicks) takes.

### Traces and retention

Each run (and each observe) writes `artifacts/<id>/trace.json` plus one image file per captured step. With a question, the trace's `facts` is the run's [fact memory](#fact-memory-and-aggregation): `[{state, step, url, title, revision, lines [{text, context?, score, t, item?, value?}]}]` (at most 40 states, supplied values redacted), and `answerDetail.aggregate` the aggregation (op, measure, item count, states, top values, `partial` and why). Without `--output-dir`, `artifacts/` is in the state directory (see [The daemon](#the-daemon)) or `$FAI_HOME`. The trace holds the result, the instruction, the options with credentials removed, timestamps, host versions and per-step observations without control bounds. It never embeds base64. Form fills are recorded by `suppliedName` only: the value you supplied is never written. Password values filled at `testing` are also replaced with `[redacted]` wherever the page echoed them (see [Permission levels](#permission-levels)). Supplied values of **4 or more characters** that the page echoes back (also URL-encoded) are replaced with `[supplied:<name>]`; shorter values are not redacted, so never pass short secrets. Page text in traces can still be sensitive, so treat traces as local task records. `readRun(path)` loads a trace.

After each write the daemon prunes the oldest runs (observes count too) until at most **50 runs, 500 MB and 7 days** remain. It never deletes the run it just wrote, and it only touches directories that contain a `trace.json`. Change the limits with `"retention": {"maxRuns", "maxBytes", "maxAgeMs"}` in `config.json` or `FAI_RETENTION_MAX_RUNS|BYTES|AGE_MS`, or skip pruning per run with `--no-prune`.

The extension's Pause pauses the lease and ends the current run as `needs_user`/`paused`; the user presses **Resume on this tab** and the agent continues (FAI wakes a Claude Code, Codex, OpenCode or pi session on the click, see [Invites and wakes](#invites-and-wakes); otherwise its `next.text` names the background `wait --until active` command that does). Stop ends the run as `stopped` and releases the tab.

## SDK

```js
import { FaiBrowserClient } from './src/client.js';

const client = await FaiBrowserClient.connect({ clientName: 'my-script' }); // auto-starts the daemon
const { requestId } = await client.requestTab({ origins: ['https://example.com'], reason: 'Check About' });
await client.waitForTab(requestId, { timeoutMs: 120_000 }); // the user approves the tab in the extension
const page = await client.observe({ requestId, instruction: 'Open About' }); // digest, offered actions, revision
const about = page.actions.find(action => action.description.includes('About'));
const { result } = await client.act({ requestId, actionId: about.id, revision: page.revision, expectation: { urlIncludes: '/about' } });
console.log(result.status, result.verification.passed, result.page.digest);
await client.release(requestId);
```

`BrowserRuntime` and `createHub` stay exported for in-process use with your own bridge (`observe()`/`act()` for host-driven control, `act({ point })` on a bridge with `locate()` for a [point click](#point-clicks), tests). The standalone harness companion the benchmarks and smoke tests use lives in `bench/companion.js` and is not part of the package API. `writeRun`, `readRun`, `toAgentResult` and `prune` are exported for tooling. Types are in `src/index.d.ts`.

## Policies

Mechanical oversight runs on every page. Automatic popup handling is limited to the explicit approval scope described below. Sign-in controls and password fills are never offered below `testing` (FAI Browser never logs in outside testing mode; a password field alone is only a `password_field` warning), so on a login wall the user signs in. A cookie dialog (English, German, French, Spanish, Italian, Portuguese or Dutch labels: "Alle ablehnen", "Nur notwendige", "Tout refuser", "Continuer sans accepter", "Rechazar", "Solo necesarias", "Rifiuta", "Rejeitar", "Weigeren", "Alleen noodzakelijk") is reported as the observation's `consent {text, buttons [{label, kind}]}`, and from `reversible` its reject or necessary-only buttons are offered as actions (always listed): the host clicks the offered reject button; at `read-only` nothing on it is offered, so a read-only task that meets a dialog asks for `reversible` (needs.level). Below `full` accept buttons are never offered; at `full` and `testing` they are offered (an accept label that commits, such as "Accept and subscribe", never is). A whole-page consent wall on a `consent.*` host (consent.google.com, consent.youtube.com, "Before you continue") is a consent dialog too; when the request lists both origins the extension follows its redirect back to the `continue` URL after the host's reject click (one hop per session, only from a `consent.*` host and only to an origin of the same request). A page on an origin the request does not cover is `cross_origin`, naming the origin (for Google properties request `https://www.google.com` and `https://consent.google.com`; a consent host is always requested exactly); when it is a sibling subdomain of an approved https origin, `needs.message` suggests the [domain root](#domain-roots) instead. An act that comes back `stale` (the page changed after it was observed) re-observes once and runs the same control when exactly one action offered on the fresh page matches it (`decision.reason: "stale_reresolve"`, `why` `act:stale_reresolve`); otherwise it stays `stale` and the host observes again. If the refresh performed automatic popup actions, it returns the fresh choices without replaying the earlier action.

**Blocking overlays.** The page script looks for any other popup over the page (extension/page.js `detectOverlay`). Signals: an open dialog (`role="dialog"` or `alertdialog`, `aria-modal`, `<dialog open>`), a fixed or high z-index layer hit-tested under the viewport centre that lies over page content (an app shell fixed to the viewport is the page, not an overlay), a separate full-viewport backdrop, main content made `inert` or `aria-hidden`, and a fixed bottom sheet. It classifies it by its own text and controls: a nag (`sign_in`, `newsletter`, `promo`, `app`, `permission`), an `age_gate`, a `task` dialog (a form, a picker grid, a confirmation such as "Are you sure") or `unknown`, and reports it as the observation's `overlay {kind, nag, text, signals, closers, escape, backdrop}` with the warning `blocking_overlay` (not for a task dialog). Outside the narrow newsletter rule below, the host closes a popup with its offered close control (or a `key: "Escape"` act). Controls and blocks inside an overlay that is not a task dialog carry `overlay: true`: they are offered after the main content's controls, described as inside a popup, and ranked at half weight in the digest. The pattern corpus in fixtures/patterns/ (test/patterns.test.js) holds one page per common popup shape.

`read-only` (the default) offers clicks on same-origin links plus scroll and wait; each higher level adds what [Permission levels](#permission-levels) lists. Below the level that allows them, submissions, deletions, sign-in controls, purchase controls (pay, buy, purchase, place order, order now, checkout, proceed to checkout or payment, book or reserve now, subscribe, upgrade or renew a plan, start a trial, transfer money or funds, withdraw, send money or payment, donate, bid, add a payment method; ambiguous words such as "Order", "Book" or "Upgrade" only as the whole label or followed by "now" or an article, so "Bookmarks", "Order history" and "Apply filters" stay offered; "Add to cart" is an ordinary control; a cookie-dialog button with such a label, such as "Reject and subscribe", is never treated as a reject button), payment fields (`autocomplete` `cc-*`, or a name, id, label or placeholder for a card number, expiry, security code or IBAN), cross-origin links and child tabs are never offered, and the page script refuses them on its own as well. Links whose short label (at most 4 words) leads with a destructive or commit verb ("Delete account", "Delete this filter", "Sign out", "Unsubscribe", "Cancel subscription", "Proceed to checkout") are offered only at the level of their class (delete and submit at `full`, sign-in and purchase at `testing`); longer descriptive labels ("How to delete your account safely") and labels where the word comes later ("Order history", "Where to buy") stay navigation; "Sign in" and "Log in" links are always blocked. Custom dropdowns: an element with `role="option"` inside a `role="listbox"`/`menu` (or the popup an `aria-expanded` trigger controls) is a clickable control from `reversible` once the list is open, and the listbox container itself is not offered. Same-origin iframes (top-level ones, at most 8) are read into blocks, text and controls like the page; their control ids continue the page's numbering and carry `frame` (the 1-based index of the readable frame), so `act` resolves them like any other id. Cross-origin frames are never read and add the warning `cross_origin_frame`. Risk classification is heuristic, so use disposable data. A run is never more permissive than the level the user granted for the tab.

### Automatic popup handling

New Use, Act and Invite approvals disclose **Necessary cookies only; dismiss newsletter popups**. Only that explicit approval can establish `automaticPopups: "necessary-newsletter-v1"`; legacy approvals and restored sessions without it do no automatic work. This narrow scope does not grant general button, form, or optional-cookie permissions.

During observe and after an explicit action, FAI can select an unambiguous necessary-only, reject-all, or reject-optional cookie button. Settings, category toggles, Accept selected, Save, a cookie X, Escape and backdrop clicks remain for the agent. An unsolicited newsletter modal can be dismissed only through a clearly named close button that neither submits nor resets a form, with no populated fields, subscription-related task intent, or earlier same-document control interaction. Mixed sign-in, payment and other dialogs remain untouched. Same-origin child-frame newsletter modals currently defer; cookie controls and already-approved cross-origin frames use the parent visibility checks.

Automatic buttons use the explicit-click timing profile and live target/lease checks. Cookies precede newsletters within a shared limit of two attempts and 2,000 ms per returned observation, and at most two attempts per document. Unchanged or recreated dialogs are not retried. No automatic watcher runs between calls, and missing realistic input defers to the agent.

Quiet pages use the normal observation alone: automatic handling adds no page call when that read finds neither operation nor an unresolved case. The hint derives from consent and overlay data already collected, outside the main reader; only readable same-origin frames need a separate newsletter check. It includes every approved cross-origin frame read. When work is present, cookie and newsletter handling share a page call where frame ordering permits; approved-frame cookie passes still precede newsletters. The worker receives receipts rather than an unused copy of the page, then returns fresh choices after any attempt.

On the quiet fixture, observe uses 1 page call and 1 full read instead of 3 calls and 3 full reads; act also retains its 1 lightweight dispatch check. On the cookie fixture, observe uses 3 calls, 2 full reads and 6 lightweight reads (previously 5 calls, 7 full and 1 lightweight); act uses 3 calls, 2 full and 7 lightweight reads (previously 5 calls, 7 full and 2 lightweight). Cookie page walks are unchanged in total: the saving is fewer calls and skipping block, record and view extraction during clearing, not observation reuse.

A popup that appears after the page read is handled by the next observe or act; an act against the earlier revision returns `stale`.

Results include bounded `automatic` receipts (`operation`, `outcome`, `reason`, `ms`) and `nuisancePending` entries (`operation`, `reason`) for unresolved cases. MCP renders these before page text. The receipt describes observed dismissal, not proof that a site honors the cookie choice or that the task is complete. Automatic changes invalidate older choices; the agent receives a fresh offer. See [the implementation specification](https://github.com/jedbjorn/fai-browser/blob/0ee5ede8862f5692fedbe6ef5e05eb8906ee140a/docs/design/automatic-popups.md).

### Permission levels

The user approves a request, invite, resume or raise with one of two buttons: **Use** grants `read-only`
in one task tab; **Act** grants `full` with up to eight task tabs on approved sites. Use permits reading,
links, navigation, scrolling and waiting, but no agent-selected button clicks, fills or submissions. The separately disclosed automatic popup scope is limited to the rules above. Act permits ordinary
actions and save, send, submit, delete and cookie acceptance under the existing origin, purchase, secret
and policy protections. Both buttons approve directly, even when a legacy request asks for a lower mode.
There is no Read/View option, level dropdown, default-level preference or separate tab-access preference.
Only the user’s explicit approval grants Act; existing leases are never silently elevated.
For which protections still apply at Use, Act and Test site, and which actions run without asking, see [Guardrails by level](guide/safety-model.md#guardrails-by-level).

The agent still asks with `mode` (MCP/daemon, CLI `--mode`, SDK). The legacy modes below remain valid as
call limits. Approval records the grant (`grant {level, testing, grantedAt}`); the request’s default follows
the user’s authorization, while an explicitly lower mode limits that call. Every run and observation is
clamped to the grant and reports `permissions {requested, granted, effective}`. The extension clamps commands
again, so nothing in config, policy or tool arguments can raise the user’s grant. Without a tab lease
(an SDK caller with its own bridge), the ceiling is `full`.

| Level | Adds | Capabilities |
|---|---|---|
| `read-only` (default) | same-origin links, scroll, wait, allowed URLs | `navigate` |
| `reversible` | buttons, selects, fills of supplied text, script links | + `controls` |
| `interactive` | form submits labelled search, find, go, filter, apply (filters), sort, refine, show (more/all/results), see/view/load more, next or previous (page); only on pages without a password or payment field and in forms without frames | + `submit_safe` |
| `full` | save, send, submit, confirm, publish, invite, apply; delete, remove, cancel a subscription or account; accept a cookie dialog when it has no reject button | + `submit`, `delete`, `consent_accept` |
| `testing` | sign-in (sign-in controls are offered and password fields are offered as fill targets), purchases and payment fields; origin, policy, redaction and approval protections remain | + `sign_in`, `purchase` |

**Purchases below `testing` need the user's click.** From `full`, a purchase control is offered as `needsApproval` ("asks the user") and runs only after the user's **Approve once** ([Approve gate](#approve-gate)); with that ask off, or below `full`, it is refused (`refused_action`, `next.kind: stop`), whatever the agent, the page or a config file says. The label and field checks are authoritative on their own.

**Testing mode** adds sign-in and checkout capabilities for test apps. Origin and tab boundaries, `forbid` additions, secret redaction, secret-use approval and the injection guard remain. It exists for driving your own test or staging app end to end. A test-only checkbox enables testing with **Act** only when the agent asked for `testing` and every origin of the request is listed under **Advanced → Test sites**; it is never checked automatically and is not a third normal approval button, and the extension re-checks the list from storage when you approve; while a testing lease is active the tab card reads **TEST SITE, no guardrails**, and removing the origin from the list drops the session to Act (`full`) at once, for good (listing it again needs a new approval). The extension tells the daemon (a `lease_level` message, which can only lower a grant), so later receipts show `permissions {granted: "full", effective: "full", testing: false}`, sign-in and purchase controls are no longer offered, an act already in progress finishes at Act (`why` has `grant:lowered:full`), and offers made at Test site are dropped (observe again).

The popup's **Advanced** section (permissions stored in `chrome.storage.local.permissions`, readable only by extension pages):

- **Test sites**: exact origins such as `http://localhost:3000` or `https://staging.example.com` (scheme, host and port; no path, trailing slash, wildcard or user info; `localhost` and `127.0.0.1` are separate entries; at most 50). A request with a domain root is never offered Testing.
- **Remember whole-domain approvals for 24 hours** (off by default; `chrome.storage.local.domainMemory`). See [Domain roots](#domain-roots).
- **Show a window when an agent asks** (on by default; `chrome.storage.local.approvalWindow`, `false` when off). See [Approval window and tab mark](#approval-window-and-tab-mark). Off: the `?` badge on the toolbar icon is the only sign that a request waits.
- **Open requested pages right away** (on by default; `chrome.storage.local.openRightAway`, `false` when off). Opening the task page grants nothing: its request modal or toolbar popup still needs a direct Use or Act click. See [Open and approve](#open-and-approve).

When a task needs more than the grant, the receipt is `needs_user` / `refused_action` with `needs.level` (see [Output](#output-status-and-exit-codes)); the agent relays `needs.message` and asks again with the same `requestId`; on an active request the user approves the `LEVEL` line in the tab's approval window, on a paused one Act on the ask card ([More on the same request](#more-on-the-same-request)).

**Credentials at `testing`.** Pass test credentials as `suppliedText` values. A value whose name says it is a secret (`password`, `pw`, `pwd`, `passcode`, `secret`, `pin`, `otp`, `token`, `api_key`, `credential`, ...) is treated as one: when the host supplies any, a password input is offered only those values (never the username), and a secret is offered for a non-password field only when that field is meant for one (its label reads password, PIN, token, API key or one-time code) or the instruction asks for exactly that fill ("fill the Username field with the supplied password", "put the password into Username"). A fill into a password input, and any fill of a secret value, carries `sensitive: true`, never records its value in the step, and the value is replaced with `[redacted]` wherever it appears in that run's receipt and trace and in every later result of the same daemon (values of 3 or more characters, also URL-encoded and base64-encoded); the extension keeps it out of screenshot captions too. The value goes to the page through the extension. Use test accounts only. Secrets the page itself shows (keys, tokens, card numbers) are redacted at every level, testing included ([Secret redaction](#secret-redaction)).

### Per-request budget

Each tab request has a call budget the MCP server enforces (`maxCalls` open/observe/act calls and `maxMs` of wall time; see [Coding agents](#coding-agents-mcp-and-skill), loop stoppers): a stuck host cannot spend without end on one tab. The default is 50 calls and 20 minutes, enough for a host that drives many steps itself; raise it for a long session. The user sets it in the popup's **Advanced** section under **Per-request budget** (two fields, whole numbers: calls 1 to 10000, minutes 1 to 240; both empty removes the setting), stored as `chrome.storage.local.budget` `{maxCalls, maxMs}`. Precedence, highest first:

1. **The popup setting.** The worker reports it in every `hello` (`settings: {budget}`) and in a `settings` message on every change (HTTP fallback `POST /settings`); the daemon validates it again and answers with the budget now in effect, which the popup shows under the fields ("In effect: 50 calls, 20 min (your setting | from config.json | default)"). It persists across service-worker restarts (the next hello carries it) and daemon restarts (the extension's reconnect hello carries it).
2. **`config.json` `"budget": {"maxCalls", "maxMs"}`** in `$FAI_HOME`, validated at daemon start and reload; a missing field takes the default.
3. **The defaults** (`DEFAULT_BUDGET` in `src/settings.js`).

The result is the budget: `GET /v1/status` reports it as `budget {maxCalls, maxMs, source}` and every request wait (`POST /v1/wait` with `requestId`) carries the same `budget`, from which the MCP server reads the budget for that request on every run call (an act or observe before any run peeks once). The agent has no parameter to change it, and a raised popup setting takes effect on the request's next call. The MCP server's own read of `config.json` applies only against a daemon that reports no budget (older daemons).

### Domain roots

An `origins` entry is an exact origin (`https://app.example.com`, matched exactly: scheme, host and port) or a **domain root** written as a wildcard origin, `https://*.example.com`: the registrable domain `example.com` and every subdomain of it (`www.`, `developer.`, `a.b.`), over https on the default port only. It is for a task that spans subdomains of one site (MDN pages linking to `www.mozilla.org`), where exact origins would stop with `cross_origin` and cost a new approval click per subdomain. The same field was chosen over a separate `domains` list because the wildcard can never be mistaken for an exact origin: before roots, the daemon accepted `https://*.example.com` as an "exact" origin no tab could have, so no working request widens, and an exact entry such as `https://example.com` still covers only itself.

- **Validation** (`src/origins.js`, daemon `POST /v1/requests`, MCP, CLI `--origin`, SDK): lower-case ASCII (punycode) host names of at least two labels ending in a letter label (no IP address, path, port, trailing dot or second wildcard), https only (`http://*.example.com` is refused with a hint), and the root must be registrable under the **Public Suffix List** (ICANN and PRIVATE sections, wildcard and exception rules), vendored in `vendor/public_suffix_list.dat` and generated into `src/psl-data.js` and `extension/psl-data.js` by `node scripts/update-psl.mjs` (downloads from publicsuffix.org; `--file F` for a local copy; nothing is fetched at run time; `test/origins.test.js` checks both files against the vendored list and the matching code's three copies against each other). Refused: a public suffix (`*.com`, `*.co.uk`, `*.github.io`, `*.us.com`, `*.hf.space`, `*.blog.br`), a name with a public suffix below it (`*.amazonaws.com`, `*.kawasaki.jp` over the wildcard `*.kawasaki.jp`, `*.r.appspot.com`, `*.windows.net` over `blob.core.windows.net`), a host under a top-level label the list does not know (`*.foo.localhost`, `*.example`, `*.test`), and a small fail-closed overlay of multi-tenant domains the list does not fully cover (`amazonaws.com`, `on.aws`, `azure.com`, `windows.net`, `azurecontainerapps.io`, `github.dev`, `gitpod.io`, `googleusercontent.com`, `wordpress.com`, `tumblr.com`, `substack.com`, `weebly.com`, `glitch.me`, `firebaseio.com`, `neocities.org`, `loca.lt`, `stackblitz.io`, `sourceforge.io`, `codesandbox.io`, `000webhostapp.com`, and any `blogspot.<suffix>`). A deeper root is fine (`https://*.docs.example.com`, `https://*.alice.github.io`, `https://*.myapp.vercel.app`, `https://*.city.kawasaki.jp`). This is fail-closed: a real site with a private suffix below it (`*.salesforce.com`, `*.gov.uk`) can only be approved by exact origins. `cross_origin` suggests a root only when the page's registrable domain passes the same check; otherwise it suggests the exact origin.
- **One matcher** for every origin check: the lease, every observed page (rung 0 `cross_origin`), link admission (`legalActions` offers a link to another subdomain only when the page and the destination share an approved root; to another exact origin of the lease only when the extension reports it `reachable`, see [More on the same request](#more-on-the-same-request)), `allowedUrls` (daemon `origin_not_granted`), consent redirects, the injection guard's approved links and site-profile attachment (a root attaches the profiles of the origins it covers: `createDomainStore().matchSite(entry)`). A page on another registrable domain, on http or on another port is still `cross_origin`. Levels and guardrails are unchanged; only which hosts count as the same site widens.
- **Approval.** The request card reads "all of example.com" (never the pattern) and, when the tab is on a page the root covers, offers **Site: All of example.com** (preset, as the agent asked) or **Only https://developer.example.com**. Approving "All of" calls `chrome.permissions.request({origins: ["https://*.example.com/*"]})` inside the Approve click (the manifest declares `optional_host_permissions: ["https://*/*", "http://localhost/*", "http://127.0.0.1/*"]`; Chrome shows its own site-access prompt). Chrome drops the `activeTab` grant on a cross-origin navigation; the host permission is what keeps the session (tab URL and scripting) alive on other subdomains. The worker checks `chrome.permissions.contains` itself before it sends `scope: "domain"` with the lease; a declined prompt or **Only** sends `scope: "origin"`, the popup says so, and the lease covers the tab's exact origin in place of the root (plus any exact entries). The daemon keeps a root in the lease (`lease.origins`, `grant.scope`) only for `scope: "domain"`; receipts report `permissions.scope`. Asking again with the root (MCP reuse compares against the lease's origins) opens a new approval. If Chrome closes the popup while its prompt is open, approve again: the permission is then already granted and no prompt appears.
- **Release and remember.** The popup tells the worker which `https://*.<root>/*` pattern it is about to request (`track`; kept in `chrome.storage.local.trackedSites`), and the worker only ever removes a tracked pattern: never the companion's required permission, and never a site the user allowed by hand in the extension's site access settings (then the card says no Chrome prompt will appear, and nothing is tracked). It keeps the permission while the session is active or paused (Resume needs no new prompt), for 60 s after a fresh grant (an approval in progress), while a tab opened with "All of <root>" waits for its icon click (see [Open and approve](#open-and-approve)), and removes it (`chrome.permissions.remove`) when the session stops, the daemon releases or supersedes the lease, the start fails, or the worker restarts (no session survives that). With **Remember whole-domain approvals** on, a session approved with Use (`read-only`; older reversible grants also qualify) keeps its domain's permission for 24 hours from the first remembered approval (never extended; `chrome.storage.local.rememberedSites`), so the next such approval there needs no Chrome prompt; the FAI approval click is still required. Remembering is per level: viewing a request or approving Use preserves the remembered entry. Approving Act ends that memory; Act is never remembered. Existing browser access can serve the approval, and a native site-access prompt appears only when needed. Remembered domains are listed under Permissions with **Forget**; turning the setting off removes them at once, and expired ones go on the next 30 s alarm. The service worker is a classic script (it loads `psl-data.js` with `importScripts`).
- **Not covered:** Testing (testing environments stay exact origins; a request with a root never gets Testing), and same-origin-only machinery (the back-out retry, the site-profile fast path) which stays per origin. An approved root does cover [frames](#frames) on https origins under it.

### Open and approve

Requests open a fresh task tab in an existing normal browser window. Approve directly with **Use** or
**Act** on the request card, in the request modal or in the toolbar popup on that task tab
(Ctrl+Shift+Y unless changed). Use grants reading/navigation in one tab; Act grants actions and multiple task tabs.
Opening a page grants no access. The modal's button requests optional access for the exact scheme and host in
its native click gesture, then leases the original armed task tab. It never selects the extension window's tab.
One click on Use or Act is enough: approval is enabled as soon as the request is known (a click before the worker has prepared the
approval is kept and completes once it is ready), and a click before the opened page has committed (a slow site, a
redirect on the way) waits up to 15 s for the tab to commit on the approved origin before the origin check (still
loading then: "The page is still loading. Approve again once it has loaded."). Closing the request window during that
wait does not cancel the approval: the click was the consent, and the tab is leased if it commits on the approved
origin in time. Site access the click newly obtained (the window checks what the browser held before) is reported to
the worker (`arm_track`, only patterns of that request) and removed again once no session needs it, whether or not the
approval went through.
Browser host patterns cover all ports; runtime checks still require the approved exact origins. The toolbar
alternative grants `activeTab`. On both Chromium and Firefox, screenshots need `activeTab` or existing all-sites
access; a modal's per-host permission alone is insufficient. No all-sites permission is requested for this flow.

**Which request a click approves.** Every Use or Act click names its request: the card's, armed tab's or
request modal's (`requestId` in the start/open and lease messages). The popup lists new requests first,
newest first, under "Waiting for your approval", then the task in use, then **Paused tasks** (the five most
recently paused). Each paused task has its own reason and the same Use/Act approval choices. Stale paused tasks (see
[The daemon](#the-daemon)) and paused tasks beyond those 5 are folded under **Older paused tasks (n)**, newest paused
first, at most 5 shown before **Show n more**; they are offered for Resume or Release only once unfolded. The approval
window lists new requests only and closes when none is left. A start that names no request (an older popup's "Select
tab and start") takes the newest pending request for the tab's origin, else a paused one only when this tab is its
own; never an invited tab (it is bound only through its invite). When the worker knows requests for the site but none
qualifies, nothing is leased ("Choose the request in the FAI Browser popup"); when it knows none, the service decides.
The daemon applies the same rule to a lease message without a `requestId`, and also skips a pending request pinned to
another browser and a paused request another browser holds (tab ids are per browser). A paused request is never
resumed on another tab, nor while a request for its origin waits, without a click on its own card.

Use and Act apply to the task named on the card. When its page needs opening, approval opens a fresh task
tab and checks its committed origin before granting it. Existing personal tabs remain outside requests unless
the user explicitly invites an agent there. With **Open requested pages right away** off, no task page opens
before the user's click.

- **Start URL.** The request's `url` when it is http(s) on one of its `origins`; otherwise the first exact origin plus `/`. A request with only domain roots and no `url` has no start URL and keeps the plain approve-this-tab card. The worker derives the start URL again from the request it holds; the popup's word is never used.
- **Open and arm.** The popup sends `open` (`requestId`, `level`, `scope`). The worker opens the start URL in a new active tab in the most recently focused normal, non-private window (`chrome.tabs.create`) and *arms* that tab: `{ tabId, requestId, level, scope, patterns, client, at }`, kept in memory and in `chrome.storage.session.armedTabs`, so a restarted worker keeps it. If that window is unavailable, another normal, non-private window is used; if none is available or it closes during creation, a normal window is created. The task tab joins its window's one FAI group when the browser supports groups ([Tab mark](#approval-window-and-tab-mark)), titled `FAI ?` while any tab in it waits for approval. Switching to another tab in the same window pauses the session, since screenshots and the active-tab check require the leased tab to be active. The task tab is not closed when the session ends. No lease is made and the agent gets nothing yet.
- **Armed tab.** The waiting task tab has a `?` badge and sits in its window's FAI group (`FAI ?`). Opening the page does not lease it. The toolbar exposes Use and Act just like the request modal; choosing one checks the current request, tab and site before granting access. A page still loading or outside the request’s origins is not approved.
- **Prompt window.** Each opened task tab gets `arm.html?tab=<tabId>` in a 440×430 popup next to its normal window.
  It names the client, start host, reason and requested level and offers direct **Use** and **Act** approval buttons
  and **Deny this request**. Use means one tab and reading/navigation; Act means multiple task tabs and actions.
  The matching button says **asked for**, as in the toolbar popup; neither choice is focused or selected automatically.
  A request for several sites lists every origin using the card's site descriptions and says the agent may move between
  them, even when the browser already holds access. These lines belong to the window's accessible description.
  Long descriptions and site lists wrap and scroll above the buttons, which stay in view. A failed approval returns
  keyboard focus to the button pressed, including after the worker prepares a fresh approval, so Enter retries that choice.
  Testing requires the explicit test-only checkbox, a testing request and listed test origins.
  Before enabling Approve, the worker prepares a tab/request/timestamp-bound permission intent. The click calls
  `permissions.request` synchronously for the task tab's host and, in the same prompt, up to 10 other exact origins of
  the request (approved [frames](#frames) and sign-in hops need host access; the ones not held before are tracked and
  removed when the session ends; a list that fails validation or that the browser refuses to ask falls back to the
  task host alone); the worker then verifies the sender, original arm, current and pending URL,
  host permission, the explicitly chosen approval and testing eligibility before and after leasing. Denial, revocation or stale
  state never adopts another tab. Newly acquired access is tracked while live arms/sessions need it; preexisting
  browser grants remain. If the worker restarts after a cancellation while the native prompt is still pending,
  attribution of a late grant may be lost: uncertain access is retained rather than removing a user grant, and can
  be removed through browser extension settings. Approval, denial, expiry or closing the task tab closes the modal.
- **A site-access prompt that does not answer.** An approval waits at most 45 s for the browser prompt (`siteAccessWaitMs` in `storage.local` can only shorten it). The UI reports waiting after 5 s. A timeout approves nothing and directs the user to the task tab's toolbar popup or another Use/Act click. A late answer to an expired attempt starts no session; newly acquired access is tracked for cleanup. Popup approval attempts carry an id, so a late start/open after the popup closed or the prompt timed out is refused. Each step is an [approval event](#approval-events).

- **The toolbar approval.** The toolbar exposes the same Use and Act choices. Approval verifies that the request is pending or paused, the arm is under 10 minutes old and the tab’s origin is covered. Redirects inside the request’s origins are allowed; otherwise nothing is leased. Testing eligibility is checked again.
- **An arm ends** on the approval, after 10 minutes, when its request leaves pending/paused (approved elsewhere, denied, expired), when the tab closes, and when another tab is leased for the same request. The popup, badge and title go back to normal and the tab leaves the FAI group (the group and FAI's other tabs stay). A tab that leaves the request's origins (its start page redirects to another host, for example) stays armed: Use or Act there approves nothing and says the page moved to an address this approval does not cover (logged `moved_away`), and the tab can still be approved once it is back on the site.
- **"All of <root>".** For a request with a domain root, the roots' site-access prompt is still requested inside the **Open** click, before anything is awaited, and reported with `track`. In the same click the popup sends an `intent` (`requestId`, `level`, `patterns`): Chrome can close the toolbar popup when its prompt takes focus, before the popup's own `open` is sent, so the worker's `chrome.permissions.onAdded` listener opens and arms the tab itself for an intent under 60 s old. Exactly one window opens: an `open` from the popup after that waits for the worker's and answers with it, and an `open` that comes first uses the intent up. The arm's scope is `domain` only when Chrome holds every root's permission; a declined prompt opens the page with scope `origin` and the status line says so. A domain arm holds the roots' permission until it is approved (the session then holds it) or ends unapproved (it is removed, unless remembered).
- **Re-approval on the FAI tab.** An agent's ask on the current request uses the same Use and Act buttons, re-approving that lease after the worker verifies the request, tab and origins ([More on the same request](#more-on-the-same-request)). Use limits it to one task tab; Act grants multiple task tabs. Nothing is raised before the user's click.
- **Open requested pages right away** (Advanced, on by default). A pending request with a start URL can open its task page and request modal before approval. This grants no access to the agent. The user chooses Use or Act in the modal or toolbar popup; the worker checks the request and origin when granting it. A request without a start URL, or one the FAI tab already covers, uses the request window. The daemon reports whether approval is waiting on the page, toolbar, a declined browser site prompt, or the request window.
- **Only what FAI added is removed.** Every approval surface tracks a host pattern for removal only when the browser did not hold it before the click (the request modal's own held check; the worker checks the popup's and an ask card's `track` and the multiple-tab icon click's pattern with `permissions.contains` before tracking), so a site the user allowed by hand is never taken away. When a session stops, the exact-origin access FAI added for it is removed at once (not at the next alarm pass).
- **Exact origins stay with the session.** The Firefox build's approval click asks for the request's exact origins (the toolbar icon, compat.js; the popup's **Approve this tab** together with the domain roots when "All of" is chosen; the request modal for the task host and up to 10 more). While a session is active or paused, the reconcile keeps the host access of every exact origin of its request as well as its roots; before, a request modal that had prepared the same request tracked the task host first, and a popup or toolbar approval of a request with domain roots lost that host at once (and the lease its page at the next navigation).
- **Host permissions.** The manifest permits optional http(s) host access. Approval asks only for task hosts or requested domain roots; exact origins and tab ownership remain enforced separately. Browser host permission patterns cover all ports, but an agent's grant remains restricted to the approved exact origins.
- **Allow on all sites** (Advanced, Site access; also on the setup card). One click asks the browser once for every http(s) site (`https://*/*` and `http://*/*`; `<all_urls>` in Firefox): no site-access prompt per site afterwards (domain roots, Firefox's exact origins after a navigation, a popup the lease follows), and Firefox screenshots keep working after a navigation. It gives the extension access, never the agent: every tab is still approved by the user, at the level they pick, and leases, levels, the Approve gate and the guardrails are unchanged. **Ask per site instead** gives it back. The companion's required `http://127.0.0.1:4318/*` is never requested, tracked or removed.

### Guardrails

What FAI Browser does at each level is one policy object (`src/guardrails.js`), rendered as the mechanical label and field check (applied in the runtime's offered actions and refusal receipts, and again by the extension's page script at observation and dispatch). Its **core** is fixed per level and can never be relaxed by a run or by config: sign-in and MFA (`SIGN_IN_WORDS`, password fields) and purchases (`PURCHASE`, payment fields) only at `testing`; deleting (`DELETE_WORDS`, cancelling a subscription or account) and sending, publishing, inviting, saving, submitting or applying (`SUBMIT_WORDS`, `COMMIT_OTHER`) only from `full` ("save" before an amount, "Save 30%", "Save €20", "save up to 40%", "Two years (save 30%)", is discount wording and no class; price and billing words on a plan picker, "€9/month", "billed yearly", trip none either, while "Subscribe for €9/month" and "Pay €9" stay purchases); search-like submits (`SAFE_SUBMIT`) from `interactive`; never browser-internal pages; a cookie dialog's accept button only from `full`. **Additions** can only restrict: per request with `policy` (`fai_browser_open`, `fai_browser_observe`, the daemon body) and per install with `config.json` `"guardrails": {"forbid": ["Upgrade", "Gift wrap"], "note": "Never change the plan."}`; the two are merged. Each phrase is plain text (at most 20 phrases of at most 60 characters, letters, digits, spaces and `- ' & / : , ! # % @` only; regex metacharacters are rejected; the `note` is at most 200 characters with no control, format or invisible characters, whitespace collapsed; invalid input is a validation error before any tab request: `invalid_params` from MCP, 400 `invalid_options` from the daemon, exit 1 from the CLI) and matches case-insensitively as whole words anywhere in a control label (links, buttons, select options and fields alike), so `"Upgrade"` refuses "Upgrade to Pro" but not "Upgrades". The extension receives the phrases as strings in each observe/execute command, compiles them itself and refuses matching controls as well, while keeping its own hard-coded core block. Additions apply at every level, `testing` included.

Safety checks normalize Unicode compatibility forms, combining marks, invisible formatting, common Greek/Cyrillic Latin lookalikes and spaced single letters, while display labels remain unchanged. A link is an action rather than navigation when any name a person could read as its name is a short phrase (at most 4 words) that leads with an action verb (sign out, delete, buy, checkout, subscribe, save, send and the like; `destructiveLink`), judged uncut in the page script as well as on the label in the runtime: its label, `aria-label`, `aria-labelledby`, rendered text, full text content, CSS generated content (strings, attributes and counters), the text as actually seen (leaving out what a person cannot see: nearly transparent, very small or background-coloured text, a transparent text fill, text faded by a filter, collapsed, clipped or scaled-away boxes, text pushed off the page or outside the boxes that clip it; and, as a further reading, text under a clip path or mask and text another element covers on screen), the text in visual order where layout reorders it, and bidirectional overrides as read. A tooltip (`title`, `aria-describedby`) counts only for a link that shows no words of its own (an icon or glyph link). A link brought into view to be clicked is judged again there, before the click. A destination that names signing out (a `logout`, `sign-out` or `signoff` path segment, also in a `#/` route, or such a query key) or a delete (`?action=delete`, `do=remove` and the like) makes a link an action whatever its label; label words anywhere in a URL do not (`/login/forum.html` stays navigation). Buttons and script links keep their label rule (any action word anywhere), now also on generated content, what is seen and bidirectional overrides. The displayed label stays what the page names the control. Independent accessible, visible, title and button-value names cannot hide a refused label. Native select options receive the same core and addition checks at offer and dispatch; refusal receipts name blocked options. Additions preserve their first spelling and input order, deduplicating by normalized spelling; changing phrase order intentionally changes the rendered policy, while object key order does not. A handoff with every remaining control mechanically blocked ends `refused_action` (`why`: `refused:all_controls_blocked`), as a level request (`needs.level`, `relay`) when a higher level other than for purchases would unblock one, else `stop`, except when the injection guard is at least 0.85. A failed extension policy compilation blocks controls until a fresh policy is successfully supplied.

### Approve gate

Some actions are worth doing for the user but not without their say-so. With your agent driving (`fai_browser_act`), such an action is **offered** marked `needsApproval` (purchase, secret, delete or submit; its description ends "(asks the user)"), and acting on it asks the user to click **Approve once** in the extension for that one click. Nothing is ever approved in advance, and there is no "always allow".

**What asks** (`src/guardrails.js`, byte copies in `extension/page.js`, which applies them at observation and again at dispatch):

- **purchase**: a `PURCHASE` label or a payment form submit, and on a **purchase page** a button or submit that is inside the **checkout region** (its form holds a payment field, or an ancestor up to eight levels up is named checkout, payment or billing in its class, id or aria-label) or whose label commits (`COMMIT_LIKE`: pay, place order, confirm, complete, continue, next, submit, buy, subscribe, purchase, checkout, proceed, finish; not when it names an account detail: "Confirm email address", "Continue with email"), except a back-out (`BACK_OUT`: Cancel, Back, Close, Keep my plan, ...), a quantity stepper (`STEPPER`: +, −, Increase quantity, Qty) or a consent reject (`purchaseControl`). On checkout paths, uncertain forms remain purchase context. Only clean footer contact/newsletter forms and search/filter forms without purchase or embedding signals are exempt from that surrounding context. A control's own label always keeps its class, including Subscribe. On ordinary product pages Add to cart stays a submission; a cart form's Checkout button does not promote Update or Remove. Navigation outside such forms retains its own class; page.js reports the region it saw as `control.region` (`checkout` or `navigation`). Links stay navigation and options (a plan picker) stay options. A purchase page has a payment field, a path segment `/checkout`, `/payment(s)`, `/billing`, `/order`, `/subscribe`, `/upgrade` or `/plans`, also as a file stem (`/billing.html`, `/checkout.php`) (`PURCHASE_PATH`, whole segments: `/orders` is not one), or a line that starts with Total, Order summary, Amount due or Due today with a currency amount close after it (`PURCHASE_TOTAL`). Approvable from `full` only; below `full` a purchase is refused as before, and at `testing` it runs without asking. Payment fields are never filled outside testing, approval or not.
- **delete** (commit dialog): a button in a `dialog`/`alertdialog` whose text says are you sure, cannot be undone, permanently, delete, remove or cancel a subscription, account, membership or plan (`COMMIT_DIALOG`), unless it backs out. Below `full` it asks; at `full` it runs as granted.
- **secret**: a control that generates, creates, regenerates, rolls, rotates, revokes, reveals, shows, views, copies or unmasks a key, token, secret, password, credentials or recovery/backup codes (`SECRET_ACTION`: "Show password", "Create API key"), and an eye toggle right next to a password or secret field (page script only). It asks at **every** level, `testing` included, from `reversible` up.
- **submit / delete above the level**: from `reversible`, a submission or deletion the granted level does not allow asks instead of being refused; the result also names `needs.level` so the agent can ask for the level instead. A search submit keeps its level request.

Never approvable: a label the user forbade (`policy`, `config.json`), a page outside the approved origins, browser-internal pages, anything at `read-only`, sign-in and password or card fields outside `testing`, consent accepts below `full`. A bridge without `approve` is never offered a credential action: page.js refuses one at dispatch without an approval.

**The exchange.** `fai_browser_act` on a `needsApproval` action sends an `approve` command to the extension and blocks, with progress notifications, up to `FAI_MCP_APPROVAL_WAIT_MS` (default 60 s, at most 60 s per call; daemon `POST /v1/act` `approvalWaitMs`, at most 120 s). The worker reads the control from the page itself (`approvalInfo`: label, label hash, class, a detected total), refuses a class the page script does not see (`class_mismatch`), and shows it in the tab's approval window ([Combined approvals](#combined-approvals): one window per task tab, holding everything the agent waits on there), a red `!` badge and a card in the popup: the site and tab title (from the browser), what kind of action it is, the control's label in quotes marked as page text, the total the page shows and **"Agent says: …"** (the act's optional `reason`, marked as not checked). Neither button has focus.

**Where the window opens.** Over the driven tab: inside the browser window that holds the task tab, at its top right below the toolbar (440×420, the request prompt's inset), not over whichever window was focused last. It always opens there, also when the task tab's window is the focused one; an action approval never uses the toolbar popup, which the browser closes at the first click elsewhere (the badge and the popup's card remain a second place to answer). A second ask for the same action, or any other ask on the same tab, while its window is open opens no second window: it joins that window's list. Only one approval window is on screen per browser; another tab's waits ([Combined approvals](#combined-approvals)). A minimized window, or bounds the browser refuses (a window mostly off screen), gets the browser's own placement; on Linux Wayland the window manager may ignore the position, and the window still opens focused. The same holds on Chromium and Firefox. Its header, and the card's line, for a click is the direct line `Click "<label>" on <site>?`: the label in quotes, marked as page text, and `<site>` the tab's host as the browser reported it when the agent asked (a purchase keeps its total line; secret uses, uploads and dialog accepts keep their own lines). The window stays open while the task tab navigates or redirects on the approved site and then adds **"The page has changed since the agent asked."**; the approval stays bound to the revision it was asked on, so an act after the change fails `stale` and the agent observes and asks again. It closes on the decision, on expiry (5 minutes from its newest item, 10 minutes at most) or when the lease ends; leaving the approved site pauses the session, which closes it too. Closing it yourself is not an answer: the approval stays pending and the window comes back ([Combined approvals](#combined-approvals)).

Answers:

- **Approve once**: the worker mints a random single-use `approvalId` (`crypto.randomUUID`) bound to the tab, lease, revision, target, class and label hash (SHA-256 of the label, first 128 bits as hex, computed in plain JavaScript so plain-http pages can be approved too), valid 60 s (5 minutes from the click when no act was waiting for it: [action approvals](#action-approvals)); the act runs the click with it at once (no model guard second-guesses it, and it is never re-resolved on another revision). The worker spends the id before dispatch and page.js rechecks the target's class and label hash itself. A new revision voids it (`stale`), and an id the worker did not mint (a daemon cannot) is refused (`blocked_risky`).
- **Deny**: `refused_action`, `why: approval:denied`, `next.kind: stop` ("The user denied this action in the FAI Browser window. Tell the user; do not retry it.").
- **No click in time**: `needs_user` / `approval_pending`, `next.kind: approve`: "Tell the user to approve '<label>' (page text) in the FAI Browser window (Approve once); once approved, fai_browser_act again with actionId a7 and revision "…" runs it. End your turn now; the user's answer wakes you." (`needs.approval {class, actionId, revision}`; for a submit or delete also "Or ask for full: ..." before the last sentence, left out when the request's open ask already asks for that level, since that ask is in the same window). One act waits at most 60 s (`GATE_MAX_WAIT_MS`). From then until the user answers, the agent's session is paused: its other FAI calls get the [paused receipt](#the-paused-receipt) and do nothing. The answer wakes it ([action approvals](#action-approvals), [bundle wakes](#combined-approvals)), and the act it names then runs at once under the approval. A caller FAI cannot wake repeats that act after the user tells it they answered.

**Uploads and dialog accepts** ask too: an [upload](#uploads) always (the card names the file, its size and the site), and on a Test site accepting a JavaScript dialog whose text names a delete or purchase ([dialogs](#dev-logs-and-javascript-dialogs); the card shows the dialog's text).

**A committing Enter** (`commits: true`, [Agent direct](#agent-direct) "Enter declares commits") asks with kind `enter_commit` on the field, class `submit`, from `reversible` up and **always**, whatever the three settings say (the agent asked to be checked). It is asked when the Enter is about to run, on that page's revision, after its level and form class allowed it. The worker's `approvalInfo` check is that the target is a filled text field still offering Enter as an ordinary or search submit (never a sign-in, payment or forbidden form); the bindings (tab, lease, revision, target, label hash, single use, 60 s) are those of any approval, and the id runs only that field's Enter (a click cannot spend it, nor it a click). page.js rechecks the field, its label hash and its form's class at dispatch: the approval never stands in for the level or a credential ask. The window and card read `Press Enter in "<label>" on <site>?` (the label is page text; the site is the tab's host from the browser), `Agent says this commits you.`, and the act's `reason` as the unchecked **"Agent says: …"** line.

**Settings** (popup, Permissions, Approve gate; `chrome.storage.local.approvals`, never `config.json`): **Ask before purchases**, **Ask before credential actions**, **Ask before actions above the level**, all on. Off means the old behaviour: purchases refused outside testing, credential actions run at their level, actions above the level refused with a level request. The worker reports the three switches (booleans only) to the daemon in its `hello` and `settings` messages (`settings.approvals {purchase, secret, level}`), so an offer marks "(asks the user)" only what the extension will ask about: an action whose ask is off is listed as it will run (a credential action as an ordinary click) or not at all (a refused purchase or submit). Until an extension reports them, all count as on. Secret handle uses (below) ask whatever these say.

**Point clicks** on a control the offer marks `needsApproval` ask the same way: the runtime locates the control first (nothing runs), asks with the control's id, and the approved click runs by that id (never re-resolved, never by pixels); `why` carries `act:point_approved`. A control the observation left out (ref `"point"`) has no id to bind and is refused as before.

**Time.** The wait for the click is not the agent's: the act's result carries `approvalMs` (trusted), and the MCP server leaves it out of the request's time budget (`maxMs`), as it does a tab approval wait.

### Combined approvals

Everything an agent waits on for **one task tab** is asked in **one** approval window, with one **Approve** and one
**Deny** (spec #87). The window, the extension's `approve.html`, never the toolbar popup, lists each item on its own
line. No tab ever gets two approval windows.

**What one window holds (a bundle).** A bundle belongs to one task tab of one lease in one browser. Its items are
every pending action approval on that tab ([Approve gate](#approve-gate): click classes `purchase`, `secret`, `delete`,
`submit`; kinds `enter_commit`, `fill_secret`, `copy_secret`, `upload`, `dialog`) plus the request's open ask for more
([More on the same request](#more-on-the-same-request): a higher level and/or more sites) while its lease is active;
the ask joins the bundle of the tab the lease was on when it was asked. Items on another tab, request, lease or
browser never join it. A new tab request or invite that is not yet approved is never in a bundle: it keeps the
request window and the request modal ([Open and approve](#open-and-approve)). A bundle of one is the single-item
window above, with its text, its **Approve once** and **Deny**, and its own wakes; nothing changes for an agent that
asks for one thing.

**One tab at a time.** One approval window is on screen per browser. A bundle on another task tab (another tab
under Act, or another agent's tab) waits in a queue and is never refused; it opens when the one on screen is answered
or expires. The window on screen then says `1 more approval waits on another tab.` (or `<n> more approvals wait on
other tabs.`).

**Labels.** Title `FAI Browser: approve this?` (one item) or `FAI Browser: approve <n> things?`; eyebrow `AGENT ASKS,
NOT APPROVED YET`. The headline is one item's line, `<first> and <second>?` for two (lowercase verbs: `Act on
shop.example and click "Delete account"?`), or `<first> and <n−1> more?`. Items are listed level first, then sites,
then actions in the order asked, each with a tag:

| Item | Line | Tag |
|---|---|---|
| Ask: level | `Act on <site>: save, send, submit and delete on this task` (full); `Act on <site>: buttons and fields on this task` (reversible); `Act on <site>: also search and filter on this task` (interactive); `Test site on <site>: log in and buy on this test site` (testing), then `This also changes what the agent may do without asking on this task.` | `LEVEL` |
| Ask: sites | `Also work on <k> more sites: <origin>, <origin>` (or `Allow site access on <k> sites: …` for listed sites the browser has not given access to yet; `1 more site` and `1 site` for one) | `SITES` |
| Click | `Click "<label>" on <site>`; a purchase adds `Total: <total> (as the page shows it)` | `DELETE`, `SUBMIT`, `PURCHASE`, `CREDENTIAL` |
| Enter | `Press Enter in "<label>" on <site>`, then `Agent says this commits you.` | `COMMITS` |
| Secret use | the secret handle's line ([Secret handles](#secret-handles)) | `SECRET` |
| Upload | `Upload <name> (<size>) to <site>` | `UPLOAD` |
| Dialog (Test site) | `Accept the dialog "<text>" on <site>` | `DIALOG` |

Page text is in quotes and marked `(text from the page)`; `<site>` is the tab's host from the browser. `DELETE`,
`PURCHASE`, `CREDENTIAL`, `SECRET` and `COMMITS` are in the warning colour. Each action keeps its **"Agent says: …
(not checked)"** line and, after a navigation on the site, "The page has changed since the agent asked." Above the
buttons: `Approve covers all <n> items, once each. Deny refuses all <n>.` The buttons are **Approve** and **Deny**
(**Approve once** and **Deny** for one item); neither has focus. The toolbar popup shows the same bundle as one card
with the same lines, **Approve**, **Deny** and **Show approval window**, a second place to answer it.

**Approve and Deny.** Approve applies every item shown, once each, in one step: the ask as the ask card applies it
(the lease message with `ask: true` and the shown ask id, with the browser's site access for added sites asked inside
the same click on Chromium and Firefox; Firefox shows its own prompt once per new site), and each action entry gets
its own single-use `approvalId` under the usual bindings (tab, lease, revision, target, class, label hash) and use
windows (60 s while a call waits, 5 minutes after a wake). If the browser's site-access prompt is refused, nothing in
the bundle is approved and the window says `Browser site access was not granted. Nothing was approved.` Deny refuses
every item: the ask is declined and each entry is denied (`refused_action`, `why: approval:denied`). There is no
answering items one by one: Deny stops it all.

**Changed under the user.** The window shows a bundle version; Approve and Deny carry the version the user saw. If an
item joined or left since, the click is refused, the window re-renders with `Updated: the agent added an item. Check
the list again.`, and both buttons stay disabled for a second. They are also disabled for the first second after the
window shows, so a click meant for the page under it (the window opens at a predictable spot) approves nothing. An
item that expires or goes stale before the answer leaves the bundle; with none left, the window closes.

**Expiry and closing.** A bundle stays open 5 minutes from its newest item and at most 10 minutes from when it opened;
its items do not expire on their own meanwhile. **Closing the window is not an answer.** The bundle stays pending with
the red `!` badge and the popup card. The window opens again, once and focused, when an item joins, when the agent's
next call is paused (a repeat act, observe, wait or open: the daemon raises the request's `pausedCallSeq` in the request
view, and the extension reopens the window on each rise), or from the card's **Show approval window**; otherwise the
bundle expires. Another session's paused call on the request brings no window back. The lease ending, the request ending or the tab leaving the
approved site ends the bundle without a decision; the agent gets the usual pause or end results, not a bundle wake.
An expired bundle's ask ends with it (it is not a decline).

**The daemon's part.** The extension tells the daemon `bundle_open {requestId, tabId, bundleId, version, askId,
entryIds}` when the window opens and whenever its items change, and `bundle_decision` (`approved`, `denied` or
`expired`) once, after every item was applied; ids only. While a bundle is open its request's owner session is
paused ([The paused receipt](#the-paused-receipt)); the decision ends the pause and wakes the owner once.

#### The paused receipt

From the moment a bundle opens until it is answered or expires, the agent's whole **session** is paused (a caller
without a session, such as the CLI or SDK, is paused per request):

- **The call that opened it** (an act, or an open that asks) waits up to 60 s as before. If the user answers in that
  time, the call gets the answer and no wake is sent. Otherwise it returns `approval_pending` (an act; its text ends
  `End your turn now; the user's answer wakes you.`) or `ask_pending` (an open).
- **Every later FAI call from that session** does nothing and returns the receipt, on any request:
  `fai_browser_observe`, `fai_browser_act`, `fai_browser_open`, `fai_browser_wait` and `fai_browser_evidence`. Status
  `needs_user`, code `approval_open`, `next.kind: end_turn`, text: `Paused: the user has an approval open (tab
  request <requestId>). Nothing ran. End your turn now; the user's answer wakes you.`
- **Exceptions.** An open on the **same request** that asks for a higher level or more sites joins the bundle (it shows
  in the window) and then returns the receipt. The open's own wait for its ask (`wait {ask: true}`) and the observe after
  it (`observe {afterAsk: true}`) are exempt only while that request's ask is in the bundle or a wait for it already
  holds, never on the flag alone. `fai_browser_wait` with a `requestId` and `maxMs: 0` is not paused: it
  returns at once with the request's current state; a `runId` wait on a finished run is paused whatever its `maxMs`.
  The opening call finishing (a `runId` wait on its own running act, an open's wait for its own ask) is not paused. `fai_browser_status`, `fai_browser_guide` and `fai_browser_release` always work.
- **Over HTTP** the receipt is a `409` error with code `approval_open`, its message the receipt text, plus `requestId`,
  `status` and `next` (routes `POST /v1/observe`, `/v1/act`, `/v1/wait`, `GET /v1/runs/:id/evidence`, `POST
  /v1/requests` and `/v1/requests/:id/ask`). The SDK throws `FaiClientError` with `code: "approval_open"`,
  `requestId` and `next: {kind: "end_turn", text}`; the MCP server returns it as a result, not an error.

**Wakes.** One wake per bundle, to the request's owner session, only when no call was waiting for the answer
([Wake texts](#invites-and-wakes)). A bundle of two or more items wakes with `bundle_approved`, `bundle_denied` or
`bundle_expired`; an answered bundle of one keeps its item's own wake (`action_approved`, `action_denied`, `approved`,
or `ask_declined`), and an expired one wakes `bundle_expired` too. After `bundle_approved`, repeating an item's act runs it at once under its
approval. Chat and non-chat agents use this one system: in a [FAI chat](#fai-chats) one bundle is one turn.

### Secret redaction

An agent that reads a settings page must never hold a value the user would then have to rotate. FAI Browser **redacts** secrets rather than blocking the page: the agent keeps reading and acting (dispatch is by control id, so a link whose URL lost a token still works), only the value is gone. It is deterministic (no model is asked) and always on, at every level including `testing`; there is no "off".

**Placeholders.** `[secret:N kind prefix…last4 len L]` for a known format (`[secret:3 openai sk-proj-…Ab12 len 164]`, `[secret:5 card …4242 len 16]`), `[secret:N password]`, `[secret:N private-key]`, `[secret:N totp]`, `[secret:N recovery-code]`, `[secret:N param]` for a kind with nothing public to keep, and `[secret:N]` for the generic rule. N is stable per value for the tab lease: the page script tags each value with a hash salted per lease (`~<hash>`, never the value) and the extension worker numbers the tags 1, 2, 3, ... per session; a value the daemon's own pass finds is numbered `d1`, `d2`, ... A second pass never changes a placeholder.

**What is found** (`src/secrets.js`; the rule block is byte-identical in `extension/page.js` and `extension/background.js`, drift check in `test/secrets.test.js`, copied by `node scripts/sync-secret-rules.mjs`):

- Known formats, always: Anthropic `sk-ant-`, OpenAI `sk-`/`sk-proj-`/`sk-svcacct-`/`sk-admin-`, GitHub `gh[pousr]_` and `github_pat_`, Slack `xox[abposr]-`, `xapp-` (also rotating `xoxe.xapp-`) and webhook URLs, Discord webhook URLs, AWS `AKIA`/`ASIA` key ids and the 40-character secret after one, Google `AIza`, `ya29.`, `GOCSPX-`, GitLab access, runner, deploy, job, trigger, feed, incoming-mail, agent, workspace, OAuth, SCIM and feature-flag token prefixes, Vault `hvs.`/`hvb.`/`hvr.`, Databricks `dapi`, Notion `ntn_`, Cloudflare `cfut_`/`cfat_`/`cfk_`, Azure storage `AccountKey=` connection-string keys, Telegram bot tokens, Discord bot tokens with a decimal user-id segment, and Twilio `SK` key identifiers, Stripe `sk_`/`rk_` `live`/`test` and `whsec_`, npm `npm_`, PyPI `pypi-AgEI`, Hugging Face `hf_`, Groq `gsk_`, xAI `xai-`, Replicate `r8_`, SendGrid `SG.`, DigitalOcean `dop_v1_`, Shopify `shpat_`/`shpss_`, Linear `lin_api_`, Postman `PMAK-`, Supabase `sbp_`, Atlassian `ATATT`, JWTs, PEM private-key blocks (also split over several elements, one per line), connection-string passwords (`scheme://user:PASSWORD@host`), payment card numbers (13-19 digits, a card network prefix, card grouping, Luhn-valid), and URL parameters (query and fragment) named token, key, secret, sig, signature, code, auth, session, password, credential, access_token, id_token, `X-Amz-Credential`/`Signature`/`Security-Token` and the like: the value goes, origin, path and other parameters stay, so origin checks and `urlIncludes` paths still work.
  Bare Twilio auth tokens and API-key secrets, legacy unprefixed Cloudflare keys, and custom GitLab prefixes have no distinctive shape here: they use context or secret-page rules, which are off on Relaxed origins. A Twilio `SK` value identifies a key; it is not the key's secret.
- Context rules (Standard): a run of 20 or more key characters that mixes letters and digits with at least 3.5 bits of entropy per character, not a path and not dashed words, counts only next to a word that says key, token, secret, password, bearer, credential or recovery/backup code: in the 60 characters before it, its column header, its row's first cell, the `dt` before it, an `aria-label` or the previous sibling's text. A base32 TOTP seed near "setup key"/"authenticator"/"2FA"; the codes under a "Recovery codes"/"Backup codes" line; the value in an environment-variable row (an UPPER_SNAKE name containing KEY, TOKEN, SECRET, PASSWORD, DSN, PRIVATE or CREDENTIAL, or `DATABASE_URL`); "Password: X".
- **Secret pages** (warning `secret_page` in observe and run results): a path such as `/settings/tokens`, `/api-keys`, `/apikeys`, `/credentials`, `/security`, `/2fa`, `/mfa`, `/totp`, `/recovery`, `/personal_access_tokens`, `/service-accounts`, `/webhooks`, or a top heading such as "API keys", "Access tokens", "Environment variables", "Recovery codes". There the generic rule needs no context and every run of 16 or more non-space characters in `code`, `pre`, `kbd` or `samp` is masked too.
- Fields: a field that holds a secret (a read-only input with a key, a textarea with a private key) is reported `sensitive: true` and never offered; a password field shown as text by a show-password toggle is still reported `type: "password"` (a fill target only at `testing`). Input values are never reported at all.

**Where.** The extension is the primary barrier: `extension/page.js` scrubs everything it returns (observe, execute, settleAndObserve, locate, error messages: page text, blocks, records, views, control labels, select options and values, link hrefs, the page URL), and an expectation's `textIncludes` is matched against the redacted text only, so it cannot be used to guess a value. The live page is never modified (redaction works on extracted strings only, so a site cannot detect it). The worker redacts the URLs and titles it reports itself, including the screenshot footer. The daemon runs the same rules again (defense in depth): on every observation and action result entering the runtime, on `trace.json`, the daemon log, every HTTP response and every MCP message.

**Settings** (extension popup, Permissions, Secret redaction; stored in `chrome.storage.local`, never `config.json`, which an agent with a shell could edit): **Standard** (default) or **Strict** (the generic rule without context and code runs masked on every page), and **Relaxed origins**: exact origins where only the known formats apply (no generic or context rules, no secret pages), for a docs site whose examples look like keys.

**Screenshots.** Every screenshot is redacted on its pixels before it leaves the extension; the page is never touched (no style, attribute or element, so a site cannot detect it). Right before `captureVisibleTab` the worker asks the page script for the boxes to fill (`redactionRects`): every element that holds a secret the text scan found (PEM lines included), every password field whatever its value, every payment field, every field that holds a secret, every cross-origin frame of a payment or sign-in widget (Stripe, Braintree, Google Pay, Google accounts, PayPal, Adyen, Checkout.com, Square, Klarna, Recurly, Chargebee, Apple ID, Microsoft and Okta/Auth0 sign-in, and a few more), and in Strict mode or on a secret page also every canvas, every other cross-origin frame and every `code`/`pre`/`kbd`/`samp` block; each box is padded 4 px and clipped to the viewport. It asks again right after the capture, with a watch armed in between (a MutationObserver and capture-phase scroll and input listeners in the extension's isolated world, invisible to the page). The offscreen document fills the union of both sets solid black on the captured frame, before control boxes, badges and the footer are drawn, and labels a box with its placeholder number (`secret:3`) when it holds one, so image and text agree; a point click still works on the image (boxes move no pixels). When the page changed between the two queries (a mutation, a scroll, boxes that moved by more than 2 px) the frame is taken again once; still unstable, or a scan that hit its node, holder or box cap, and the whole frame is filled solid black (`redaction: "withheld"`). A query that fails or takes over 2 s, or an offscreen document that does not confirm every box, means no image at all (`capture_failed`). Screenshot metadata carries `redactions` (the box count) and `redaction`; the MCP image caption tells the agent the black boxes (or the full-frame fill) are deliberate and to use the digest.

**Limits.** Text drawn on a canvas, text inside images, cross-origin frames the request does not approve (never read; approved ones are scanned by their own page script, see [Frames](#frames)) and closed shadow roots are not scanned; on screenshots canvases and code are boxed only in Strict mode or on a secret page, and every cross-origin frame that was not read is always boxed (with the extension's frames.js; payment and sign-in widget frames always). A value with no known format, shorter than 20 characters and with no context word nearby (a short password in plain prose) is not found. `node scripts/secret-sweep.mjs [--strict]` observes every fixture page and lists every placeholder; the corpus has none outside `fixtures/secrets`.

### Secret handles

Redaction keeps a secret from the agent; a **handle** lets the agent still use it, with the user's say-so each time, without ever seeing it. Typical: copy a new API key from one site into another site's settings field.

**The vault.** When page.js redacts a value from page text or a read-only field (a new key shown with a copy button), it hands the value to the extension worker with that result (`__faiVault`, only when the worker asks; a bridge without the worker never receives one). The worker keeps value ↔ `secret:N` in memory only (never storage, never the daemon), at most 50 values, each for 30 minutes after it was last seen. Payment card numbers and URL parameters are never kept, nor a value FAI filled itself. A session that takes over from a live one (the agent's next approved request, on another origin too) keeps the vault and the numbering, so `secret:3` stays `secret:3`; stopping the session, a release or an expiry clears it, and a restarted worker starts empty. Every observation lists the handles (`secrets [{handle, kind, origin, label}]`: the placeholder and the origin the value came from, never the value).

**The actions** (offered from `reversible`, to an agent driving through MCP only, never to a run):

- `fill_secret "API key" ← secret:3 (openai key from platform.openai.com) (asks the user)`: pastes the value into one field that takes a secret: a password field that is not part of a sign-in form (no current-password, no username or email field next to it), or a single-line text field whose label, name, id, placeholder or autocomplete says key, token, secret, password or credential. Never a textarea, contenteditable, search, comment, message, email, username, one-time-code or payment field, nor a read-only or disabled one, nor a label the user forbade. At most three fields, each with the three newest handles.
- `copy_secret secret:3 (openai key from platform.openai.com) to the clipboard (asks the user)`: writes the value to the OS clipboard from an extension context (the offscreen document on Chromium, reason `CLIPBOARD`, permission `clipboardWrite`; the background page where there is no offscreen API). Local programs, the agent included, can read the clipboard, and the card says so. At most three handles.

`fai_browser_act` takes the `actionId` as usual; there is no value anywhere in the API. Both always go through the Approve gate (class `secret`, `kind` and `handle` in the `approve` command) at every level including `testing`, whatever the Approve gate settings, same origin or not. The card and the window read "Paste secret:3 (openai key from platform.openai.com) into "API key" on vercel.com" or "Copy secret:3 (...) to the clipboard", add "This secret came from <host>, another site than <host>" when the origins differ, and show the field label as page text. The approval binds to the tab, lease, revision, field (target and SHA-256 label hash), kind and handle; page.js checks again at dispatch that the field takes a secret. The daemon cannot mint an approval, and an execute that carries a value instead of a handle is refused.

**After a fill.** The field is a secret field from then on: never offered again, never reported (its control says `sensitive` and `secretValue: "[secret:3]"`), boxed on every screenshot, and wherever the page echoes the value (a preview) it is redacted as `[secret:3 ...]`. The act's step records `handle: "secret:3"` and `fill {kept, empty, holds: "[secret:3]"}`; traces never hold the value. The worker keeps the value out of screenshot annotations.

**Limits.** A value split over several elements, drawn on a canvas or shown only in an image is never vaulted. The clipboard keeps the value until something else is copied. A page that reads the field can of course send the value anywhere it likes: approve only fields on sites that should have the secret.

### Offered actions

**Labels.** Every control carries its accessible name, resolved in the page script in the order of the accessible-name computation: `aria-labelledby` (the named elements' `aria-label` or text), `aria-label`, the field's `<label>` (`for=` or wrapping), a button input's `value`, an image input's `alt`, the text (`role=button` divs included; for a web component, the text it renders: light-DOM text a `<slot>` places inside a shadow root's `<a>` or `<button>`, slot fallback text, and text held in a nested component's own shadow root, none of which `innerText` sees; read like `innerText` over the rendered tree, so the same visible content never names a component more leniently than the light DOM: inline text joins as it renders, `Del<b>ete</b>` is `Delete`, text that is not rendered is left out and aria-hidden text is kept; the guardrails also read the whole rendered text, uncut), names on descendant icons (an `aria-label`, `alt` or SVG `<title>` inside an icon-only button, or the nested link that names an otherwise empty `role=button`), then `title`, `placeholder`, `alt` and a form field's `name`, and for an element with none of those a tooltip attribute (`data-tooltip`, `data-tooltip-text`, `data-tip`, `data-title`, `data-original-title`) or the text its `aria-describedby` names (at most 80 characters). A control with none of these is never sent with an empty label: it gets a descriptor, `unlabelled <kind>[ <i> of <n>][ next to "<context>"]` (kind `button`, `text field`, `date field`, ...; position among the unnamed controls of that kind with the same context; context: the name of the nearest labelled container, field, legend or heading around it, else the nearest heading before it), and the control is marked `unnamed` in the observation. An unnamed button whose direction is reliable says it first and ends in `(unlabelled)`: exactly two unnamed buttons left and right of one field on its row (a stepper) read `previous-value button before "<field>" (unlabelled)` and `next-value button after "<field>" (unlabelled)`, two adjacent ones on a row around a short text ("Photo 3 / 8") the same with that text, and tokens of the button's and its descendants' `class`, `id`, `name`, `data-*` and SVG `<use>` references (`prev`/`previous`/`back`, `next`/`forward`, `decrement`/`minus`, `increment`/`plus`; `left`/`right` only beside an icon word such as `chevron` or `arrow`, never whole class names, and never an SVG path's shape) name the word (`previous`, `next`, `decrease`, `increase`), with `beside "<context>"` when there is no pair; a lone icon beside a field (a calendar or clear icon) keeps the plain descriptor. On Google Flights the date steppers next to the departure field read `previous-value button before "Departure" (unlabelled)` and `next-value button after "Departure" (unlabelled)` (before: `unlabelled button 1 of 2 next to "Departure"`). A descriptor, derived direction included, never makes a control one the task names: offered actions of unnamed controls carry `unnamed: true` and never rank as named, and neither do labels starting with `unlabelled` or ending in `(unlabelled)`. The descriptor's context is page text like any label and counts toward the risk classes, so it can only make a control stricter (an unnamed button next to "Delete account" is a `delete`), never looser. A calendar day cell named by its number alone (`14`, `14 €47`, no `aria-label`), inside a month grid (at least 28 such cells of one tag, each day once, within three levels) under a month-and-year heading (the grid's `aria-label`, a caption or a heading: `October 2026`), reads `Wednesday 14 October 2026 €47`. Calendar day cells named only by their number ("14", "14 €47") inside a grid of exactly one month's days in order read "Wednesday 14 October 2026 €47" under one month-and-year heading, and "9 October €49" under one heading that is exactly an English month name with no year at that level (the weekday only when the grid's own header row gives it for that column; the year is never taken from the clock); a rolling grid with a neighbouring month's days, two months under one row of headings, another language or a grid of the wrong length keeps the number.

**Links to other sites.** A link whose `http(s)` destination is outside the approved origins (or the approved domain root) is never clicked, at any level, but it is offered so the host can follow the real address instead of guessing one: `other_site`, listed as `link to <origin><path> (other site): "<label>"`. The destination comes first and shows only the origin and path, never user info, query or fragment (they carry tokens); the path is page data, redacted like all page text, with brackets and quotes percent-encoded. A path longer than 80 characters, or one holding a redacted, key-shaped, long hex or UUID segment, a segment with `=`, or any segment after a reset-, verify-, confirm-, invite-, magic-, activate-, token-, session-, auth-, key- or share-style word (`/reset/<token>`, `/s/<id>`), is not shown: the line reads `link to <origin> (other site, address not shown)` and only the origin can be requested. The label is page text with symbols (arrows and the like), maths signs, brackets, quotes of every width, `://` and line breaks removed (at most 50 characters), so it cannot imitate a destination. To follow a link, call `fai_browser_open` with the `requestId`, `origins` set to its origin and, when the line shows the whole address, `allowedUrls` set to it: the same request and tab ask for it and the user approves it on the ask card ([More on the same request](#more-on-the-same-request)); an origin the request already lists but the browser gives no access to yet (the line is the same) becomes a site-access ask. Once approved, the link is an ordinary click. Acting on the entry, or a point on such a link, runs nothing and returns `cross_origin` with that instruction in `needs.message` (a fixed text: the origin is only in the untrusted action line) and its own `next` (`relay`: call `fai_browser_open` yourself with the `requestId`); `why` `link:other_site` or `point:cross_origin`. A link to another exact origin the lease lists and the extension can follow (`reachable`) is a plain link, by action id or by point, at every level. A new-tab link to another site is listed the same way; `mailto:`, `javascript:`, `data:` and other schemes are not. A listing shows at most 5 of them on top of the control cap, one per origin (`(+N more to this origin)`), the ones the task, the expectation or a `focus` names first (by label, host or path; a word every one of them holds lists no more than 5). The page script keeps 5 off-screen links to other sites under its own control cap whatever their position (a footer link on a long page). Unlisted ones are named in the count: `(12 more not listed, 7 of them links to other sites; ...)` (`moreOtherSites`).

**Web components.** Open shadow roots are read like light DOM: up to 1000 roots, nested up to 10 deep (a component page gives every icon, button and link its own root). A point on text slotted into a component's link lands on that link.

**Late changes.** After a click on a control that re-renders late (a derived-label stepper arrow: previous / next / decrease / increase, with or without `-value`; a picker-open click; a control inside an open dialog, `dialog: true`; or a control a site profile pins) that settled quiet and whose one rung 1c re-observe still shows no change to the URL or page content (a click in an open dialog that only closed it, with the URL and every control outside the dialog as before, counts as no change: a calendar's Done on a results page; a Done that filled an empty Departure field moved the page), the runtime looks again at 1.5 s and 3 s (`lateChangeMs`, default 3000, 0 off; never past the run's deadline less 3 s) for a URL or content change, as for an app that updates its URL and results seconds after the click (Google Flights' date arrows). The step then records `settle: "late_change"` and `why` `late_change`; a wait that saw nothing records `late_change:none` and is not repeated in that call. The decision after a late change that was waited for is offered no `wait` while the page shows nothing loading (`why` `wait_excluded`). A late change that lands on a page still showing a loading placeholder (its first paint) gets the content waits before the next decision, as a page the expectation passes does (`content_wait`, at most the run's content waits). "Content" here is the title, every block's text (on screen or not, live regions included) and every control's state, regardless of scroll position: a click that only scrolled its offscreen target into view changed nothing, and one that filled a live region (`aria-live`, which the page revision leaves out) changed the page. When the observation cannot tell (blocks or controls capped) the revision decides. A click step records what changed as `moved`: `url`, else the content parts that differ (`title`, `blocks`, `controls`, joined with `+`), else `revision` when the content cannot tell; it is absent when nothing did. Any other button gets one look 700 ms after the re-observe, and only while the page shows work pending (the clicked control now disabled, or a loading placeholder); with no such sign, no wait (a button that does nothing costs nothing extra).

**Stale host actions.** An `act()` whose offer went stale (the page changed after `observe()`) re-observes once and, for a link, a derived-label stepper arrow (`unnamed`, a previous, next, decrease or increase label, with or without `-value`, the same labels the late-change wait reads as steppers) or a picker-open click (`opens`) only, runs the one freshly offered action that is the same control: same type, role, label, value, destination and frame, on the same origin and path, with the same number of such controls on both pages (neighbour labels break ties). Any other button, select or fill (a "Next" on a later wizard step, an "OK" on another dialog) stays `stale`. It never re-resolves a delete, submit, purchase, sign-in or commit label, a control whose risk is above reversible, or on a page that now shows a consent dialog; a re-resolved click is judged again by the purchase and commit guards on the fresh page. The step records `decision.reason: "stale_reresolve"` and `reresolved` (the action id that ran), `why` `act:stale_reresolve`, and the result warns `act_reresolved`: the host's observation is out of date, so observe again before relying on it. Otherwise the act ends `needs_host` / `stale`.

### Point clicks

A host with vision can click what it sees instead of naming an id: `fai_browser_act` (and `POST /v1/act`, `act --point X,Y`, `runtime.act({ point })`) takes `point {x, y}` instead of `actionId`, with the `revision` still required (exactly one of the two). The coordinates are pixels of the screenshot served for that revision (`observe` with `returnImages: "final"`, at most 1280 px wide; the result's `image` gives its size), so the daemon maps them back to CSS viewport pixels with the size it noted for that capture (without one, the size the extension would make of the viewport: device pixels downscaled to 1280 wide). The act then asks the page script what is under the point on that revision (`locate`: the element there, through open shadow roots and same-origin frames, or its nearest clickable ancestor, the same elements an observation lists), and:

- a control the observation listed with an offered click runs **exactly that offered action**, by its id (`decision.actionId`, `why` `act:point_offered`);
- any other control (one the caps left out, or a field offered only as a fill) is described as an observation control and goes through the **same gate as an offered action** (`src/runtime.js` `pointAction` on `offeredActions`: the request's and config's forbidden labels, the risk classes purchase / delete / submit / sign-in, password and payment fields, the level's capabilities, links only on the approved site and never into a new tab) and then the same purchase and commit guards as an `actionId`; what passes is a **click** (`why` `act:point`): a field or select is focused or opened, never typed into. The page script dispatches only the element it located, on that revision, when the point still resolves to it, once, and checks its risk class against the granted capabilities again.

At `read-only` a point may follow a plain link on the approved site, exactly as its action id could (a link the observation listed runs its offered click; an unlisted one passes the same gate); anything else under the point is refused as an action id for it would be, and nothing runs: a button, a field or a script link (`role=link` without an href) `refused_action` with `needs.level: "reversible"`, a sign-in, delete or purchase control the level or refusal its class gets, a `javascript:`, `data:` or other non-web link `refused_action` without a level and its own text ("This link does not lead to a web page ..."; `why` `point:not_web`, never `cross_origin`), a link to another site `cross_origin` as above. A point on light-DOM text slotted into a component's link lands on that link. A point on an offered control that asks the user goes through the [Approve gate](#approve-gate) bound to the control's id. Refusals and their codes: `point_outside` (off the image or outside the viewport; nothing reaches the page), `no_control` (text, an overlay, or an element the page script does not drive), `point_frame` (inside a frame from another origin, or deeper than the page script reads; for an approved [frame](#frames) name its control's action id), `stale` (the revision is not the current page, or the control under the point changed; a point is never re-resolved on the fresh page, unlike a stale link id), `refused_action` (the gate: purchase with `PURCHASE_REFUSAL_TEXT`, a forbidden label, a class a level would allow with `needs.level`, a password field; `needs.control` names the control), `cross_origin` (a link off the approved site or into a new tab), `target_unavailable` (disabled), and the page script's own `blocked_risky` / `cross_origin` / `child_tab` as for any action. `why` carries `point:<reason>` (`point:off_image`, `point:no_control`, `point:delete`, `point:purchase`, `point:forbid`, `point:sign_in`, `point:cross_origin`, `point:level`, ...). The receipt records the click: `steps[].point {x, y, ref, offered}` (`ref` `"point"` for a control the observation left out) and `point {image, css, scale, imageSize, control {ref, label, offered}}` (also on a refusal); the trace's step `decision` has `point {image, css}` and `resolved {ref, label, offered}`, and the trace `options.point` the pixels sent.

**Shown links.** Extension observations distinguish `ready`, `reveal` and `blocked` controls. Reveal actions only scroll and return new actions; they never activate the candidate. Known unrevealed DOM destinations cannot be promoted through a URL alias, new-tab action or result-card open action. Independently supplied or previously shown URLs retain their navigation authority. The same live actionability check runs again before pointer input, including ancestor frame visibility.

**Caps.** The page script observes at most 100 controls (consent buttons, then in-view controls with instruction or `focus` words first, up to 15 off-screen term matches, those holding the most terms first, then other off-screen controls) and reports `controlsDropped` when it leaves some out, and `linksDropped` for the web links among them (never `mailto:` and the like, nor a short label naming an action such as Sign out), which `moreActions` counts too (a `focus` naming one, by label, host or path, brings it in), and `offSiteDropped` for the links to other sites among those. An observation offers at most 250 actions (a select contributes one per option); above that the most relevant stay (below). `observe` lists at most 40 control actions at `read-only` and `reversible` and 80 from `interactive` up, plus scrolling, waiting, explicit `allowedUrls`, consent buttons and fills of supplied values, which are always listed. Above a cap the actions kept are chosen by relevance to the task (`src/relevance.js`, local only, never sent): links whose destination or label satisfies the expectation always; then labels naming a page the instruction names, labels holding an instruction or `answerQuestion` word, instruction words in a link's path; ties keep page order (in-view first). The task for `observe` is the body's optional `instruction`, `expectation` and `answerQuestion` (daemon; MCP sends `task`), else the request's last observe task, else the request's `instruction`. Ids keep their offered numbers, and `act` accepts every offered id, listed or not.

**Warning.** Whenever anything was left out, the result says so: `warnings` carries `controls_capped:<n>`, `n` adding the page script's `controlsDropped`, the 250-action cap and (for `observe`) the listing cap. A result keeps one entry, the largest count it met; a bare `controls_capped` comes only from an older page script that sends no count.

## Detection

Agents act in the user's own browser profile, so a site that flags the input as a bot flags the user (a CAPTCHA, a blocked action, an account review). The extension therefore makes its input look like a person's to page scripts, and adds nothing else a page can see.

**Realistic input** ([extension/input.js](../extension/input.js), injected with `page.js` into the same isolated world: `executeScript` files `['input.js', 'page.js']`; without it `page.js` falls back to its plain dispatch). `page.js` still decides what may run (targets, guardrails, navigation checks); `input.js` decides only how it looks:

Ordinary-form exemptions only remove surrounding purchase context; a control's own purchase label, including
Subscribe, always keeps its class and approval path. Strong purchase signals, payment-related hidden fields,
embedded documents and custom elements veto exemptions everywhere. On purchase pages, cart/order references also
veto exemptions, and contact/newsletter forms require a footer (or contentinfo role) without checkout names, totals,
currency amounts or order-summary wording. Inside that footer, whole-token contact/newsletter names count;
newsletter text requires one email field with only checkboxes and hidden inputs beside it. Contact text alone does
not count. Every text-entry field in a search/filter form must itself identify search. Away from purchase pages,
search/filter and named contact forms may contain order references without becoming purchases. A form that is not
ordinary keeps the purchase page's usual rule: a committing label such as Continue or Confirm, or any button inside a
checkout region, asks for purchase approval; a coupon, address or settings form elsewhere on the page keeps its own class. Add to cart and Update retain their submission class; Remove
retains its deletion label class. Click and Enter share these checks, including readable same-origin frames, with a
final check immediately before activation.
A refused activation produces no click or form submission from FAI; when the context changes during input, the page
may already have seen movement, focus or key events. The classification adds no page-world marker or DOM attribute.

- **Click**: the page first requires a shown, reachable target and a valid hit point. An offscreen link is offered as **Reveal**: scrolling returns a fresh observation, and the agent chooses its click separately. Closed menus require their visible controller first. An explicit link click uses a bounded plan: 15–35 ms preparation, distance-and-target-width-dependent travel of 80–260 ms (no artificial travel when already at the point), 20–50 ms hover, and a 55–95 ms hold. The pointer accelerates and decelerates along a modest curve; planned pacing totals at most 450 ms, excluding transport and page work. These are product tuning values. Typing focus and wheel pointer positioning keep their existing profiles. The event sequence is Firefox pointer boundaries, `pointermove`, mouse boundaries, `mousemove`, `pointerdown`, `mousedown`, focus, hold, `pointerup`, `mouseup`, `click`, with consistent coordinates and modifiers. Enter/leave are non-bubbling and non-composed on each local element, shadow host and containing frame; other pointer/mouse events remain composed. The page rechecks identity, destination, state and hit ownership immediately before pressing; a changed or covered target is refused. No failed hit test falls back to activating the element directly. A point click uses the supplied point. Nothing waits after the click, so navigation and submission retain their existing settling behavior.
- **Typing** (`fill_supplied_text`, and `fill_secret` with a secret handle's value): a click into the field unless it has focus; Ctrl+A (Cmd+A on macOS) when it holds text (a page that cancels the shortcut, such as a combobox keeping it for itself, gets the value selected directly, so typing replaces it rather than adding to it); then per keystroke Shift as needed, `keydown`, `keypress`, `beforeinput`, the insertion (native value setter at the caret, so React and Vue controlled inputs see it; `maxlength` respected, cut by whole characters, never half an emoji), `input` (`InputEvent`, `insertText`), `keyup`, with US-layout `key`/`code`/`keyCode`, timed by the typing rhythm below; Backspace is `keydown`, `beforeinput` and `input` (`deleteContentBackward`) and `keyup`. A value of up to 14 characters is always typed in full, and a longer one in full when its planned rhythm fits in 1.4 × `typeBudgetMs` (6000 ms: about 60 characters, so the value of an ordinary form field is typed to its end); otherwise it is typed up to `typeBudgetMs` or `maxTyped` (80 characters) and the rest goes in as one `insertText`, so a 400-character fill takes about 6.3 s. An empty value clears the field (Ctrl+A, Backspace). A line break is never typed into a single-line `<input>` (there Enter would submit the form): `fill_supplied_text` and `fill_secret` refuse one (`line_break_input`, needs_host, whose trusted next says to fill without the line break, then use `submit_field` to submit), and a textarea takes them as typed. Afterwards the field is read back. It holds the value when, with case and runs of whitespace ignored, it is the value with spaces aside ("NO9386011117947"), or holds the value exactly once with anything around it set off by a character that is not a letter or digit, nor a decimal point inside a number ("#abc", "https://example.com", "1500 kr"; not "abcc" for "abc"), or, for a number-like value, holds its digits as whole digit groups exactly once, with at most a country code before them and a zero decimal part after them ("$1,500.00" for "1500", "+1 (555) 123-4567" for "5551234567"; not "$150.00" or "155" for "15", and not "$0.15" for "15"): a formatter's prefix, suffix, grouping or upper case stands as the page wrote it. Only residue (a slip's leftover, a key the page ate, the value twice) is corrected, once: Ctrl+A and the value as one insertion (skipped when the whole value cannot be selected, so it never adds to it; through trusted input only while the field has focus, taken back first when the page moved it, else synthetic events to the field itself), and the fill result says `corrected: true`, never with the value. A field with a suggestion list (combobox, `aria-autocomplete`, a datalist, `aria-haspopup`) is never corrected: what it completes is its own. A key the page cancels inserts nothing; when the field does not show the text afterwards, the plain set runs (the old behaviour), so a key-swallowing field still fills. The fill counts as kept by the same rule in a plain text field (the value once, set off, or its digits once; a picker or combobox may hold more around it), or when the field holds the same date in another form; the value is first cut to the field's `maxlength`, and the plain set never writes past it; an empty value is kept by an empty field. `change` fires when focus leaves the field (the next click or fill) or on Enter, as for a user, not right after typing.
- **Typing rhythm** (`typingPlan` in input.js; the same plan drives the synthetic and the trusted path): each lease draws a typist once (the worker sends a random `rhythmSeed` per lease and keeps it in `storage.session` across worker restarts; a document without one draws its own): a median keydown-to-keydown interval of 75-108 ms and a median hold of 62-92 ms. Each interval is log-normal (σ 0.3, so right-skewed) around that median, scaled by context: common English bigrams (×0.8) and a change of hand (×0.88) are quicker; the same finger on another key (×1.3), Shift (×1.35), digits and symbols (×1.25), keys outside the US layout (×1.4) and Enter (×1.6) slower; a new word (×1.3) and the key after punctuation (×1.5) later (inside a group; at a group's start its pause is that break instead). **Groups (bursts):** keys come in groups, quick and even inside one, with a pause of its own before the next, so the cadence reads burst, pause, burst. Each group draws 3, 4 or 5 characters (uniformly; `RHYTHM.group`), or with a chance of 6% (`RHYTHM.groupSingle`, about one group in 17) is a lone character between two pauses: never the first group, never right after another single, and only where 3 or more characters follow; a last group of 4 or 5 is split into 3 or 4 and a lone last character at that same 6%. A group ends at a natural break within that 3-5 reach that leaves 3 or more characters (where the kind of key changes or Shift goes down: a word start, a symbol or punctuation, a letter after a digit, a capital after a small letter; never just before a space, which goes with its word, and never right after a word's capital, which stays with its word), the one nearest the drawn size, else at the drawn size, so an unbroken string (a card number, a code) still comes in 3s, 4s and 5s. The tail is balanced: a group that would leave 1 or 2 characters takes them when it stays within 5, else ends early so 3 are left (6 characters are 3+3, 7 are 3+4 or 4+3, never 5+1 or 5+2). So from 5 characters on every group, the last included, has 3, 4 or 5 characters or is a single, and no two singles are adjacent; a group of 2 (or 1, other than a single) is only a whole value of 2 (or 1) characters, and a value of 1 to 4 characters is one group with no pause. Over seeded plans of names, sentences, codes and addresses: 3s 35%, 4s 32%, 5s 28%, singles 5% of all groups (the last included); a lone last character in 3% of fills. Inside a group an interval is ×0.72, its spread σ 0.12 instead of 0.3, its context factors damped to their square root (`RHYTHM.inGroupContext`: Shift ×1.16 rather than ×1.35) and a Shift change's lead 28 ms instead of 45 ms, so gaps stay close to each other; a Shift change inside a group still waits for the key before it to come up, the one place such a gap stretches (median about 95 ms against 66 ms, up to about 220 ms). Before each group after the first, on top of that key's ordinary interval, comes a right-skewed pause (`RHYTHM.groupPause`: log-normal, median 1.2 times the session's median interval, σ 0.45, truncated at 0.6 and 5 times it; the plan reports each as `pauses`), so the large variation lives between groups. The tests assert: the median gap before a group at least 2.5 times the median inside one (measured 215 against 66 ms), the pause itself with a coefficient of variation above 0.35 (0.44) and right-skewed, the gap before a group spread at least 4 times as widely as inside one (SD 89 against 15 ms), inside a group a coefficient of variation per fill of 0.04-0.18 for lower-case text (0.15) and under 0.3 with capitals and symbols (0.18), its 99th percentile under 0.6 times the median gap before a group and its largest under that median; a 12-character unbroken string pauses 2 to 5 times (2 to 4 in at least 95% of plans; measured 2 in 77%, 3 in 22%, 4 in 0.4%). A hesitation now and then takes the place of a group's pause (5% of group starts, about 1% of keys: 250-550 ms instead, never on top of it; at most 600 ms per fill, and one that would go over is not taken). No gap exceeds 1.3 s. Holds are log-normal on their own (σ 0.22, 30-180 ms), so a key may still be down when the next goes down (rollover), never across a Shift change, on the same key, or for Enter, Backspace and keys outside the US layout; where a key must be up first, a flight time (12 ms plus a log-normal of median 14 ms) comes before the next; at most two keys are down. Every bound is a truncated draw or a per-key random margin over the 8 ms minimum spacing (log-normal, median 10 ms, so the density rises from the floor rather than stepping up there), so no time piles up at a limit and no hold is a fixed share of an interval. **Slips:** now and then a neighbouring key on a QWERTY keyboard instead of the right letter, a beat to notice it (150-350 ms), Backspace and the right key; a quarter of the time one more key goes in first, so two Backspaces and both keys again. A correction stays inside its group: groups are drawn first, a late notice is only drawn when that one more key would not start a group, and a Backspace or a key typed again never starts one, so no group's pause splits a correction (the notice beat is its own); a slip can itself start a group (about a quarter do), so corrections do not always sit at a group's edge. Letters only, never the first or last character, nothing under 6 characters, at most one per fill (two from 40 characters), about one per 64 characters typed when there is time. A slip's time counts toward the budget: a plan that does not fit drops its hesitations (each group keeps its own pause), then its slips, before anything is cut, so slips show up mostly in values of 6-12 characters (7-9% of fills) and never in a cut fill or in the inserted rest. None in secrets, password fields, fields with `maxlength` (one-time-code boxes), numeric, tel or `inputmode` numeric fields, one-time-code, payment or password autocomplete, or fields with a suggestion list (combobox, `aria-autocomplete`, a datalist, `aria-haspopup`), where a suggestion could take the Backspace. On a search-as-you-type field a slip can send one extra query with the wrong letter, as a person's would. The result is about 8.6-9.9 characters a second typed in full (about 100-110 WPM; 8.5-9.9 before groups) with a coefficient of variation of the intervals of about 0.75 within a fill (quick groups and the pauses between; about 0.4 before groups, 0.25-0.33 with the earlier fixed jitter). Under the default budget a long value types about 9.5 characters before the rest is inserted (10.0 before groups) in about 0.9 s of typing; a 16-character value is typed in full in about 18% of fills (38% before groups), 10 and 14 characters in about 0.99 and 1.37 s (0.99 and 1.30 s before). Typed in full, a 4-character value takes under 0.65 s (tested; measured up to 0.6 s), 12 digits about 1.2 s and a 24-character email address about 2.7 s. A secret (`fill_secret`, a password field) is planned blind: every draw (group sizes and pauses, interval, flight, hold, a Shift slot at 30-70% of the gap) is made for every key alike from its length alone (groups never look for natural breaks), with no rollover and no slips, so where it pauses says nothing about which characters it holds. With no rollover each key waits for the one before to come up, so inside a group a blind plan's holds are 0.6 times the session's and its flight's log-normal part has a median of 4 ms instead of 14 (`RHYTHM.blindInGroupHold`, `blindInGroupFlight`), and a group's pause comes after that wait: its median gap before a group stays at least 2.5 times the one inside (measured 224 against 87 ms); on the trusted path its call lasts a fixed time from its first step (planned waits plus 100 ms plus 3 ms for each command the worst case of its length would send), so the time a fill takes (`inputMs`) and how much of it is typed say nothing about which keys needed Shift. Synthetic typing plays the plan against the clock (a slow page handler eats into the next gap); more than 400 ms behind it, the keys stop and the rest goes in as one insertion. The trusted path has the same deadline in the worker: past it no more keys go down, held keys come up, and the rest is inserted. Typing alone, measured in headless Chromium (no think time or focusing click): 10 characters about 1.10 s (0.88 s before), 30 about 1.01 s (1.10 s), 100 about 1.01 s (1.10 s).
- **Enter** (`submit_field`): `keydown`, `keypress`, `beforeinput` (`insertLineBreak`, null data), the field's `change`, then the browser's implicit submission: a keyboard click (`detail` 0, `pointerId` -1) on the form's default button, whose own handlers run, else `requestSubmit()`; nothing when the page cancelled the key or already submitted. As in Firefox, cancelling this `beforeinput` does not suppress submission; no `input` follows it. `keyup` follows. Never two submits.
- **Select**: a click on the `<select>` (an untrusted press opens no popup), a moment to pick, then the value with `input` and `change`.
- **Scroll**: the pointer over what scrolls, then pixel-mode (`deltaMode: 0`) `wheel` events that accelerate and settle. Reveal clamps its planned distance to native scroll limits; explicit Scroll always sends the requested wheel input, including at a limit or on page-owned scrollers without native overflow. Synthetic and trusted input share the profile. A cancelled wheel is not scrolled; an explicit scroll that the page cancelled without moving keeps its direct fallback. **Reveal**, including action preparation in `page.js`, wheels up to 12,000 CSS pixels per vertical leg with at most 1.5 s of pacing shared across ancestor scrollers and frames (less for nearer targets); a hidden tab jumps without waits. Longer distances, horizontal-only reveals, expired budgets, snapping and cancelled or ineffective wheels keep `scrollIntoView` as the fallback. Reveal checks reachability through ancestor frames and scrollers, respects scroll padding and margins, and falls back when a hit is covered. An exhausted shared frame deadline still permits a final native jump. Without realistic input, `page.js` retains its three plain `scrollIntoView` fallbacks.
- **Escape** and **backdrop** dismissals: a key press with a hold; a full mouse click at the backdrop point.
- **Timing**: explicit link clicks share one plan across synthetic and trusted input. A lease-bound worker timer preserves pacing when the authorized task window is minimized or occluded; failure to obtain pacing refuses the click before pressing. Other input retains its 15–70 ms preparation and existing hidden-document behavior. Per-action `inputMs` includes input work; browser and transport scheduling can exceed the planned duration. See [the click specification](https://github.com/jedbjorn/fai-browser/blob/0ee5ede8862f5692fedbe6ef5e05eb8906ee140a/docs/design/link-visibility-and-click-pacing.md) for tuning and validation.

**What a page can still tell.** A page can see input arrive in a hidden tab; keeping the task tab visible avoids it. Every event dispatched from a content script has `isTrusted: false`, and none gives the page transient user activation (`navigator.userActivation`), so features that need a real gesture (popups, clipboard writes, fullscreen) stay unavailable, as they were with `el.click()`. Scripts that check `isTrusted` on clicks or keys (some bot-management sensors do) see it; only the browser's own input changes it (trusted input below). Also visible: input arriving while the window is not focused (`document.hasFocus()` false; the extension never steals focus to hide it), the pointer starting fresh on each new document, and main-thread time: an observation's layout reads run on the page's thread, so a page timing its own frames (or a `longtask` observer) can see that something worked, though not what. Ordinary sessions run in the isolated world. The fixture checks find no FAI page-world globals or DOM changes, console output is absent, `navigator.webdriver` is untouched, and the manifest declares no `web_accessible_resources`. These are checks of specific signals, not proof that every possible extension footprint is absent. `fixtures/detection/detector.html` retains its compatibility `flags`, `counts`, `untrusted` and `details`, and adds `checks` and the captured `events`. The stronger checks use each target's own press/release, entry, movement and focus history, and match key releases by physical `code`. They also check edit pairing and cancellation, key location, timestamp order and arrival intervals, movement deltas and composition state. A clean legacy flag list is not evidence of native parity. New failures are tracked by executable `FINDING:` todo tests while the release's input files remain frozen; unknown failures must still fail verification. Synthetic trust, user activation and hidden-document input limits are listed separately in `inherent`. On a **Test site** session the [dev hook](#dev-logs-and-javascript-dialogs) runs in the page's own world: wrapped `console`, `fetch`, `XMLHttpRequest` and dialog functions keep their descriptors, names and arities, but their identities and source text differ. The hook adds no page-world marker; these testing-mode-only wrappers are reported separately in `inherent` and remain acceptable only on the user's own test sites. Keys (`act {key}`) and hover use the same realistic path, with modifiers held around key events. Tab and Shift+Tab move focus after keydown; keyup and modifier releases reach the new focus. Cancelled `beforeinput` suppresses that edit and `input`. Correction is a fresh cancellable edit. An unchanged refused multi-character insertion is retried character by character without waits; individual refusals still block the plain setter fallback. All typing and one-piece fallback edit events are `InputEvent` with the edit subtype, data and `isComposing: false`; input and textarea target ranges are empty as in Firefox. Read-back still accepts edits the page applied itself; refused text that did not hold reports `fill_not_kept`. Editable arrows, Home and End move the caret before keyup, with Shift extending the selection and cancelled keydown suppressing movement. Textareas move between displayed lines; contenteditable uses the Selection API. Single-line Up/Down use Firefox on Linux's start/end behavior, which is platform-specific. Setting a text control's selection queues an extra `select` event on collapsed caret moves, unlike native Firefox. At a soft wrap, the selection setter can display End at the next line's start and scroll there despite matching the native text offset. Complex shaping, mixed bidirectional text and other writing modes remain unverified. The detector has no open FINDINGs on Firefox 162; the differences named above are ones it does not measure. See the [fixture's native baseline and finding list](../fixtures/detection/README.md) for what was measured and the remaining limits.

**Trusted input (opt-in, Chromium only).** With Advanced, **Trusted input** on, `input.js` hands the same sequences (pointer path, press and release, keys, wheel notches) to the worker ([extension/trusted-input.js](../extension/trusted-input.js)), which replays them with `chrome.debugger` (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText`): the events come from the browser, `isTrusted: true`, with user activation, native focus, `change` and implicit submission. The worker accepts steps only from its own content script in the top frame of the leased tab, only that closed set, inside the viewport, with bounded waits and text (and `until` steps, up to 10 s after the first, for a call that must last a fixed time; the only editing commands a key may carry are `selectAll` and, on macOS where Backspace alone edits nothing through the debugger, `deleteBackward`); a call's `deadline` stops it pressing keys once passed, releasing only those held, and the reply says `late`; it attaches for an action and detaches 600 ms after its last step. The press goes out only while the validated target owns the hit at the point. A refused trusted dispatch may use the synthetic path only after fresh validation and only when no press was dispatched; partial or uncertain dispatch is never replayed. `<select>` stays synthetic (a trusted press would open the native popup). Space activation of a guarded focused control also stays synthetic so the target can be checked immediately before its default click.

Trade-offs: Chrome shows "FAI Browser started debugging this browser" on every window while attached, so the bar appears and disappears with each action; the user can cancel it, which ends that action's trusted input. `debugger` cannot be an optional permission in Chrome, and as a required one it adds install warnings ("Access the page debugger backend", "Read and change all your data on all websites"). So the regular extension never carries it and never offers the setting: `npm run build:trusted` ([scripts/build-trusted.mjs](../scripts/build-trusted.mjs)) copies `extension/` to `dist/trusted/` with the permission added (same key, same extension ID); load that instead, then turn the setting on. Firefox has no `chrome.debugger`: unsupported there (its build leaves `trusted-input.js` out; `input.js` ships there).

## Contributor checks and CI

Run `npm run test:prepush` before every push: the browserless suite (`--test-timeout=300000`), then
`node scripts/secret-scan.mjs --baseline`, which fails on new or growing file-and-rule counts against the reviewed
`scripts/secret-scan-baseline.json`. Update it with `--update-baseline` only after reviewing new findings. Unflagged
`node scripts/secret-scan.mjs` remains the full publication audit. Run the affected browser tests too.

CI and Release call the same mandatory Firefox job (`.github/workflows/firefox.yml`): Mozilla Firefox **162.0.1**, a
pinned archive download checked against SHA-512, then the headless smoke and real-Firefox approval and panel tests on
isolated profiles and homes. `FAI_REQUIRE_FIREFOX=1` makes an absent binary fail those tests. Release signing depends
on this job succeeding. Public PR checks remain on free hosted runners, with no local runner registration.

A separate workflow retries a CI attempt only when every failed/cancelled job has the runner-not-acquired annotation,
no runner and no steps. It allows two retries (attempts 2 and 3), reads annotations with `checks: read`, requests the
retry with `actions: write`, and never checks out PR code. See [CI maintenance](guide/ci.md) for the guards and the
exact post-merge verification: `workflow_run` activation and real retry requests cannot be tested locally.

## Benchmarks

```sh
npm run bench                                                  # in-memory bridge, artificial latencies
npm run bench:browser                                          # headless Chromium + extension + fixtures, 20 steps
npm run bench:compare                                          # agent + FAI MCP vs agent + Playwright MCP
npm run bench:compare -- --condition b,r --host sonnet:low     # FAI with inlined guidance (B) vs a real Claude Code install (R)
```

The QA corpus's direct runner (`bench/qa/run.mjs`), the long-horizon corpus and the real-site probe drove the removed Jev autopilot and were removed with it; the corpus pages and tasks remain for host-driven runs through `bench:compare --tasks-file bench/qa/tasks.json`.

These report p50/p95 for observe, execute-to-observation, screenshot arrival and total per step; `--json` gives machine output. `node scripts/browser-smoke.mjs` is the headless end-to-end check; [bench/README.md](../bench/README.md) documents the agent comparison (condition R runs Claude Code as a real install leaves it: no inlined guidance, deferred-tool search and the Skill tool available, so tool-search and skill-load turns are counted), and [RESULTS.md](https://github.com/jedbjorn/fai-browser/blob/0ee5ede8862f5692fedbe6ef5e05eb8906ee140a/docs/results/RESULTS.md) has the measured before/after across six host models (speed, calls, requests, cost) with the published graphics.

## Limits

One active tab lease per browser; approving another request in the same browser supersedes it. Domain roots follow the vendored Public Suffix List as of its last refresh ([Domain roots](#domain-roots)). Pause ends a run in progress (the lease stays paused until Resume) rather than suspending it. A daemon restart forgets requests (clients get `unknown_request` and request again). Login, MFA, frames on origins the request does not list ([Frames](#frames)), unusual widgets and browser-internal pages need the user. Capture is limited by Chrome's quota. Nothing verifies arbitrary prose tasks; supply an expectation. Windows supports Firefox only; Linux and macOS also support Chromium-family browsers.

### Approval window and tab mark

- **Approval window.** Action approvals and an active request's ask for more open the tab's combined approval window ([Combined approvals](#combined-approvals)). The **request window** described here is for requests not yet approved and for an ask on a paused request; it is always a window of its own, never the toolbar popup. When the daemon's request list shows a new pending request, the worker opens the popup page in a small window of its own (`chrome.windows.create` with `popup.html?window=1`, `type: 'popup'`, 420×620, focused), so the user need not notice the badge. Each request id opens it at most once, also across service-worker restarts (the ids shown are kept in `chrome.storage.session.shownRequests`, the last 100). Only one exists at a time (`chrome.storage.session.approvalWindowId`): a new request while it is open focuses it, and its page re-renders from `chrome.storage.session.requests`. It is not opened when the setting is off, the extension is not paired, or the live session already serves that request. In the window there is no current tab (the card at the top reads **AGENT REQUEST**), so every card uses **Open <host>** (or **Approve on the FAI tab** for a request the live session's tab already covers); a request with no start URL cannot be approved there, and its card says to open a page it asked for and approve with the icon. The window closes itself after a successful open, and when no pending or paused request is left (approved, denied or expired). With **Open requested pages right away** on (the default), a request whose page opened by itself gets no request window: its prompt window (`arm.html`, see [Open and approve](#open-and-approve)) stands in; a Full or Testing request still gets the request window.
- **Tab mark.** Every tab FAI holds sits in **one** grey tab group per normal browser window, made by the extension (`chrome.tabs.group`, `chrome.tabGroups.update`): armed tabs waiting for Use or Act (opened with **Open <host>**), the session's tab (also one approved with **Approve this tab** or invited from the popup), Act's extra task tabs and the tabs of FAI chats. The first FAI tab in a window makes the group; every later one joins it by its id. Its title shows the most urgent state of FAI's tabs in it: `FAI ?` while any of them waits for you (an armed tab, an action approval or the request's ask for more), else `FAI ⏸` while one is paused, else `FAI`; it is recomputed on every join, leave and status change. The extension finds a window's group only by the id it recorded for that window (`chrome.storage.session.faiGroups`), never by its title: a group you made, even one titled `FAI`, is never used, and a recorded group you rename is forgotten (the next FAI tab there gets a new one). A tab already in a group you made stays there and gets no mark. A tab leaves the group when FAI is done with it (its arm ends, its session stops, the daemon ends or supersedes the lease, or a new session takes over); only that tab is ungrouped, never one FAI still holds, and the group with its other tabs stays. The browser removes the group with its last tab. A tab you drag out of the group stays out. A tab in another window gets that window's FAI group; FAI does not move tabs between windows to gather them, except that an Act task tab a page opened in another normal window is moved next to its request's first tab. A restarted worker ungroups the tabs of the session it lost (`chrome.storage.session.markedTab`; no session survives a restart) and keeps armed tabs grouped (they survive in `armedTabs`), with the group record, so no second group is made. All group changes run one at a time. The toolbar badge shows `…` (waiting for an invited agent to join), `ON` (active after a join, or an ordinary approval) or `Ⅱ` (paused) only on the session's tab (per-tab badge text, visible while it is the selected tab), cleared when the session ends; the pending `?` and a paused request without a session show on every tab. Nothing is injected into the page and its title is never changed (run expectations read titles; screenshots are evidence). Popup-type windows have no tab strip, which is one reason the opened tab gets a normal window. The `tabGroups` permission this needs shows the install warning "View and manage your tab groups"; `chrome.tabs.group` and `ungroup` need no `tabs` permission.

### Firefox

`npm run build:firefox` ([scripts/build-firefox.mjs](../scripts/build-firefox.mjs)) copies `extension/` unchanged to `dist/firefox/` (`--out <dir>` for another place) and writes a Firefox manifest; the Chromium extension is never modified and loads nothing Firefox-specific. The manifest differences: `background.scripts` (an event page: `compat.js`, `psl-data.js`, `frames.js`, `background.js`) instead of the service worker; `browser_specific_settings.gecko` with `id: "fai-browser@jedbjorn.github.io"` (the AMO-signed ID; `--gecko-id fai-browser@local` builds the old dev ID; the native host's `allowed_extensions` take both), `update_url` (the latest GitHub Release's `updates.json`; signed-ID builds only), `strict_min_version: "140.0"` (the oldest supported ESR; `tabGroups` needs 139) and `data_collection_permissions: {required: ["none"]}`; `permissions` `activeTab`, `tabs`, `scripting`, `storage`, `alarms`, `tabGroups`, `nativeMessaging` and `clipboardWrite` (the Chromium list less `offscreen` and `sidePanel`); no `key`, `minimum_chrome_version` or `offscreen` permission; `content_security_policy.extension_pages` `script-src 'self'; object-src 'none'`, without Firefox's MV3 default `upgrade-insecure-requests`, which rewrote the worker's `ws://127.0.0.1` WebSocket to `wss://` and left only the long-poll; no `host_permissions` (a Firefox match pattern with a port matches nothing, and neither the WebSocket nor the CORS-answered long-poll needs one); `optional_host_permissions` `https://*/*`, `http://*/*` and `<all_urls>`. `tabs` is for the tab beside the chat panel ([The page beside the chat](#the-page-beside-the-chat)); it also lets a paused task name the origin its tab left to (`leftOrigin`, `childOrigin`). `npm run lint:firefox` runs `web-ext lint` on the build: 0 errors, and the only warnings are `offscreen.hasDocument` and `offscreen.createDocument`, which compat.js provides.

**compat.js** ([extension/compat.js](../extension/compat.js)) loads first in the Firefox event page and only fills in what is missing, so the rest of the extension keeps calling `chrome.*` (Firefox's `chrome` namespace returns promises in MV3):

- `chrome.offscreen`: Firefox's background is a page with a DOM, so the offscreen document is a hidden `<iframe src="offscreen.html">` in it. The same `offscreen.js` runs there and answers the same `annotate` message, so screenshot drawing, action-id tags and [secret boxes](#secret-redaction) are one code path in both browsers.
- Exact-origin keeper. Chrome keeps `activeTab` until the tab leaves its origin; Firefox drops it at any navigation, after which the worker could neither read the tab's URL nor run `page.js`, and paused the lease (`origin_changed`). In the Firefox build an explicit **Use** or **Act** click in the popup or request modal asks, inside that click, for the request's exact origins as host permissions (`https://host/*`, port dropped; domain roots keep their own prompt). Firefox shows its permission prompt once per new site. The keeper records each pattern Firefox reports added after such a click (`chrome.storage.local.compatGrantedOrigins`) and removes it once no pending, active or paused request in `chrome.storage.session.requests` needs it; a site the user allowed by hand is never recorded, so never removed. An Act or direct-open approval requires this site access; declining it grants no session. In a disposable Firefox 162.0.1/Xvfb check, the prompt appeared in front of the still-open toolbar popup and Allow was reachable. If a browser build places the popup over Allow, close the popup and choose Allow. An **Invite an agent to this tab** click remains held across popup closure until its original deadline; Allow can complete it without reopening or clicking again. Other FAI prompts for overlapping access cancel it first; an unobservable denial after closure simply expires.
For an ordinary request approval, reopen the popup and press Use again (the request window does not have this problem). Answer Firefox's prompt within 45 s: after that the attempt is given up and a late answer approves nothing ("This approval waited too long for the browser's site-access prompt and was given up: nothing was approved. Choose Use or Act again."). Opening the toolbar alone neither requests site access nor approves a task.
- Feature-detected as in Chrome: `tabGroups` (the tab mark; without it the badge and title remain), `action.getUserSettings` (the pin hint), `storage.local.setAccessLevel` (absent in Firefox, where `storage.local` is also readable by the add-on's own content scripts; `page.js` runs isolated from the page, so a page still cannot read it). The same in both: `storage.session`, `scripting.executeScript` with `func`/`args` (Firefox returns no `documentId`, so the injection retry targets the tab), `action.setPopup`/`onClicked`, `windows.create({type: 'popup'})`, `commands` (`_execute_action`, Ctrl+Shift+Y), `alarms`, `runtime.sendNativeMessage`.

`chrome.tabs.group` names the tab's own window (`createProperties.windowId`): Firefox otherwise moved the tab into the last focused window, the prompt popup, and closing the prompt then closed the leased tab. Chrome already grouped the tab in its own window.

**Screenshots.** Firefox's `captureVisibleTab` needs `activeTab` or `<all_urls>`; a host permission for the site is not enough (`Missing activeTab permission`). The approval click grants `activeTab`, so the first page captures; after the first navigation an observe or act returns no image (never a wrong one) unless the user chose **Allow on all sites** (Advanced, or the setup card), which requests `<all_urls>` once, or turned on **Access your data for all websites** (about:addons, FAI Browser, Permissions). With it the exact-origin prompts after a navigation disappear too. The add-on requests it only on that click.

**The service side.** Firefox gives every install a random origin, `moz-extension://<UUID>`, so the hub accepts any such origin (exact lower-case UUID syntax) besides the pinned `chrome-extension://` one, and echoes it in `Access-Control-Allow-Origin`. A web page can never send that origin; the pairing secret, which only the native host (started by Firefox for the FAI add-on IDs alone, with `[manifest path, add-on ID]` as its arguments) or the user hands out, remains the authentication.

**Event page lifetime.** The session lives in the background page's memory, as in Chrome's worker. In the headless smoke an approved session survived 70 s idle (Firefox's idle timeout is 30 s) with the WebSocket open; if Firefox ever unloads the page, the hello with `session: null` pauses the lease and the user approves again, as after a Chrome worker restart.

**Launcher confirmation.** The launcher snapshots connected IDs and reads persisted service IDs from `browsers.json` before starting Firefox. A saved FAI profile ID is authoritative until the profile is recreated. Without one, a single previously unknown Firefox ID is learned after remaining connected as the only candidate for a two-second settle window, within the 30-second timeout. Known everyday browsers are excluded. A disconnect resets settling; a second candidate seen before confirmation leaves the outcome ambiguous and nothing is saved. The saved-ID path confirms its reconnect immediately. Status `connectionId` changes on transport reconnects, including within disconnect grace, so reopening the saved profile need not wait for the grace period. Another connected Firefox alone does not count; the message gives the pairing remedy. Unreadable browser history prevents learning an id.

**Install options.** `fai-browser launch` sets up official Firefox with a separate FAI profile and the signed add-on, and `npm run setup` offers it ([docs/guide/install.md](guide/install.md): detection, the Mozilla download and its checks, the profile's `user.js`, add-on placement, `uninstall-launcher`). A temporary add-on (about:debugging) is gone after a Firefox restart. Unsigned add-ons install permanently only in Developer Edition, Nightly, ESR and unbranded builds with `xpinstall.signatures.required = false`; any Firefox installs one you signed as an unlisted add-on on AMO (`npx web-ext sign --channel unlisted` with your own API key). `npm run dev:firefox` is the source-development loop: it builds `dist/firefox`, watches `extension/` recursively, rebuilds with a 250 ms debounce (`--debounce <ms>`), and leaves web-ext's automatic reload enabled. It uses `profiles/fai-firefox-dev` unless `--profile <dir>` is given, and selects Firefox with `--firefox <path>` or `FIREFOX_PATH`. web-ext runs with `--keep-profile-changes` and `--profile-create-if-missing`, so profile changes and sign-ins persist and no temporary-add-on loading step is needed. With a `.parentlock` or `parent.lock`, the command checks for Firefox processes before building or launching and refuses if one uses or could use the selected profile, or if the process state cannot be checked; it never removes the lock or writes the profile's preferences itself. An explicit different absolute profile does not block it, and a stale lock is left for Firefox to handle on startup. Snap and Flatpak Firefox run sandboxed and cannot start the native host: pair by hand.

**No automation traces** (below Test site; there the [dev hook](#dev-logs-and-javascript-dialogs) runs in the page's world). The Firefox path adds nothing a site can see beyond the Chromium one: `page.js` runs as an isolated content script injected with `scripting.executeScript` (no DOM nodes, no page-world globals; the tab group and badge are browser UI), the offscreen frame lives in the add-on's own background page, and the user's Firefox runs with no remote protocol (`navigator.webdriver` stays false). Marionette and `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS` are used only by `npm run smoke:firefox`, on a throwaway profile under a temporary `HOME`. The separate `dev:firefox` loop does use web-ext's development remote control for loading and reloading; use a normally started browser for detection measurements.

**The smoke.** `npm run smoke:firefox` ([scripts/firefox-smoke.mjs](../scripts/firefox-smoke.mjs); Marionette through [scripts/marionette.mjs](../scripts/marionette.mjs), no geckodriver) builds the add-on, starts its own FAI service on a free port with a temporary `FAI_HOME`, writes the native host manifest under a temporary `HOME` (XDG layout), starts headless Firefox on a temporary profile and installs the add-on as a temporary add-on. It checks: pairing through native messaging, then the WebSocket; an agent request opens its page in a new tab and arms it; Firefox's own toolbar-button path (`triggerAction`) grants `activeTab`, an explicit **Act** click in the request window approves it, and the exact-origin prompt is allowed through its doorhanger; observe, an annotated screenshot, one `act` and its effect; a same-origin navigation keeps the session; no screenshot without the all-sites opt-in; with it, a screenshot of a page of fake keys with every secret boxed (`redactions` in the trace). It also runs the local detection fixture through normal observe/act calls and prints a capability matrix: event-sequence flags, exactly-once action effects, page-world globals, DOM mutations, untrusted events, user activation and `navigator.webdriver`. Marionette makes the last value `true` in this throwaway harness; the matrix reports that separately instead of treating it as an extension signal. On a small machine run it capped: `systemd-run --user --scope -p MemoryMax=2500M timeout 300 npm run smoke:firefox`.

**Detection in a dedicated profile.** This is separate from `npm run dev:firefox`: web-ext uses a development remote-control session to load and reload the add-on, so that browser is not valid for the no-remote-protocol measurement. Stop the development loop, build with `npm run build:firefox`, and start the dedicated development/test profile normally without Marionette or another remote protocol. Load `dist/firefox/manifest.json` from `about:debugging#/runtime/this-firefox` (or install the signed add-on), and pair it as above. Then run `npm run detect:firefox` ([scripts/manual-firefox-detection.mjs](../scripts/manual-firefox-detection.mjs)). It serves the static detector and its versioned native Firefox JSON baseline on loopback, opens that page, waits for the user's interactive approval, drives the same shared matrix as the headless smoke and reads the fixture's loopback-posted report. A pass requires `navigator.webdriver: false`, the unchanged compatibility flags and action effects, no FAI page-world globals or DOM mutations, a loaded native baseline and no unregistered strict verdict. Registered native differences remain visible as `known_gaps` with executable FINDING todos; a pass does not mean native parity. Content-script events remain `isTrusted: false` and user activation remains false; the runner reports those inherent limits rather than trying to hide them. No model, credential, testing mode, third-party site or remote debugging protocol is used.

## Check the real toolbar permission

The headless smoke uses a test manifest that grants `<all_urls>`. To exercise the shipped `activeTab` path, load the unmodified `extension/`, pair it (`npm run setup`) and run `npm run manual-smoke` (pinned ID). It serves a local fixture, asks your FAI service for a Use (read-only) task on it (the page opens by itself), waits up to three minutes for your Use approval there, then observes, clicks **About project** through `act` with an expectation, checks the landing page again on its own, prints the screenshot and trace paths and releases the request. Exit 0 on PASS, 1 on FAIL.
