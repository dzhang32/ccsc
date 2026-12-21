# ccsc: Claude Code source control

[![test](https://github.com/dzhang32/ccsc/actions/workflows/test.yml/badge.svg)](https://github.com/dzhang32/ccsc/actions/workflows/test.yml)
[![version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdzhang32%2Fccsc%2Fmain%2Fplugins%2Fccsc%2F.claude-plugin%2Fplugin.json&query=%24.version&label=version&color=blue)](https://github.com/dzhang32/ccsc/releases)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

ccsc adds a Source Control pane to [Claude Code](https://code.claude.com), like the Source Control view in VS Code. Type `/sc`, and the pane opens beside the transcript. There you can stage files, read their diffs, commit, and push while Claude works.

![The Source Control pane: staged and unstaged files with their line counts, and the diff of the selected file](docs/screenshot.png)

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

In the Claude desktop app, click **+** next to the prompt box, then **Plugins**, then **Add marketplace** with `dzhang32/ccsc`, then **Add plugin**.

To update, run `claude plugin marketplace update ccsc` and `claude plugin update ccsc@ccsc`, then type `/reload-plugins`. To uninstall, run `claude plugin uninstall ccsc@ccsc`.

## Use

1. Start Claude Code in a git repository.
2. Type `/sc`. In the terminal, the pane docks beside the transcript in the fullscreen layout.
3. To type in the message box in the terminal, click it, or press `ctrl+x tab` to move the keyboard to the pane. Press Esc to go back to the prompt.
4. For a bigger pane, press **Expand**, or type `/sc full`: the pane fills the window, and Esc docks it again. Claude Code keeps a docked pane at most 45% of the terminal's width, even when you drag it.

### Features

- **Staged Changes** and **Changes** lists. Each file shows its status (`M` modified, `A` added, `D` deleted, `U` untracked, `!` conflict) and its `+`/`−` line counts.
- Click a file to see its diff below the lists. Click the `↗` after its name to open it in VS Code.
- `[ + ]` stages a file and `[ − ]` unstages it. **Stage all** and **Unstage all** sit on the list headers.
- **Commit** with your own message, or leave the message empty and Claude writes one from the staged diff.
- **Push** shows the commits to send (`↑2`) and to pull (`↓1`).
- The pane refreshes by itself after Claude's edits, and after changes from your editor or a terminal.
- **Repositories** list, when other git repositories sit up to two folders below the session's, such as clones in a gitignored `repos/` folder. Click one to show it: the lists, Commit and Push then act on that repository. Repositories with no changes fold into one row, and **Show** lists them. The list counts each repository's changed files, and reads the counts again every 10 seconds and after Claude's edits.

The pane has no discard or revert buttons, so a stray click can't lose your work.

## Safety

ccsc runs only these git commands that change things: `git add`, `git restore --staged`, `git commit`, and `git push` when you press **Push**. It never force-pushes, amends, resets, discards changes, or uses `--no-verify`.

Claude Code runs a plugin's git commands with the repository's hooks turned off. So a commit or a push from the pane's own buttons skips pre-commit and pre-push hooks. A commit through **Commit with Claude** runs in Claude's shell, where hooks run as usual.

## Develop

To try a change, run `claude --plugin-dir plugins/ccsc`, then type `/reload-plugins` after each edit. To check and test (Node 24 or later):

```sh
npm run validate    # claude plugin validate, for the plugin and the marketplace
npm test            # the real-git tests, then the pane tests
npm run typecheck   # needs Claude Code to have loaded the plugin once
```

To release, set `version` in `plugins/ccsc/.claude-plugin/plugin.json`, commit, and push a tag such as `v0.1.0`. The release workflow checks that the tag matches the version and creates a GitHub release. Users get an update only when the version goes up.

## License

[MIT](LICENSE)
