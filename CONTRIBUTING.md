# Contributing

## Development

Node 22 (`.nvmrc`).

```sh
npm install
npm test                      # compile + unit tests (node:test)
npm run test:integration      # a throw-away VS Code with fake Claude data
VSCODE_VERSION=1.90.0 npm run test:integration   # the oldest supported VS Code (downloaded)
npm run package               # → session-tree-for-claude-code-<version>.vsix
npm run icons                 # regenerate media/ from scripts/icons.js + scripts/icon-palette.json
npm run icon:png              # media/icon.png from scripts/marketplace-icon.svg (needs rsvg-convert: brew install librsvg)
npm run screenshots           # docs/images/*.png + demo.gif: a throw-away VS Code with invented sessions (scripts/screenshots.js; the GIF needs ffmpeg, or FFMPEG=/path/to/ffmpeg)
code --install-extension session-tree-for-claude-code-<version>.vsix
```

CI (GitHub Actions) runs both test suites on Linux against VS Code 1.90.0 and the latest stable, and on Windows against the latest stable — there the hook also runs in Git Bash the way Claude Code starts it, timed — and attaches the `.vsix` to every run. A third job runs the hooks in the real Claude Code — the latest from npm, against a fake API on `localhost`, so with no key and nothing sent to Anthropic (`scripts/e2e-claude.js`) — on Linux and on Windows, there also with Git for Windows taken away: the hooks must then stop nothing.

Icon colours are checked by `npm test` (folder and label colours too — at least 4.5:1, as they colour names; the default labels stay apart in pairs also under simulated deuteranopia and protanopia): at least 3:1 contrast with the sidebar (Dark / Light Modern and Dark+ / Light+), the working animation uses only cool hues (green, orange and yellow mean finished, waiting and no signal), and finished vs waiting stay apart under simulated deuteranopia and protanopia — their glyphs (✓, ?) differ as well.

None of what this extension uses from Claude Code is a public API (command ids, the tab type, transcript lines, hook payloads). `npm run compat` checks the installed Claude Code for the parts it can find: command ids, the tab type and hook events in its extension; in the bundled CLI, the code that writes sub-agent hook payloads, sub-agent files, the end of a turn and the run file of a workflow, the markers of background agents (moved to the background, task notifications, stopped by you) and of background tasks (their task ids, TaskStop, the registry of running processes), how its permission notification names a tool ("Click" for `mcp__chrome-devtools__click`), and other transcript and payload fields by name only. The *Claude Code compatibility* workflow runs it, and the hooks in the latest Claude Code, every Monday. Many breaking changes show up there as a failed run before users notice, but not all of them.

Releasing: bump `version` in `package.json`, add a `## <version>` section to `CHANGELOG.md`, commit, then

```sh
git tag -a v<version> -m v<version> && git push origin v<version>
```

The Release workflow checks that the tag matches `package.json`, runs the tests, builds the `.vsix`, signs its build provenance and publishes a GitHub Release with the CHANGELOG section as notes. A tag with a suffix (`v1.2.0-beta.1`) becomes a pre-release.

Then it publishes that same `.vsix`, checked against its provenance, to the Visual Studio Marketplace and Open VSX — with trusted publishing (GitHub's OIDC token for short-lived credentials, no stored token), from the `marketplace` environment (which can require an approval), and only when the repository variable `PUBLISH_EXTENSION` is `true`. Versions with a suffix are not published there. The trusted publishers in both registries name this repository, `release.yml` and the `marketplace` environment. Open VSX also needs the variable `PUBLISH_OPENVSX` set to `true`: it accepts a trusted publisher only for an extension it already has, so the first version there was published by hand with a token.
