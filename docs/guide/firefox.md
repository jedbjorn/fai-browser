# Firefox

FAI Browser supports **Firefox 140 ESR and newer** with the same extension code as Chromium. Details and the
engineering notes are in [REFERENCE.md: Firefox](../REFERENCE.md#firefox). Firefox for Android and Safari are not supported.

## Install

[install.md](install.md) has both ways: **Download FAI Browser** (`npm run setup`, or `node src/cli.js launch`: official
Firefox with a separate FAI profile and the signed add-on, paired) and **Add to your Firefox** (the signed `.xpi` from the
GitHub Releases). Both use the add-on Mozilla signed (unlisted, ID `fai-browser@jedbjorn.github.io`), which updates
itself.

## Development builds

```sh
npm run setup              # once: installs the pairing helper for Firefox too
npm run dev:firefox        # builds dist/firefox, watches extension/, rebuilds and reloads
```

The development command uses `profiles/fai-firefox-dev` by default. It passes web-ext `--keep-profile-changes` and
`--profile-create-if-missing`, so this dedicated profile is used directly and retains its preferences and sign-ins across
restarts; there is no **Load Temporary Add-on** step. Use `npm run dev:firefox -- --profile /absolute/path/to/profile` for
another dedicated profile, `--firefox /path/to/firefox` to select the executable, or `--debounce 500` to change the default
250 ms rebuild debounce. Stop the loop with Ctrl+C.

Close every Firefox process using the selected profile before starting. With a `.parentlock` or `parent.lock`, the command
checks for running Firefox processes before building or launching and refuses if one uses or could use that profile (or if
the process check fails), leaving the profile, lock and preferences untouched. Close that Firefox instance or choose another
profile. Firefox instances with a different absolute `--profile` path do not block it. A stale lock is left for Firefox to
handle on startup; you do not need to remove it.

For a manual build instead, `npm run build:firefox` writes `dist/firefox/`; choose its `manifest.json` from
`about:debugging#/runtime/this-firefox`, **Load Temporary Add-on**. Release Firefox installs only signed add-ons; Developer
Edition, Nightly, ESR and unbranded builds also take an unsigned one with `xpinstall.signatures.required` set to `false`.

**Detection stays separate.** web-ext remote-controls its development browser to reload the add-on, so that session is not
valid for the no-remote-protocol measurement. Stop the development loop, start the profile normally without Marionette or
another remote protocol, then run `npm run detect:firefox` as described in [REFERENCE.md](../REFERENCE.md#firefox).
The matrix covers hover, named keys, points, same-origin frames, open shadow roots and cancelled edits as well as
ordinary controls. It compares with [native Firefox traces](../../fixtures/detection/README.md), reports synthetic trust
and activation limits separately, and lists remaining differences as FINDING todos. A green run can still contain
known gaps. The descriptor scan includes non-enumerable Test-site markers without calling property getters.

Release builds: `npm run package` (the reproducible zip), `npm run sign:firefox` (Mozilla's unlisted signature, with the
maintainer's AMO API key) and the `Release` workflow on a version tag, which also publishes `updates.json` and `SHA256SUMS`.

## Permissions and the gaps

- **Access browser tabs** (`tabs`, from 0.12.0): Firefox shows this warning when you add FAI Browser. It lets the add-on
  read the address of the tab beside the chat panel, so a chat you start there is invited to that tab. The agent learns
  nothing about the tab (address, title or page) until you click **Use** or **Act**. After you approve a task, it also
  lets the add-on tell the agent which site (only the site, never the page address) its tab went to when the task
  pauses because the tab left the sites you approved. If you already have FAI Browser,
  Firefox asks you to accept the new permission when it updates to 0.12.0 (from its menu button); until you do, the
  previous version keeps running.
- Firefox drops `activeTab` at a tab's **first navigation**. So the approval click also asks Firefox for the request's exact origins
  (one Firefox prompt per new site); the add-on removes each grant it caused when the request ends. Declining keeps the approval, but the session pauses at the first navigation.
- Firefox host permissions take **no port**: approving `http://127.0.0.1:8080` grants `http://127.0.0.1` on every port.
- **Screenshots:** Firefox's `captureVisibleTab` needs `activeTab` or all-sites access. After the first navigation there is **no
  screenshot** unless you turn on **Access your data for all websites** (`about:addons`, FAI Browser, Permissions). The add-on
  never asks for it. Page text, actions and the Approve gate work either way, and redaction boxes still apply to the screenshots that are taken.
- The pairing, approval windows, tab group mark, secret handles and `copy_secret` (through the background page's clipboard)
  work as on Chromium.

## Pairing

`npm run setup` and `node src/cli.js launch` write the host manifest to `~/.mozilla/native-messaging-hosts/` (Linux), which current
Firefox reads for every profile, including the FAI profile, or `~/Library/Application Support/Mozilla/NativeMessagingHosts/`
(macOS). It allows only the add-on IDs `fai-browser@jedbjorn.github.io` (signed) and `fai-browser@local` (older dev builds). **Snap and Flatpak Firefox are sandboxed and cannot start the native host**: pair by hand with
`node src/cli.js pair` and paste the secret in the popup under Advanced, Connection.

## Testing

`npm run smoke:launcher` runs `fai-browser launch` against headless Firefox in a temporary HOME: the profile's `user.js`, the
add-on placement (`--xpi <signed.xpi>`: installed from the profile and active without a temporary load; without it, an
unsigned build must be refused), pairing through the native host and the welcome page. `npm run smoke:firefox` starts headless Firefox on a throwaway profile through Marionette and runs a set of checks: pairing, request
and approval, observe, an annotated screenshot, an act, navigation, the screenshot gap and the all-sites opt-in, and redaction
boxes on a page of fake keys. `npm run lint:firefox` runs `web-ext lint` (0 errors). On a small machine run them
[memory-capped](../../CONTRIBUTING.md#running-the-tests).

CI and Release share a required job in [firefox.yml](../../.github/workflows/firefox.yml): Mozilla Firefox 162.0.1
from a pinned archive with a pinned SHA-512, the smoke, then the real-Firefox approval and panel tests. All run
headlessly on temporary homes and profiles. `FAI_REQUIRE_FIREFOX=1` makes a missing binary fail those tests; locally,
`FIREFOX_PATH` selects your installed full Firefox binary. Release signing waits for this job to succeed.

Outside the identified silent FAI profile, when a site's Print button opens Firefox printing, the agent receives `print_dialog` straight away. You can save a
PDF from that dialog or close it, then let the agent observe again. Printing is not a download receipt. Firefox
also prevents the page reader from accessing its PDF viewer. An unreadable `.pdf` address is described as a likely
PDF, with `pdf_type_unconfirmed`; an extensionless PDF cannot yet be identified through that viewer.

Outside the identified FAI profile, at Act the offered **Save this page as PDF** action opens Firefox's system save dialog once. Choose the filename and
folder there. FAI reports confirmation and shows a save in the toolbar task card, but Firefox returns no path or
size, so the agent cannot read the result by a receipt path. If the dialog is still open when the act budget ends,
finish or cancel it and let the agent observe again. FAI will record completion without opening another dialog.
Use cannot run this action; ask for Act. The action is absent in a browser without `tabs.saveAsPDF`.

In the FAI profile, **Print saves a PDF to Downloads/FAI Browser instead of opening the print dialog**. This applies
to the page's Print button and to your own Print command. Pass `launch --no-silent-print` to keep the dialog; the
setting persists and applies when that profile next starts. Pass `--silent-print` to enable it again. A new or
recreated profile keeps the dialog until its paired browser id has been recorded and the profile is launched again. FAI supplies the spool path and Save-to-PDF printer
together. Pages cannot choose the destination. If Downloads is unavailable, the fallback is `<FAI_HOME>/downloads`.
Files printed by a page or the user appear as **Page saved** in the toolbar, without an agent receipt or path.

To allow export receipts, click **Download receipts: Allow** in the toolbar popup's Advanced section. A refusal
does not affect Act approval. FAI asks automatically only on a toolbar Act click that already has site access, and never
automatically asks again after refusal. Without this permission Firefox can still download; FAI cannot confirm it.
