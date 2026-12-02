# Changelog

## 0.6.2

- **Sub-agents have their own icon**: one speech bubble with three dots lighting up in turn ("typing…"), in a colour of their own — sessions keep their two bubbles, so a working agent no longer looks like a working session. Waiting ("?") and no signal (dashed) use the same single bubble.
- Workflow agents (e.g. ultracode) and background agents were marked finished as soon as the main session's turn ended, while they were still running. They now stay working until they really end: their own end event, the hand-back at the end of their transcript, or the session closing.
- An agent that thought for more than 90 seconds without using a tool was marked finished. It now stays working; after a long silence it shows "no signal", like a session.
- When a session ended, its background agents went on showing as working. They are now finished with it.
- The end of an agent was missed when a large attachment followed its last message in the transcript.
- A shell command without a description showed its first word — for `API_KEY=… npm test` that could be part of a secret. Only the program name is shown now (`npm`), with variables and wrappers like `env` or `nohup` skipped.
- Dropping a session onto a sub-agent row moved it to the top level; it now goes into the folder of that agent's session.
- Under a stream of events, refreshing the tree could keep being postponed; it now waits at most about a second.
- Finding agents no longer reads every workflow folder on each refresh (only recently changed ones, a full search at most once a minute), and the end of each transcript is read once until it changes.

## 0.6.1

- On Linux with VS Code 1.90, a finished sub-agent showed up only after the 20-second refresh: recursive file watching is unreliable there. Each sub-agent folder now has its own watcher.

## 0.6.0

- **Sub-agents under their session.** When Claude starts agents (Agent tool, workflows), the session opens up and lists them: the task, the kind (Explore, general-purpose, a workflow phase), what it is doing now — "Bash: Run the tests", "Edit tree.ts" — and how long it has been running. Working ones blink, an agent waiting for your permission shows "?", finished ones get a grey check and fold away after 3 minutes (at most 8 are kept). The session tooltip counts them. Click opens the session. Setting `sessionTree.showSubagents` turns it off.
- The hook also writes each sub-agent's latest event to `state/<session>.agents/<agent>.json`, and the end of a sub-agent (SubagentStop, newly hooked) only there — it never changes the status of the session. Hooks of earlier versions are updated on start, with a backup of `settings.json`.
- Only the file name and the description of a shell command are shown — never full paths or command lines.
- The weekly compatibility check also watches what this relies on (agent fields in hook events, sub-agent meta files).

## 0.5.0

- **Labels as board columns**: To do, In progress, **In review** (new), Testing, Done. Only the stages where something is happening are coloured — In progress blue, In review pink, Testing yellow; To do keeps the normal text colour and Done is dimmed, like a struck-through card. Orange and green stay reserved for the live status (waiting for you, finished), so a "Done" session no longer looks like a finished one.
- **Choose the colour of a label**: a new label asks for its colour (a free one is suggested), and *Manage Labels…* (in the label picker and the **…** menu of the view) renames, recolours or deletes labels. The pickers show the colours.
- Folders and labels share one palette of eight colours; pink and grey are adjusted so every two default labels stay apart also for red-green colour blindness (checked by `npm test`). The theme colour ids are now `sessionTree.color.*` (were `sessionTree.folder.*` in 0.4.0).
- Labels of earlier versions are converted once: unchanged default labels get the new names and colours ("TODO" → "To do"), "In review" is added, your own labels keep their name and get the nearest palette colour.

## 0.4.0

- **+ on a folder adds a sub-folder too**: next to "New Claude Session" there is "New Folder…", which creates the folder inside it.
- **Folder colours**: right-click a folder → *Folder Colour…* — red, orange, yellow, green, blue, purple, pink or grey (several folders at once too). The folder icon is filled with the colour and the name is shown in it; readable on light and dark themes. VS Code does not let extensions colour the row background, so this is the closest it gets.
- **A collapsed folder shows what is going on inside**: its icon becomes the icon of the most urgent session in it (sub-folders included) — waiting for you, finished, working (blinking) or no signal — so you know when to open it. The tooltip lists the counts.
- Folders remember whether they are collapsed (VS Code itself forgets it on reload).
- Folders have their own icons, drawn like the session icons; sessions line up with folders at every level.
- The folder summary also counts sessions with no signal.

## 0.3.3

- Status colours readable on light themes too: waiting and no signal were below 3:1 contrast; every icon colour is now at least 3.7:1 on Dark / Light Modern and Dark+ / Light+.
- Finished is sea-green, so it stays apart from waiting (orange) for red-green colour blindness.
- The working animation and the blinking title use only cool colours (blue, cyan, violet, magenta), so a working session never flashes the colour of finished, waiting or no signal.
- Tests guard all of this (`npm test`).

## 0.3.2

- Waiting and finished are easier to spot: the front bubble lights up — orange with "?", green with a check (cut out, so it works on any theme) — instead of a small corner badge.

## 0.3.1

- One icon set: waiting, finished and no signal are the conversation icon with one sign — an orange dot, a green check badge, a dashed amber outline — instead of a bell, a filled green circle and a watch.
- "No signal" says what it means: Claude Code may have stopped.

## 0.3.0

- **Check Setup** (Command Palette or **…** in the view): a report on Claude Code, the hooks (installed, current, running on this machine, last event), settings that switch hooks off (`disableAllHooks`, managed `allowManagedHooksOnly`), silent hooks, Restricted Mode and the transcripts of this folder — each problem with what to do. **Copy Report** gives text without conversation content, home folder as `~`.
- A log in the Output panel (*Session Tree for Claude Code*): start, hook install / update / removal, file watcher problems.
- Declares support for Restricted Mode (only reads Claude Code data) and no support for virtual workspaces.

## 0.2.0

- **Go to next session waiting for you**: ⌥⌘J (Ctrl+Alt+J), a click on the status bar counter or the bell in the view title. Questions and permission requests first, then finished sessions, longest waiting first; pressing again moves on.
- Status bar tooltip lists the sessions that need you.
- Session tooltip shows where it stopped: your last prompt, the beginning of Claude's reply (only when it answers that prompt) and the git branch. Setting `sessionTree.showConversationInTooltip` turns the conversation part off.
- Tested on VS Code 1.90.0 (the oldest supported) and the latest stable in CI.

## 0.1.8

- Title blinking is off by default (`sessionTree.animateWorkingTitle`); the blinking icon stays.
- "Settings" in the view's … menu opens this extension's settings.

## 0.1.7

- The title of a working session blinks in changing colours at random moments (setting `sessionTree.animateWorkingTitle`); nothing blinks when `workbench.reduceMotion` is on.

## 0.1.6

- Working sessions: the conversation icon with both bubbles blinking alternately in changing colours, each session with its own rhythm (8 variants) — instead of a loading spinner.

## 0.1.5

- Idle sessions show a conversation icon: bright when the session is open in a tab, dimmed when it is only history (setting `sessionTree.idleIcon`: conversation / dot / none).

## 0.1.4

- A window reload no longer resets session status: SessionStart (sent when Claude Code restores its tabs) keeps the status a session already has.
- Hooks installed by an older version are updated automatically (only this extension's entries; backup next to settings.json).

## 0.1.3

- Last activity comes from the last conversation message, not the file time: after a window reload Claude Code appends metadata to restored sessions, which made every session look active "1m" ago. Session start / end events no longer count as activity.

## 0.1.2

- Refreshes only what changed: a status change re-renders one row (and its folder's counts), a time badge updates only its own row; the whole tree refreshes only when the layout changes.

## 0.1.1

- Time since last activity is a right-edge badge (1m, ½h, 5h, 4d…), visible in a narrow view.
- "Turn on live status" row instead of a hint to the menu.
- No more blinking: the tree and colours refresh only when something visible changes; stable order of active sessions.

## 0.1.0

- Folders (nested, drag & drop), labels, live status from Claude Code hooks, status bar counters.
