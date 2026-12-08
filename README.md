<img src="public/agentdeck-icon.png" alt="Agentdeck icon" width="72" height="72">

# agentdeck

A small web page for driving coding-agent conversations (Claude Code, Codex,
opencode and Gemini) on this machine from any other device on your Tailscale network.

Your agents, your code, and the conversation history all stay on the host
machine — other laptops or phones just open a web page. Every device sees the
same live conversation, including streaming replies and permission prompts,
so you can start something on one laptop and approve or continue it from
another.

Conversations are each agent's own native sessions — Claude Code's in
`~/.claude/projects`, Codex's in `~/.codex`, opencode's in its own store,
Gemini's in Antigravity CLI's `~/.gemini/antigravity-cli` — so anything
started in a terminal or desktop app shows up here too, and anything started
here can be resumed there (`claude --resume`, the Codex app or
`codex resume`, the session list in opencode, or
`agy --conversation <id>`).

![A conversation open in agentdeck, showing the sidebar with tagged conversations and a reply with tool calls and an inline image](docs/images/screenshot.png)

## Quick start

```bash
npm install
npm start
```

Requires Node 18+, and Claude Code logged in on the host — agentdeck uses
that login. Codex, opencode and Gemini are optional: each one installed on
the host shows up as another agent, using its own login. Gemini runs through
Google's Antigravity CLI (`agy`), which a free Google account can use; sign
in once by running `agy` in a terminal on the host. (Gemini CLI no longer
accepts personal Google accounts.)

By default agentdeck listens on this machine's Tailscale IP, port 7878, so
only devices on your tailnet can reach it. On startup it prints the one
address to open on every device — its MagicDNS name,
`http://<machine-name>.<tailnet>.ts.net:7878`. Always include the `http://`
prefix. A bare IP, the short name, or `http://localhost:7878` on the host all
work too and send the page to that one name, because a browser approved under
one name would otherwise have to be approved again under the next (see
[Security](#security)).

The first time you open it, the page shows a code and waits for approval.
Run `npm run approve` in this folder on the host and type that code to let
the browser in.
After that, a new device can be approved from one you already use (see
[Security](#security)).

Port, project roots, an optional password, and other settings are environment
variables — see [docs/REFERENCE.md](docs/REFERENCE.md#environment-variables).

## Security

Anyone who can use this page can run commands on the host through the
agents, so each browser has to be approved once. A new browser shows a
short code and waits. Every device that already uses agentdeck gets a prompt
asking for that code; typing it there lets the new browser in. The code is
only ever shown on the new browser, so nobody can get approved by a tap on a
prompt you didn't expect. For the very first device, run `npm run approve` on
the host and type the code there. Approvals are
kept on the host, so restarts don't sign anyone out, and the page always
opens under one host name so a browser's approval keeps working. **Devices**, at the
bottom of the sidebar, lists them and removes any you no longer use. If a
`PASSWORD` is set, typing it also approves a browser.

agentdeck also refuses requests that a page from another site makes
through your browser, so a website you visit can't drive it. Keep it on a
private network like Tailscale all the same. See
[docs/REFERENCE.md](docs/REFERENCE.md#devices) for the details.

## Features

### Agents

The sidebar lists every agent's conversations for a project together, each
marked with its agent. When more than one agent is installed, a picker
chooses the agent for a new conversation; an existing conversation always
continues with the agent it started with. The mode, model and effort menus
adapt to show what the selected agent offers — see
[docs/REFERENCE.md](docs/REFERENCE.md#agent-modes) for what each agent's
modes mean. The **Usage** button in the header shows the plan limits of
whichever agent's login is active. A tick on each bar marks the expected
usage, meaning where you'd be by now if you spread the limit evenly over its
window, so you can see whether you're ahead of or behind that pace. The bar
turns amber when you're more than 10 points ahead. When a weekly limit of any
agent resets within a day with at least 40% of it unused, a banner says so,
so you can spend it before it's gone; dismiss it and it stays away until
that window resets.

### Skills

Type `/` at the start of a message to list the skills and slash commands
the chat's agent has in this project: your own, the project's, plugins'
and the agent's built-in ones. Keep typing to filter, pick one with the
arrow keys and Enter (or Tab, or a click), add any arguments and send.
Typing `/name` yourself works the same as picking it. See
[docs/REFERENCE.md](docs/REFERENCE.md#skills) for how each agent runs them.

### Tags

Hover a conversation in the sidebar and click the tag button to add or
remove tags (up to 10, 30 characters each). Each change is saved as soon as
you make it. Tags you've used become **quick tags** you can toggle with one
click. The **Tags** section at the top of the
sidebar has a chip for every tag; click one to list that tag's
conversations from all workspaces. Tags live on the host and sync across every
device, but are never written into the agents' own transcripts.

### Stages

Each project chat in the sidebar says where it is: **Design**, **Building**,
**Testing**, **Shipped** or **Q&A**. Nobody sets it. It's read from what the
chat's turns actually did: editing code is Building, running tests or
taking screenshots without editing is Testing, a commit, push or PR after
the last edit is Shipped, and plan mode, a plan doc or talking through an
approach is Design. A chat that only asked questions is Q&A. Hover the word
to see what decided it. Chats in **Chat** have no stage. See
[docs/REFERENCE.md](docs/REFERENCE.md#stages).

### Images

Attach up to 10 images to a message — click ＋, paste, or drag files onto the
composer. Tap an attached image to mark it up before sending: draw, box an
area, add arrows and text labels, so the agent sees what you mean. Images the
agent shares back (screenshots, tool output,
generated images) appear inline too, loaded from the host so every device
sees them. Click any image to view it full size. Videos (MP4, MOV, WebM)
and audio (MP3, M4A, WAV, Ogg, FLAC) the agent links, names or returns from
a tool play inline, as does a file a reply plays on the host with a command
like `afplay take.wav` or `open demo.mp4`. See
[docs/REFERENCE.md](docs/REFERENCE.md#images) for how images and file-name
mentions are matched.

### Files

Drop any other file onto the composer (or pick it with ＋) and it's copied to
the host, and its path there is put into your message, so the agent can read
it. This works from any device, since a browser never tells the page where a
dropped file lives. See [docs/REFERENCE.md](docs/REFERENCE.md#files).

It works the other way too: an agent can attach files to its reply — a
report, an export, a generated document, an archive — and each shows as a
card with the file's name, type and size that downloads it to whichever
device you're on. Ask for a file on the host ("send me ~/Downloads/invoice.pdf")
and it arrives the same way.

### Reading documents

A Markdown or text document an agent writes, edits or attaches opens in a
reading panel beside the chat, like artifacts in the Claude app: **Open** on
the Write or Edit card, or on an attached file's card. Markdown is shown
formatted (with **Source** for the raw text), set for reading rather than
chatting. When the agent writes the open document again, the panel shows the
new version and marks it *Updated*. With several documents in the chat, a
picker switches between them, and links from one document to another open
in the panel too. On a wide screen it's a column of its own; on a phone or
a narrow window it slides over the chat. See
[docs/REFERENCE.md](docs/REFERENCE.md#reading-panel).

### Voice

Press the microphone in the composer and talk; the words land in the message
box as your browser recognises them, and you press Send when they read
right. This uses the browser's own speech recognition (Chrome and Safari;
Firefox has none) and needs the page open over HTTPS, since browsers keep
the microphone off plain `http://`. See
[docs/REFERENCE.md](docs/REFERENCE.md#voice-input) for the one-line
`tailscale serve` setup.

### Quoting

Select any text in the conversation and press the **Quote** button that
appears next to it (below the selection on a phone, clear of the phone's own
menu). To quote a whole reply, hover it and press the quote mark in the
margin by its last line. Quotes wait above the message box, each with a ×
to remove it (Backspace in an empty box removes the last one). They go out
ahead of what you type as Markdown blockquotes (`> …`), which every agent
reads as quoted text, and your message shows them as quotes. A whole reply
is quoted as its Markdown, so code and lists arrive intact.

### Turns

One conversation runs one turn at a time. Messages sent while the agent is
working — from any device — wait in a queue shown above the composer and run
in order as each turn finishes. A queued message can be sent now (stopping
the current turn so it runs next), edited (taken back into the message box),
or removed before it starts. **Stop** ends the current
turn and clears the queue, putting the queued messages back into the message
box of the device that pressed it. While a Claude Code turn runs, shells,
monitors and subagents it left running in the background are listed above the
composer under **In the background**, each with a **Stop** button. They live
in the agent's process, which stays open after the reply until they finish:
the chat shows "Waiting on background work…", the agent is told when each
one ends and replies again by itself (so a long build or render started in
the background gets checked and carried on), and a message sent meanwhile
goes straight in rather than waiting in the queue. **Stop** then ends the
turn and the tasks with it. After two hours of waiting, or if the agent
doesn't reply once the tasks are done, the turn ends; anything still running
is stopped, and the chat says so with a "Stopped when the turn ended" line.
Opening a Claude Code **Agent** card shows what that subagent did (its tool
calls, text and thinking) under **Subagent log**, refreshed while it runs. Permission
prompts (file edits, shell commands, plan approval, questions) appear on
every connected device, and whichever answers first wins. Avoid keeping the
same conversation open here and in a terminal, desktop app, opencode TUI or Antigravity CLI
at the same time — each keeps its own copy in memory and won't see the
other's messages.

### Context

A small ring beside the attach button shows how full the open chat's
context is: the share of the model's context window its last reply used,
amber from 70% and red from 90%. Click it to see the token counts instead
("156k / 1M"); hover for the exact numbers. It updates as the agent works.
Claude Code and Codex chats show it, opened from here or not. A Claude Code
chat shows only the token count until a turn with its model has finished in
agentdeck, because transcripts don't record the window's size; agentdeck
remembers it in `~/.agentdeck/context.json` from then on.

### Running chats in order

A new conversation can wait for another one to finish first, so two tasks
that would edit the same files run one after the other. Before sending its
first message, click **Run after…** in the composer and pick one of the
chats that are working (in any workspace). The message waits on the host,
the chat is listed with "Waits for …" in the sidebar, and it starts by
itself as soon as that chat stops working. A bar above the composer offers
**Start now** and **Cancel**; messages sent meanwhile wait with the first
one. Chats can wait in a chain, each for the one before. See
[docs/REFERENCE.md](docs/REFERENCE.md#running-chats-in-order).

### Usage limits

When a Claude Code or Gemini turn runs into a plan limit ("You've hit your
session limit · resets 3:30am"), the chat pauses and carries on by itself once the
limit resets, as the Claude app does. A bar above the composer says which
limit it hit and when the chat continues, with **Continue now** and
**Don't continue**; the sidebar marks the chat "Continues at 3:30 AM".
Messages sent meanwhile are queued and the first one goes in when the chat
continues; with none queued, the agent is told to continue where it left
off. The wait is kept on the host, so it survives a restart of agentdeck and
the machine sleeping through the reset. Turn it off with the switch in the
**Usage** panel. See
[docs/REFERENCE.md](docs/REFERENCE.md#usage-limits) for the details.

### Forks

Hover any message you sent and click the fork button beside it to branch the
conversation: the host copies it, through the end of that exchange, into a
new conversation of the same agent, which then opens. Forking from the last
message copies the whole conversation. A branch is one of the agent's own
sessions, so it resumes in a terminal too, and it starts with the model,
effort, mode and tags of the chat it came from. The fork button is hidden
while a turn is running, because the transcript is still being written.

### Moving a chat

A chat that ended up in the wrong workspace, or that started under `~/code`
and made a new repo there, can move. **Move…** next to the folder under the
chat's title opens a dialog: pick a workspace or type a folder, read what
goes where, and press Move. The chat keeps its history, tags and settings,
is listed under the new workspace, and its next message runs there. When a
turn makes a new folder under the project roots, a card offers to move the
chat to it; nothing moves until you confirm. Move is hidden while a turn is
running. How each agent does it is in
[docs/REFERENCE.md](docs/REFERENCE.md#moving-a-chat).

### Deleting a chat

**Delete…** next to the folder under the chat's title, or the bin on a
chat's row in the sidebar (on a computer, when you point at it), opens a
dialog that names the chat. Only its **Delete chat** button deletes it, and
**Keep it** is the default. The chat is removed from its agent's own
history too, not just hidden from agentdeck, so Claude Code, Codex, opencode
or Gemini won't list it either, and its tags go with it. It can't be undone.
A chat working in agentdeck is stopped first; one working in another app has
to be stopped there. A row for several agents asked at once has no bin:
delete each agent's chat from its own page. Details are in
[docs/REFERENCE.md](docs/REFERENCE.md#deleting-a-chat).

### Workspace index

Every new conversation, with any agent, starts knowing which projects are
on this machine: each folder under the project roots with its path, the
opening paragraph of its README, when it was last active and the titles of
its latest chats from all three agents. Ask about another repo by name and the
agent knows where to look, and agentdeck offers to add that repo to the
chat's folders (see [Folders](#folders)). Chat titles are often the start
of a chat's first message, so whatever you typed there goes to the provider
of every new chat. Set `WORKSPACE_INDEX=off` to turn it off — see
[docs/REFERENCE.md](docs/REFERENCE.md#workspace-index).

### Just ask

**Just ask** in the sidebar takes a task with no workspace picked. A quick
call to a cheap model (Sonnet, by default) reads the workspace index and
names the project the task is about; the page then opens a new chat there
and sends the task as typed, with the agent, model and mode the composer
shows. The chat starts with a line saying which project was picked and why.
When the guess is a weak one, it asks first. When no project fits a task
that is new work ("make a pomodoro timer app"), it offers to create a new
project for it in `~/code` (the first of `PROJECT_ROOTS`), with a folder
name filled in that you can change, and sends the task there. When no
project fits a question, it offers to ask it as a [chat](#chat) instead, or
leaves the task in the composer for you to place. See
[docs/REFERENCE.md](docs/REFERENCE.md#just-ask).

### Chat

**Chat**, first in the workspace list, is for conversations that aren't
about a project, as in the Claude app. A new conversation there starts in
**Chat** mode, which every agent offers: it answers in the chat, can search
the web and read files you drop into a message, and doesn't edit files or
run commands. Chats are the agent's own sessions in one folder of their own
(`~/.agentdeck/chat`), so they list, continue, fork, tag and resume in a
terminal like any other conversation, and show in **Stats**. The other
modes are there too, for when a chat should actually do something, and a
chat that turns into work can **Move…** to a project. Chat mode is only
offered in Chat; a project chat never starts in it. See
[docs/REFERENCE.md](docs/REFERENCE.md#chat) for what each agent does with
it.

Chats also remember across conversations. Tell one "remember that…" and
it keeps a note; every new chat, with any agent, starts knowing all the
notes, so what you told Claude, Gemini knows too. A reply that keeps a note
shows it as **Remembered**. **Memory** in the composer opens the notes to
edit or clear; they live in one file, `~/.agentdeck/chat/MEMORY.md`.
Project conversations don't use it.

**Private** in the composer makes the next chat private, with any agent,
and with several at once in [Compare](#several-agents-at-once): it starts
knowing nothing from earlier chats and keeps nothing from this one. It also
starts clean, without your global instructions (`~/.claude/CLAUDE.md`,
`~/.codex/AGENTS.md`), settings, plugins or connectors, so an agent answers
as it would for anyone. It isn't listed in the sidebar, and it is deleted
from the agent's own store when you leave it, for another conversation or
by closing the page (**End private chat** does it on the spot). See
[docs/REFERENCE.md](docs/REFERENCE.md#private-chats).

### Several agents at once

**Compare…** beside the agent picker asks several agents the same thing:
tick the agents, send one message, and each answers in its own
conversation, shown side by side (tabs on a phone). **Fast**, **Balanced**
or **Best** in the dialog picks a model of the same price class and effort
for each agent (Fast is Haiku 5.5 and GPT-6-Luna, Balanced is Sonnet 5.5,
GPT-6.1-Sol and Gemini 4 Argon), so no agent's top model is up against
another's cheapest. When a login doesn't offer the matching model, the tier
uses the closest one and the dialog says so: a Gemini login without Argon
gets Gemini 3.8 Flash in every tier. A model
changed by hand for an agent sticks for that tier, on every device. Each
column names the model it answers with. The message box at
the bottom goes to all of them; each column has a box of its own for a
message to that agent alone. **Stop** stops them all, and permission
prompts appear in the column they belong to. In
[Chat](#chat) they chat; in a project each runs in its read-only mode
(Claude Code's Plan mode, Read only for Codex and Gemini, opencode's `plan`
agent), so they can't trip over each other's changes. The sidebar lists the
group as one row with every agent's badge, and the link restores all the
columns. Each conversation is still the agent's own session: **Open** in a
column shows it on its own, where it can be continued in any mode, forked
or moved. See [docs/REFERENCE.md](docs/REFERENCE.md#several-agents-at-once).

### Folders

A chat works in its project folder, and can work in other folders too. The
📁 button in the composer lists them: pick projects to add, or type any
folder's path, and remove them with ×. When a message names another project
under the project roots, by name or path, a prompt asks whether to add it to
the chat. Each project is asked about once per chat. Allow it and the agent
can read and edit there without asking for access first, in this and later
turns. The chat's mode still decides which actions need approval. A chat's
folders are kept with its model and mode, so every device continues it the
same way. See [docs/REFERENCE.md](docs/REFERENCE.md#extra-folders) for what
each agent does with them.

### Sounds

A soft two-note chime plays when a conversation finishes a turn, and a more
insistent double beep when a permission prompt appears. Both play for every
conversation on the host, not just the one you have open, so a chat left
running in another workspace still calls out. The bell button in the header
mutes them, per device. Browsers only allow sound after you've interacted
with the page, so the first click or key press after opening arms it.

### Stats

**Stats**, at the bottom of the sidebar, opens a usage page built from what
the agents already keep on disk: activity over time as prompts per day
stacked by agent, a weekday-by-hour heatmap of when you work, replies or
output tokens per model (a switch on the card) and prompts per project, with
tiles for conversations, prompts, tokens generated and active days in the
chosen range. Filter by range (7/30/90 days
or all time) or by agent; every chart also has a table view. It covers all
chats on the machine, not just ones started in agentdeck. The first scan
reads every transcript and can take a few seconds; after that only changed
files are read. See [docs/REFERENCE.md](docs/REFERENCE.md#stats).

### Quick actions

The header ends with one-click buttons that run on the host. **Restart** is
built in: it restarts agentdeck itself, which is how to pick up a change an
agent just made to agentdeck's own code without going to a terminal. Every
open page shows "Restarting…" and reloads when the server is back; a message
you were typing comes back with it. If any conversation is mid-turn, the
button asks first, because a restart stops those turns.

**Settings**, at the bottom of the sidebar, adds your own buttons (macros):
a label, an optional emoji, and a shell command that runs on the host in the
open workspace's folder. Each one shows what it printed in a card above the
composer, and can restart agentdeck once it succeeds, for an "update and
restart" button. The list is kept on the host, so every device shows the
same buttons; on a phone, Restart stays in the header and ⚡ opens the rest.
See [docs/REFERENCE.md](docs/REFERENCE.md#quick-actions) for how the
restart works under a LaunchAgent or when started by hand.

Shell code blocks in a reply (tagged `bash`, `sh`, `console` and the like)
have a **Run** button. It asks first, showing the command and the
folder, then runs it on the host in the chat's folder and shows what it
printed in the same kind of card. In a block with `$ ` prompts only those
lines run; the rest is taken as output.

If [Tool Hub](https://github.com/yuanyang7/tool-hub) is running on the host
and knows the open workspace, the header also shows a **project bar** for
its dev server: a dot that is green while it runs, **Open** to visit it,
**Restart** to restart it through the hub (asking first, then showing the
hub's answer in a card like a quick action's), and **Hub** to open the
project in Tool Hub. Links use whatever host name the page was opened with,
so they work from a phone on the tailnet too. On a phone the bar is just
the dot; tap it for the three actions. Without a hub nothing is shown. See
[docs/REFERENCE.md](docs/REFERENCE.md#tool-hub).

If the workspace is enrolled in
[feedback-loop](https://github.com/yuanyang7/feedback-loop) (it, or its repo,
has `.feedback-loop/config.yml`), the bar also shows its bug queue, such as
"🐞 2 need you", which opens the feedback dashboard, and **Report**, which
files a bug as a GitHub issue for an agent to fix, optionally cleared for it
to start on its own. This works whether or not Tool Hub knows the project.
See [docs/REFERENCE.md](docs/REFERENCE.md#feedback-loop).

## More

[docs/REFERENCE.md](docs/REFERENCE.md) covers:

- All environment variables
- What each agent's permission modes mean
- How image and file-mention matching works
- Code layout, for hacking on agentdeck itself
- Running agentdeck at login (LaunchAgent), and troubleshooting

This project is MIT licensed — see [LICENSE](LICENSE).
