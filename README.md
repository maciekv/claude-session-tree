# Session Tree for Claude Code

Keep many Claude Code sessions under control in VS Code:

- **Folders** — organize sessions like files: nested folders, drag & drop, rename, delete. **+** and the folder button on a folder add a session or a sub-folder inside it.
- **Folder colours** — the same eight colours as labels (right-click → *Folder Colour…*): the folder icon is filled with it and the name is shown in it. (VS Code does not let extensions colour the row background.) Themes can change them: `sessionTree.color.*` in `workbench.colorCustomizations`.
- **A collapsed folder shows what is going on inside** — instead of the folder icon, the most urgent state of its sessions: waiting for you, then finished, then working (blinking), then no signal. The folder remembers whether it is collapsed.
- **Live status** — the same conversation icon in every state:
  - both bubbles blink — working
  - orange bubble with "?" — waiting for you (permission, question, plan approval)
  - green bubble with a check — finished, not seen yet (clears when you open the tab)
  - dashed amber outline — no signal for a while (Claude Code may have stopped)
- **Sub-agents under their session** — when Claude starts agents (the Agent tool, workflows), the session opens up and shows them: what each one is for, its kind or workflow phase, what it is doing now ("Bash: Run the tests", "Edit tree.ts") and for how long. They have their own icon — one bubble with "typing" dots instead of the two bubbles of a session; one that needs your permission shows "?", finished ones get a grey check and fold away after a few minutes. Workflow and background agents stay listed until they really end, also after the session's turn is over. Turn off with `sessionTree.showSubagents`.
- **Labels** — board columns: To do / In progress / In review / Testing / Done, or your own. Shown next to the session and as the colour of its name. Only the stages where something is happening are coloured: To do keeps the normal text colour, Done is dimmed, and orange / green are left to the live status. Every label can be renamed, recoloured or deleted (*Manage Labels…*); a new label asks for its colour.
- **One click** opens the session tab (or brings it to front).
- **Go to next session waiting for you** — <kbd>⌥⌘J</kbd> (<kbd>Ctrl+Alt+J</kbd>) or a click on the status bar counter: questions and permission requests first, then finished sessions, longest waiting first. Press again for the next one.
- **Where it stopped** — hover a session: your last prompt, the beginning of Claude's reply and the git branch.
- Counters in the status bar and a badge on the activity bar icon when something needs you.

> Unofficial. Not affiliated with or endorsed by Anthropic. "Claude" is a trademark of Anthropic.

## Install

Until it is on the Marketplace: download the `.vsix` from the [latest release](https://github.com/maciekv/claude-session-tree/releases/latest), then in VS Code **Extensions → … → Install from VSIX…** (or `code --install-extension session-tree-for-claude-code-<version>.vsix`).

Every release is built by GitHub Actions from its tag, with signed build provenance:

```sh
gh attestation verify session-tree-for-claude-code-<version>.vsix --repo maciekv/claude-session-tree
```

## How it works

- Sessions are read from Claude Code's own transcripts (`~/.claude/projects/…`), only for the folder opened in the current window. Read: the title, the time of the last message, the git branch, your last prompt and the first ~280 characters of Claude's last reply (for the tooltip — turn off with `sessionTree.showConversationInTooltip`). Only the beginning and the end of each file are read.
- Live status comes from [Claude Code hooks](https://code.claude.com/docs/en/hooks). On first start the extension offers to add them to `~/.claude/settings.json`:
  - a backup of `settings.json` is saved next to it,
  - your existing hooks are kept,
  - each hook is one shell command that writes the latest event of a session to `~/.claude/session-tree/state/<session id>.json` (first 8 KB, overwritten every time), prints nothing and always exits 0. Events of a sub-agent also go to `<session id>.agents/<agent id>.json` (kept for a day); its end (SubagentStop) only there.
- Sub-agents: their description and kind come from Claude Code's `subagents/*.meta.json` next to the transcript. The tree shows only the name of a file a sub-agent works on and the description of a shell command (or just its program) — never paths or command lines, so it is safe on a shared screen.
- Folders (with their colour and collapsed state), labels and "seen" state are stored in VS Code's workspace storage.
- Nothing leaves your computer. No telemetry.

Remove the hooks any time: **… → Remove Claude Code Hooks** in the view.

## Commands

| Where | Action |
|---|---|
| View title | 🔔 Next session waiting for you (only when something waits), New Claude Session, New Folder, Refresh, … → Settings, Check Setup, Install / Remove hooks |
| Keyboard | <kbd>⌥⌘J</kbd> / <kbd>Ctrl+Alt+J</kbd> — Go to Next Session Waiting for You |
| Status bar counter | Click → next session waiting for you; tooltip lists them |
| Folder (right click) | New Claude Session here, New Folder, Rename, Move to Folder…, Delete Folder |
| Session (right click) | Open, Set Label…, Move to Folder…, Copy Session ID |
| Drag & drop | Sessions and folders onto a folder or the empty area (top level) |

"New Claude Session" on a folder puts the next new session into that folder.

## Settings

- `sessionTree.recentDays` (7) — sessions without a folder, inactive longer than this, go under **Older**.
- `sessionTree.staleMinutes` (15) — a working session with no signal for this long is shown as "no signal".
- `sessionTree.idleIcon` (conversation) — icon of idle sessions: `conversation` (bright when open in a tab, dimmed when only history), `dot` or `none`.
- `sessionTree.showConversationInTooltip` (true) — last prompt and reply in the tooltip; turn off if you share your screen.
- `sessionTree.showSubagents` (true) — sub-agents under their session.
- `sessionTree.animateWorkingTitle` (false) — the title of a working session blinks in changing colours.
- `sessionTree.showStatusBar` (true)

Nothing blinks when VS Code's `workbench.reduceMotion` is on.

## Troubleshooting

Run **Session Tree: Check Setup** (Command Palette, or **…** in the view). It opens a report and says what to fix:

- Claude Code installed and active, or off because the folder is in Restricted Mode,
- the hooks: installed, the current version, actually running on this machine, the last event,
- settings that switch hooks off (`disableAllHooks`, managed `allowManagedHooksOnly`),
- whether Claude Code writes to sessions while no hook event arrives,
- where the transcripts of this folder are and whether their format is still understood.

The report has no titles, prompts or other conversation content, and your home folder is shown as `~` — **Copy Report** and paste it into an [issue](https://github.com/maciekv/claude-session-tree/issues/new?template=bug_report.yml). More detail: Output panel → *Session Tree for Claude Code*.

## Limitations

- Needs the Claude Code extension for VS Code (opening a session uses it).
- Live status needs a POSIX shell (macOS, Linux, WSL). Windows: planned.
- Sessions that were already running when hooks were installed may need to be reopened.
- "Seen" is detected by matching the active tab's title with the session title.
- Sessions started in a different folder (e.g. a git worktree opened separately) show up in that folder's window.

## Development

```sh
npm install
npm test                      # compile + unit tests (node:test)
npm run test:integration      # a throw-away VS Code with fake Claude data
VSCODE_VERSION=1.90.0 npm run test:integration   # the oldest supported VS Code (downloaded)
npm run package               # → session-tree-for-claude-code-<version>.vsix
npm run icons                 # regenerate media/ from scripts/icons.js + scripts/icon-palette.json
code --install-extension session-tree-for-claude-code-<version>.vsix
```

CI (GitHub Actions) runs both test suites on Linux against VS Code 1.90.0 and the latest stable, and attaches the `.vsix` to every run.

Icon colours are checked by `npm test` (folder and label colours too — at least 4.5:1, as they colour names; the default labels stay apart in pairs also under simulated deuteranopia and protanopia): at least 3:1 contrast with the sidebar (Dark / Light Modern and Dark+ / Light+), the working animation uses only cool hues (green, orange and yellow mean finished, waiting and no signal), and finished vs waiting stay apart under simulated deuteranopia and protanopia — their glyphs (✓, ?) differ as well.

None of what this extension uses from Claude Code is a public API (command ids, the tab type, transcript lines, hook payloads). `npm run compat` checks the installed Claude Code for all of it; the *Claude Code compatibility* workflow does the same every Monday against the latest version from the Marketplace, so a breaking change shows up as a failed run before users notice.

Releasing: bump `version` in `package.json`, add a `## <version>` section to `CHANGELOG.md`, commit, then

```sh
git tag -a v<version> -m v<version> && git push origin v<version>
```

The Release workflow checks that the tag matches `package.json`, runs the tests, builds the `.vsix`, signs its build provenance and publishes a GitHub Release with the CHANGELOG section as notes. A tag with a suffix (`v1.2.0-beta.1`) becomes a pre-release.
