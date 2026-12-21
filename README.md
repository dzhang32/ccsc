# dz-claude-mods

A plugin marketplace for Claude Code mods. It holds one mod: **dz-diff**.

## dz-diff

`/dz-diff` opens a pane beside the transcript that works like the Source Control tab in VS Code.

- A message box, a **Commit** button and a **Push** button at the top.
- A **Staged Changes** list and a **Changes** list. Each file shows its status (`M` modified, `A` added, `D` deleted, `U` untracked, `!` conflict) and its `+`/`−` line counts.
- Click a file to see its diff below the lists. Click the `↗` after a name to open the file.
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

### Push

- The **Push** button shows the commits to send (`↑2`), and the upstream's commits that the branch lacks (`↓1`).
- With an upstream, it runs `git push`. Without one, it reads **Push new branch** and runs `git push --set-upstream origin <branch>`. If there is no `origin`, it uses the only remote.
- If the upstream has every commit, or HEAD is on no branch, the button is dim and runs nothing.
- A push never asks for a password. If git needs one, the push fails and the pane shows git's error. Set up an ssh agent or a credential helper first.
- If the upstream has commits the branch lacks, git rejects the push and the pane shows why. dz-diff never forces a push. Pull in a terminal, then push again.

### Refresh

The pane reads the repository again when Claude edits a file or runs a shell command, at the end of each turn, and after each stage, unstage, or commit. While it is open, it also checks the repository every 2 seconds, so changes from your editor or a terminal show too. It follows the session into another repository or worktree. The **Refresh** button reads it on demand. If a git command fails, the pane shows git's error output.

After each refresh, the pane reads every file's diff in the background, so a click on a file shows its diff at once.

### Safety

dz-diff only stages (`git add`), unstages (`git restore --staged`), commits (`git commit`), and pushes (`git push`) when you press **Push**. It never force-pushes, amends, resets, discards changes, or uses `--no-verify`. dz-diff runs git only in the repository of the session's folder.

Claude Code runs a mod's git commands with the repository's hooks turned off. So a commit or push from the pane's own buttons skips pre-commit and pre-push hooks. A commit through **Commit with Claude** runs in Claude's shell, where hooks run as usual.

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
- In the terminal, a plain click on a file name shows its diff only in the fullscreen layout, because only that layout sends clicks to the pane. Outside it, Tab to a row and press Enter.
- Names show relative to the session's folder. The `↗` after each name is a button: a click, or Enter, opens the file in VS Code with macOS `open -a`, or in its default app if VS Code is missing. A deleted file has no `↗`.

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
