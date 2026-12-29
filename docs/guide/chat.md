# The chat panel

Click the **FAI Browser** button on the toolbar, then **Chat**. A panel opens beside the page, in Firefox's sidebar
(**FAI Chat**). It works on Windows, macOS and Linux. Type to an agent there instead of switching to
its terminal or app, and follow what it does in the tab next to it.

The menu (the button at the top left of the panel) lists:

- **New chat**: start an agent from the browser (a FAI chat, below).
- **Chats**: your FAI chats, most recently active first. Open one to read it and carry on.
- **Open agents**: Claude Code, Codex or OpenCode sessions you already run, once they have used FAI.
- **Settings**: the default provider, a model per provider, and Appearance (System, Light, Dark).

A compact strip stays above the conversation. It names the page beside the panel and whether it is shared. A
waiting request offers **Use**, **Act** (the asked level is marked) and **Deny**. A working task offers **Pause** and
**Stop**; a paused task names the reason and offers **Resume** at its held level and **Stop**. Purchases and credential
approvals use **Approve once** and **Deny**, with the same single-use rules as the approval window. Requests for another
tab or browser show their location without controls. Site access is requested directly from the sidebar click.
When the worker reports saved files, the latest name and size appear briefly. **Files** lists the five newest.
Keyboard users can Tab to the strip; changes are announced without moving focus from the message field. The agent
observes and screenshots only the page beside it, never this panel or its controls.

The conversation shows messages only: what you typed and what the agent wrote, once it has written it. No tool calls, no
thinking, no formatting: text as plain text, links not clickable. **Browsing…** under the last message means the agent
is working. A message is at most 4,000 characters.

## Talk to an agent you already run

Under **Open agents**, enter a task, choose **Page: Use** or **Page: Act** and click **Invite** to share the current
tab with that exact session. **Page: Off** is the initial choice. The list and the top strip keep **Queued → Sent →
Joined** visible; if it does not join, copy the offered invite line into that agent. A delivered wake means Sent,
not Joined. The selected agent's composer offers the same Page choice; Off sends an ordinary message.

Pick an agent's name under **Open agents** to read its conversation. Reopening restores your last conversation.
Without one, the panel opens on the agent holding a task tab in this window, otherwise on a new chat. The agent's conversation appears as its program writes it, and what you send goes to it on the same channel FAI uses
to wake it ([Invites and wakes](../REFERENCE.md#invites-and-wakes)):

| Agent | Needs |
|---|---|
| Claude Code (CLI, or the desktop app's Code tab) | Messaging enabled, FAI started by Claude itself |
| Codex (CLI, or Codex in the ChatGPT app) | The standalone `codex` command line, and one FAI command in that session first |
| OpenCode 1.19+ and 2.x (the CLI; OpenCode Desktop on Windows cannot run a turn) | FAI's plugin (setup installs it), and one FAI command in that session first |

Your message shows **Sending…**, then **Sent**, or **Not delivered** with the reason and a **Retry** button. You can
send while the agent is working: Codex and OpenCode take it as the next turn, and Claude Code's own settings decide
what it does with a message while busy. If the panel says
`Can't read this conversation (…)`, FAI could not find or read that program's conversation (a newer version may store
it differently); your messages still reach the agent. The panel remembers the selected conversation and its scroll position; the agent's program keeps its transcript. Details:
[Open agents](../REFERENCE.md#open-agents).

## Start a FAI chat

Open the panel and type. If a coding program is installed and signed in on this computer (Codex, Claude Code or
OpenCode 2 or later; [install guide](install.md#fai-chats)), it answers there and works in the browser only through FAI. It has no
shell, cannot write files, and reads only the files you attach. Codex is the one exception: a few of its built-in tools
cannot be switched off, and on Windows its image viewer can read any image your user account can read
([Tools and files](../REFERENCE.md#tools-and-files)).

- **The page beside the chat.** Beside Send, choose **Page: Use** or **Page: Act** to share this page with this chat
  as you send. Firefox asks for site access there if needed. The choice starts at **Page: Off** and returns to Off
  after every send; Off makes no new grant. An existing grant lasts until you stop or release the task. The agent can
  still ask for a page later; answer in the top strip or the existing request window.
- **Provider and model.** A new chat uses your default provider, or the first available of Codex, Claude and OpenCode;
  pick another before the first message. Each program uses its own default model unless you choose one in Settings,
  whose lists come from the programs themselves (or type a name). OpenCode always needs a model chosen. Changing the
  model in a chat's header applies from its next message. These settings are FAI's own and never change your coding
  app. Where the program lists effort levels for the selected model, a compact **Effort** choice appears beside it.
  Settings sets the default for new chats; the header changes this chat from its next message. **Program default**
  leaves thinking to the program. Unknown models or models without listed levels have no control. If a saved choice
  disappears, the panel says so and uses the program's default. OpenCode's effort choices are its reported model
  variants; FAI passes the chosen variant on fresh and resumed turns. Model discovery runs when you open Settings,
  never while sending a message.
- **Attach** files with the paperclip: up to 10 a message, 25 MB each. They are saved in the chat's folder and the
  agent is told where. FAI does not check the type; if the program cannot read it, the agent says so. Codex reads
  images only; Claude also reads PDF and text files; OpenCode reads images and text, and PDF only if its model does
  ([which formats](../REFERENCE.md#attachments)). OpenCode 2.6.3 limits each attached file to 10 MiB. Attached files go to the provider's service under your account.
  If OpenCode refuses a file, it keeps it in its own session and every later message in that chat would fail the same
  way: click **Start a new chat** under the failed turn (same provider and model, your message ready to send again,
  attachments not carried over).
- **Stop** ends a running turn. A turn also stops after 30 minutes. Up to three chats can run at once.
- **Come back later.** Reopening the panel restores the last conversation and its scroll position. Open another
  from **Chats** at any time: the agent continues the same conversation, also after a restart.
- **Delete** in the menu removes FAI's copy of the chat and its files from `FAI-Local-Chats`. The provider's program
  keeps its own copy of the conversation, which FAI does not remove.

When a provider cannot start a chat, the panel names one fix, such as `Claude is not signed in. Sign in to the Claude
command line once: run "claude auth login" in a terminal.` When the program itself fails a turn (a model it refuses,
a file it cannot read, a service error), the panel shows its own message under "<Provider> said:". The full list of
lines is in [FAI chats](../REFERENCE.md#providers-and-availability).

FAI chats require OpenCode 2 or later. OpenCode 1.x appears as unavailable with “OpenCode 2 or later is needed for
FAI chats.” OpenCode wakes and open-agent conversations still work on 1.19+ and 2.x. Each OpenCode chat turn uses
its own private server and only FAI's tools; your OpenCode background service is left alone. Its text appears as
OpenCode finishes each text block, while tools and reasoning stay hidden.
