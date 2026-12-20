# dz-claude-mods

A plugin marketplace for Claude Code mods. It holds one mod: **dz-diff**.

## dz-diff

`/dz-diff` opens a pane beside the transcript that works like the Source Control tab in VS Code.

- A message box and a **Commit** button at the top.
- A **Staged Changes** list and a **Changes** list. Each file shows its status (`M` modified, `A` added, `D` deleted, `U` untracked, `!` conflict) and its `+`/`−` line counts.
- Click a file name to see its diff below the lists. Cmd+click a file name to open the file.
- `[ + ]` stages a file and `[ − ]` unstages it. **Stage all** and **Unstage all** sit on the list headers. There are no discard or revert buttons.

### Diffs

- A modified file shows its staged diff in Staged Changes and its working-tree diff in Changes.
- A new or untracked file shows the whole file as added lines.
- A deleted file shows the whole old file as removed lines.
- A binary file shows "Binary file".

### Commit

- If you type a message, **Commit** runs `git commit` with it. Claude takes no part. Enter in the message box does the same.
- If the message box is empty, the button reads **Commit with Claude**. It sends Claude a prompt with the staged files and the staged diff (`git diff --cached`). The prompt asks Claude to write a concise message and commit only what is staged, without staging, unstaging, or editing anything else.
- If nothing is staged, the button is dim and does nothing.
- After a commit, the pane shows the new commit's short hash. This includes a commit that Claude or a terminal makes.

### Refresh

The pane reads the repository again when Claude edits a file or runs a shell command, at the end of each turn, and after each stage, unstage, or commit. While it is open, it also checks the repository every 2 seconds, so changes from your editor or a terminal show too. It follows the session into another repository or worktree. The **Refresh** button reads it on demand. If a git command fails, the pane shows git's error output.

After each refresh, the pane reads every file's diff in the background, so a click on a file shows its diff at once.

### Safety

dz-diff only stages (`git add`), unstages (`git restore --staged`), and commits (`git commit`). It never pushes, amends, resets, discards changes, or uses `--no-verify`. Commit hooks run as usual. dz-diff runs git only in the repository of the session's folder.

## Install

The plugin has no `version` field, so an install tracks the latest commit.

### From a local folder

In a shell:

```sh
claude plugin marketplace add "/path/to/dzdiff"
claude plugin install dz-diff@dz-claude-mods
```

Or at the prompt of a terminal session:

```
/plugin marketplace add /path/to/dzdiff
/plugin install dz-diff@dz-claude-mods
```

Claude Code reads a local marketplace from its folder. After you change the files, run `/reload-plugins` in a session to load the change.

### From GitHub

After the repository is on GitHub, type this at the prompt of a terminal session:

```
/plugin install dz-diff --marketplace dzhang32/dzdiff
```

Answer `y` to add the marketplace, then pick a scope. From a shell:

```sh
claude plugin install dz-diff --marketplace dzhang32/dzdiff
```

To get later commits, run `claude plugin marketplace update dz-claude-mods` and `claude plugin update dz-diff@dz-claude-mods`, then `/reload-plugins`.

### In the Claude desktop app

`/plugin` does not run in the desktop app. Click **+** next to the prompt box, then **Plugins**, then **Add marketplace** with `dzhang32/dzdiff`, then **Add plugin**. A plugin that you install from a terminal at the user scope also loads in the desktop app.

## Use

1. Start Claude Code in a git repository.
2. Type `/dz-diff`.
3. To type in the message box in a terminal, click it or press `ctrl+x tab` to move the keyboard to the pane. Press Esc to go back to the prompt.

### Terminal and desktop differences

- In the terminal, the pane docks beside the transcript only in the fullscreen layout. Otherwise it opens above the prompt.
- In the terminal, a plain click on a file name shows its diff only in the fullscreen layout, because only that layout sends clicks to the pane. Outside it, use the status letter at the start of each row: Tab to it and press Enter.
- In the fullscreen terminal, a plain click on a file name waits a moment to rule out a double-click. A click on the status letter skips that wait.
- Each file name is a `file://` link, shown relative to the session's folder. Cmd+click opens it the way your terminal or the desktop app opens such a link. A deleted file has no file to open, so its name is not a link.

## Develop

```
plugins/dz-diff/
  .claude-plugin/plugin.json   the manifest
  hooks/hooks.json             names the hooks module
  hooks/register.tsx           the command, the pane, the refresh
  hooks/git.ts                 every git command and its parsing
  types/index.d.ts             data types and the $.state contract
  tests/                       pane tests with a fake git
tests/real-git.test.ts         git.ts against real git
```

Check and test:

```sh
claude plugin validate plugins/dz-diff
claude plugin validate .
claude plugin test plugins/dz-diff
node --test tests/
```

`node --test` needs Node 23.6 or later, which runs TypeScript files directly.
