# Getting started

This guide takes you from nothing to an agent reading a page in a tab you approved. About five minutes. The exhaustive
manual is [REFERENCE.md](../REFERENCE.md#one-time-setup).

## What you need

- Node 22 or newer.
- Firefox 140+ (ESR or newer; the launcher can download it from Mozilla). Chrome, Brave, Edge and the other Chromium browsers are not supported from v0.12.0.
- Linux or macOS. On Windows (Firefox only), one PowerShell command installs everything, Node.js included: see
  [install.md](install.md#windows).
- git, to get the code (on macOS the [installer](../REFERENCE.md#bootstrap-installers) installs git and Node for you).
- A coding agent that speaks MCP: Claude Code, Codex, OpenCode or pi (any MCP client works through the stdio server).

No account and no API key: by default **your agent drives** and FAI makes no provider calls.

## 1. Install

[install.md](install.md) covers every way in detail: **Download FAI Browser** (official Firefox with a separate FAI
profile, the signed add-on preinstalled and paired), and **Add to your Firefox**.

```sh
git clone https://github.com/jedbjorn/fai-browser
cd fai-browser
npm run setup
```

**macOS without git or Node yet?** Use the installer instead: it checks for both, installs what is missing only after
you say yes, clones the latest release into `~/fai-browser` and runs `npm run setup` for you. Download it from a
release tag, read it, then run it:

```sh
curl -fsSLo install-fai.sh https://raw.githubusercontent.com/jedbjorn/fai-browser/<tag>/scripts/install.sh
less install-fai.sh && sh install-fai.sh
```

`<tag>` is the newest release on the [Releases page](https://github.com/jedbjorn/fai-browser/releases) (the installer
ships from the first release after 0.8.0). Add `--check` to see what it would do without changing anything. On Linux it
installs no git or Node (it prints the package command); with both present it clones and runs setup there too. Where
each tool comes from: [REFERENCE: Bootstrap installers](../REFERENCE.md#bootstrap-installers).
Those git and Node install steps (the Command Line Tools dialog, `brew install node`, the `.pkg`) have not been
exercised in CI yet: the CI runners already have both.

`npm run setup` is run by you, once:

- creates a pairing secret in your settings directory, mode 0600. You never see or copy it.
- installs the **native messaging host** for every browser it finds, so the extension can pair by itself.
- starts the local service (the "daemon") on `127.0.0.1:4318`.
- asks whether to register FAI Browser with each coding agent on your `PATH` (Claude Code, Codex, OpenCode, pi), or a detected Windows desktop app. [Windows setup and manual steps](install.md#windows) cover Claude's Code tab, ChatGPT's Codex CLI requirement, and OpenCode's existing JSONC config.
- ends with **Set up the FAI Browser profile for Firefox? [Y/n]** when Firefox is installed (otherwise it prints
  `node src/cli.js launch`, which can download Firefox from Mozilla). Say yes and skip step 2.

Never paste the pairing secret or any key into a chat with an agent, and do not let an agent run setup for you.

**Where things live.** Outside the checkout. On Linux: settings in `~/.config/fai-browser` (`.env.local`, `config.json`, the native
host launcher) and runtime state in `~/.local/state/fai-browser` (`client-token`, `daemon.json`, `daemon.lock`, `logs/`,
`artifacts/` with traces and screenshots, pruned automatically). On macOS both are in `~/Library/Application Support/fai-browser`.
Do not share or commit anything from these directories (`FAI_HOME` puts everything in one directory instead).

## 2. Load the extension

**FAI Browser (Firefox).** Nothing to load: the launcher installed the signed add-on in the FAI profile and opened it with a
welcome page. Open it again from your applications menu ("FAI Browser", Linux) or with `node src/cli.js launch`.

**Your own Firefox.** Install the signed `fai-browser-firefox-<version>.xpi` from the GitHub Releases
([install.md](install.md#2-add-to-your-firefox)).

The FAI Browser button is on the toolbar from the start. It holds the popup's controls and invites, and is one way to approve agent requests.

The extension should now say it is paired. If not, click **Pair with the FAI service** in the popup, or see
[troubleshooting](troubleshooting.md).

## 3. Restart your agent

Restart Claude Code, Codex, OpenCode or pi (or run `/reload` in pi) so it loads the `fai-browser` MCP server and the skill. For desktop apps, use Claude's **Code tab**, Codex in ChatGPT, or OpenCode Desktop 1.19+ (including 2.x); ordinary Claude/ChatGPT chat is excluded. Check the popup's wake-reason sentence and run `fai_browser_status` once early in Codex or OpenCode. [Wake support and limits](../REFERENCE.md#invites-and-wakes). To register one later:

```sh
node src/cli.js install --host claude     # or codex, opencode, pi; from the FAI checkout: all projects
```

From the FAI package folder all four hosts, including pi, default to user scope; Claude Code registration runs automatically.
Elsewhere the default is project scope. Use `--scope user` for all projects or `--scope project` for a local
registration. The command prints where the tools will be visible. Restart your agent after registering.

Pi needs `@earendil-works/pi-coding-agent` 1.2.0+ (verified with 1.4.0). `install --host pi --scope user` loads
FAI everywhere from `$PI_CODING_AGENT_DIR/extensions/` (default `~/.pi/agent/extensions/`); project scope needs a trusted
project. Remove a separate `mcp.json` `fai-browser` entry if it overrides the extension. Automatic pi wakes work on
Linux and macOS; Windows keeps the copy line. [Details](../REFERENCE.md#coding-agents-mcp-and-skill).

## 4. First task

Serve something harmless locally, or use any public page:

```sh
cd fixtures && python3 -m http.server 8080
```

Ask your agent: *"Use FAI Browser to open http://127.0.0.1:8080/ and tell me what the page says."*

What happens:

1. The agent calls `fai_browser_open` with the origin, a reason and the lowest level that works (Use for a plain look).
2. The page opens in a new task tab in your existing browser window, with a request modal next to it. The modal names
   the requested level and, for several sites, lists them all and says the agent may move between them. The matching
   **Use** or **Act** button says **asked for** without being focused or selected. Choose **Use** for reading and
   navigation in one task tab, or **Act** for actions and multiple task tabs; allow the browser's site access if it asks.
   You can also approve with these buttons in the FAI Browser popup on that tab. Testing needs its explicit test-only checkbox.
3. The agent receives the page: a digest, the actions you allowed, a revision.
4. It answers, or acts (`fai_browser_act`) and gets the next page.

Pause or stop at any time from the top of the popup; the tab sits in the window's one `FAI` tab group while the agent has it. After you
approve or resume, a Claude Code, Codex, OpenCode or pi session that FAI can wake continues by itself (see
[troubleshooting](troubleshooting.md) for the versions); otherwise tell the agent to continue.

In your terminal agent you can say “look at my current tab”. FAI opens its request window with the site, page title
and asking agent. Choose **Use** or **Act** to share that existing tab. No preliminary status call or invite code is
needed; an unknown MCP host can use this too. FAI uses the browser it was last used in, and private/internal pages
cannot be offered. Nothing about the tab reaches the agent before your click.

You can also start from a page you already have open: the popup's **Invite an agent to this tab** hands that tab to a
running agent session at the level you choose ([REFERENCE: Invites and wakes](../REFERENCE.md#invites-and-wakes)).

## Levels in one minute

| You click | API | The agent may |
|---|---|---|
| **Use** | `read-only` | follow same-site links, scroll, wait, in one task tab |
| **Act** | `full` | also click buttons, pick options, fill the values you supplied, search, filter, and save, send, submit, delete, accept cookies, in up to eight task tabs |
| **Test site** | `testing` | Act, plus sign-in and checkout; only for test origins you listed |

At Act, a Send, Submit, Save or Delete click runs without asking again. Purchases, credential actions ("show API key"),
uploads and a committing Enter still ask you: [approvals.md](approvals.md). The full table of what each level allows,
asks or refuses is [Guardrails by level](safety-model.md#guardrails-by-level).

## Without a browser or key

```sh
node --test test/secrets.test.js   # a fast, browserless test file; the full suite is in CONTRIBUTING.md
node examples/fake-demo.js     # an in-memory bridge; observe, then act; prints a result
```

## Next

- [MCP tools](mcp-tools.md): what your agent can call.
- [The chat panel](chat.md): talk to your agent beside the page, or start one from the browser.
- [Secret redaction](secret-redaction.md) and [approvals](approvals.md): what is hidden and what asks.
- [Troubleshooting](troubleshooting.md).
