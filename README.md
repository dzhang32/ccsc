# ccsc: Claude Code source control

[![test](https://github.com/dzhang32/ccsc/actions/workflows/test.yml/badge.svg)](https://github.com/dzhang32/ccsc/actions/workflows/test.yml)

ccsc adds a Source Control pane to [Claude Code](https://code.claude.com), like the Source Control view in VS Code. Type `/sc`, and the pane opens beside the transcript. There you can stage files, read their diffs, commit, and push while Claude works.

![The Source Control pane: staged and unstaged files with their line counts, and the diff of the selected file](docs/screenshot.png)

## Features

- **Staged Changes** and **Changes** lists. Each file shows its status (`M` modified, `A` added, `D` deleted, `U` untracked, `!` conflict) and its `+`/`−` line counts.
- Click a file to see its diff below the lists. Click the `↗` after its name to open it in VS Code.
- `[ + ]` stages a file and `[ − ]` unstages it. **Stage all** and **Unstage all** sit on the list headers.
- **Commit** with your own message, or leave the message empty and Claude writes one from the staged diff.
- **Push** shows the commits to send (`↑2`) and to pull (`↓1`).
- The pane refreshes by itself after Claude's edits, and after changes from your editor or a terminal.

The pane has no discard or revert buttons, so a stray click can't lose your work.

## Install

You need git and a recent Claude Code. ccsc is tested on Claude Code 2.1.353.

At the prompt of a Claude Code session:

```
/plugin install ccsc --marketplace dzhang32/ccsc
```

Answer `y` to add the marketplace, then pick a scope. Or, from a shell:

```sh
claude plugin install ccsc --marketplace dzhang32/ccsc
```

In the Claude desktop app, click **+** next to the prompt box, then **Plugins**, then **Add marketplace** with `dzhang32/ccsc`, then **Add plugin**. A plugin that you install from a terminal at the user scope also loads in the desktop app.

To update, run `claude plugin marketplace update ccsc` and `claude plugin update ccsc@ccsc`, then type `/reload-plugins` in a session. To uninstall, run `claude plugin uninstall ccsc@ccsc`.

## Use

1. Start Claude Code in a git repository.
2. Type `/sc`.
3. To type in the message box in the terminal, click it, or press `ctrl+x tab` to move the keyboard to the pane. Press Esc to go back to the prompt.

### Diffs

- A modified file shows its staged diff in Staged Changes, and its working-tree diff in Changes.
- A new or untracked file shows the whole file as added lines.
- A deleted file shows the whole old file as removed lines.
- A binary file shows "Binary file".

### Commit

- If you type a message, **Commit** runs `git commit` with it, and Claude takes no part. Enter in the message box does the same.
- If the message box is empty, the button reads **Commit with Claude**. It sends Claude the staged files and the staged diff, and asks Claude to write a concise message and commit only what is staged. Claude must not stage, unstage, edit, or push anything. This uses one turn of your Claude usage.
- If nothing is staged, the button is dim and does nothing.
- After a commit, the pane shows the new commit's short hash. This includes a commit that Claude or a terminal makes.

### Push

- With an upstream, **Push** runs `git push`. Without one, the button reads **Push new branch** and runs `git push --set-upstream origin <branch>`. If there is no `origin`, it uses the only remote.
- If the upstream has every commit, or HEAD is on no branch, the button is dim and runs nothing.
- A push never asks for a password. If git needs one, the push fails and the pane shows git's error. Set up an ssh agent or a git credential helper first.
- If the upstream has commits that your branch lacks, git rejects the push and the pane shows why. ccsc never forces a push. Pull in a terminal, then push again.

### Refresh

The pane reads the repository again after these events:

- Claude edits a file or runs a shell command.
- A turn ends.
- You stage, unstage, commit, or push.
- The 2-second check finds a change. While the pane is open, it checks `git status` every 2 seconds, so changes from your editor or a terminal show too.

The pane follows the session into another repository or worktree. The **Refresh** button reads the repository on demand. After each refresh, the pane reads every file's diff in the background, so a click on a file shows its diff at once. If a git command fails, the pane shows git's error output.

### Opening files

The `↗` button opens the file in VS Code if it is installed, else in the file's default app:

- macOS: `open -a "Visual Studio Code"`, then `open`.
- Linux: `code`, then `xdg-open`. Under WSL, `wslview` comes before `xdg-open`.
- Windows: `code`, then `explorer.exe`.

A deleted file has no `↗`. Only the macOS commands are tested on a real machine.

### Terminal and desktop app

- In the terminal, the pane docks beside the transcript only in the fullscreen layout. In other layouts it opens above the prompt.
- In the terminal, mouse clicks reach the pane only in the fullscreen layout. In other layouts, press Tab to move to a button, then press Enter.
- File names show relative to the session's folder.

## Safety

ccsc runs only these git commands that change things: `git add`, `git restore --staged`, `git commit`, and `git push` when you press **Push**. It never force-pushes, amends, resets, discards changes, or uses `--no-verify`. It runs git only in the repository of the session's folder.

Claude Code runs a plugin's git commands with the repository's hooks turned off. So a commit or a push from the pane's own buttons skips pre-commit and pre-push hooks. A commit through **Commit with Claude** runs in Claude's shell, where hooks run as usual.

## Develop

```
.claude-plugin/marketplace.json   the marketplace, with one plugin
plugins/ccsc/
  .claude-plugin/plugin.json      the plugin manifest
  hooks/hooks.json                names the hooks module
  hooks/register.tsx              the /sc command, the pane, and the refresh
  hooks/git.ts                    every git command and the parsing of its output
  types/index.d.ts                the data types and the $.state contract
  tests/                          pane tests, with a fake git
tests/real-git.test.ts            git.ts against real git, in temporary repositories
```

To try a change, start Claude Code with the plugin folder:

```sh
claude --plugin-dir plugins/ccsc
```

Then type `/reload-plugins` after each edit.

To check and test (Node 24 or later):

```sh
npm run validate   # claude plugin validate, for the plugin and the marketplace
npm test           # the real-git tests, then the pane tests
```

To type-check, run `npm run typecheck`. It needs the API types that Claude Code writes to `plugins/ccsc/.claude-plugin/types/` when it first loads the plugin, so start `claude --plugin-dir plugins/ccsc` once before.

The plugin has no `version` field, so an install tracks the latest commit on `main`.

## License

[MIT](LICENSE)
