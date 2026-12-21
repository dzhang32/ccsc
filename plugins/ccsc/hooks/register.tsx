import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { DiffView, FileEntry, PaneData, RepoSummary, Section, Selection, Snapshot } from '../types'
import {
  commit,
  commitPrompt,
  findNestedRepos,
  findRepo,
  joinPath,
  mapLimited,
  MAX_DIFF_CHARS,
  newCommitSince,
  openFile,
  pathFrom,
  push,
  readFileDiff,
  readFingerprint,
  readSnapshot,
  readStagedDiff,
  readSummary,
  stage,
  stageAll,
  unstage,
  unstageAll,
} from './git.ts'
import type { List, Outcome, Platform, Repo, Run } from './git.ts'

const PANE = 'ccsc'
const TITLE = 'Source Control'

/** The tools after which the pane reads the repository again. */
const REFRESH_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell'])

/** How long the pane waits after a tool call before it refreshes. */
const REFRESH_DELAY_MS = 300

/** How often an open pane checks the repository for changes made anywhere. */
const POLL_MS = 2000

/** How often an open pane reads the other repositories' change counts. */
const REPOS_POLL_MS = 10_000

/** The most files whose diffs are read ahead after a refresh. */
const MAX_PREFETCH_FILES = 300

/** The most diff text kept read ahead, in characters. */
const MAX_PREFETCH_CHARS = 4_000_000

const INITIAL: PaneData = {
  snapshot: null,
  loadError: null,
  isLoading: false,
  selected: null,
  diff: null,
  notice: null,
  busy: null,
  cwdPrefix: '',
  repos: [],
  sessionRoot: null,
  chosenRoot: null,
  showsClean: false,
}

// Change the tag when PaneData's fields change: a reload keeps old values.
const pane = atom({ plugin: 'ccsc', key: 'pane' } as const, INITIAL, { shape: 'pane-4' })
const message = atom({ plugin: 'ccsc', key: 'message' } as const, '')

/**
 * What ccsc's work needs from the engine, as closures over the `$` of
 * `session.start`, so work that runs after a hook returns can still use it.
 */
type Host = {
  run: Run
  /** Lists a folder, for the search for nested repositories. */
  list: List
  getPane: () => Promise<PaneData>
  setPane: (fn: (data: PaneData) => PaneData) => Promise<unknown>
  setMessage: (text: string) => Promise<unknown>
  after: (ms: number, fn: () => void) => void
  every: (ms: number, fn: () => void) => void
  /** The person's own `GIT_SSH_COMMAND`, if set. */
  getSshCommand: () => Promise<string | undefined>
  /** The operating system the session runs on. */
  getPlatform: () => Promise<Platform>
}

/** Sends a prompt to Claude in answer to the person's press. */
type Submit = (text: string) => Promise<{ drop?: string | undefined }>

export const register: Register = on => {
  let host: Host | null = null
  let isOpen = false
  let isRefreshDue = false
  let refreshing: Promise<void> | null = null
  let isAgainDue = false
  /** Every change to the repository runs one at a time, in order. */
  let chain: Promise<unknown> = Promise.resolve()
  /** Diffs read ahead, so a click on a file shows its diff at once. */
  let diffCache = new Map<string, DiffView>()
  /** Counts refreshes, so a read-ahead from an older one is dropped. */
  let generation = 0
  let lastFingerprint: string | null = null
  let isPolling = false
  let readingRepos: Promise<void> | null = null
  let isReposAgainDue = false
  let isSearchDue = false

  const cacheKey = (root: string, section: Section, path: string) => `${root}\0${section}\0${path}`

  /**
   * The repository of the session's folder now. It is looked up on every
   * refresh, so the pane follows the session into another repository or
   * worktree.
   */
  function repoOf(io: Host): Promise<Outcome<Repo>> {
    return findRepo(io.run)
  }

  async function loadDiff(io: Host, selected: Selection): Promise<void> {
    const data = await io.getPane()
    const snapshot = data.snapshot
    const entry = snapshot?.[selected.section].find(one => one.path === selected.path)

    if (!snapshot || !entry) return

    const view = await readFileDiff(io.run, snapshot.root, entry, selected.section)
    diffCache.set(cacheKey(snapshot.root, selected.section, selected.path), view)

    await io.setPane(now =>
      now.selected?.path === selected.path && now.selected.section === selected.section
        ? { ...now, diff: { ...selected, view } }
        : now,
    )
  }

  /**
   * Keeps the selection on the same file. When a file moves between the
   * lists (it was staged or unstaged), the selection follows it.
   */
  function keptSelection(data: PaneData): Selection | null {
    const selected = data.selected
    const snapshot = data.snapshot
    if (!selected || !snapshot) return null

    if (snapshot[selected.section].some(one => one.path === selected.path)) return selected

    const other: Section = selected.section === 'staged' ? 'changes' : 'staged'

    return snapshot[other].some(one => one.path === selected.path)
      ? { path: selected.path, section: other }
      : null
  }

  /**
   * Reads every listed file's diff in the background, a few at a time, and
   * keeps them for clicks. A newer refresh drops an older read-ahead.
   */
  async function prefetch(io: Host, snapshot: Snapshot, gen: number): Promise<void> {
    const items = [
      ...snapshot.staged.map(entry => ({ entry, section: 'staged' as const })),
      ...snapshot.changes.map(entry => ({ entry, section: 'changes' as const })),
    ].slice(0, MAX_PREFETCH_FILES)

    const fresh = new Map<string, DiffView>()
    let size = 0

    await mapLimited(items, 6, async ({ entry, section }) => {
      if (gen !== generation || size > MAX_PREFETCH_CHARS || entry.isBinary) {
        if (entry.isBinary) fresh.set(cacheKey(snapshot.root, section, entry.path), { kind: 'binary' })
        return
      }

      const view = await readFileDiff(io.run, snapshot.root, entry, section)
      size += 'source' in view ? view.source.length : 0
      fresh.set(cacheKey(snapshot.root, section, entry.path), view)
    })

    if (gen === generation) diffCache = fresh
  }

  /** The repository a pane shows: the one picked in the list, else the session's. */
  function chosenOf(data: PaneData, sessionRoot: string): string | null {
    const chosen = data.chosenRoot
    const isKept = data.sessionRoot === sessionRoot && chosen !== null && data.repos.some(one => one.root === chosen)

    return isKept ? chosen : null
  }

  /** A repository's line in the list, from a snapshot already read. */
  function summaryOf(snapshot: Snapshot): RepoSummary {
    const paths = new Set([...snapshot.staged, ...snapshot.changes].map(entry => entry.path))

    return { root: snapshot.root, branch: snapshot.branch, changeCount: paths.size }
  }

  async function readOnce(io: Host): Promise<void> {
    const repo = await repoOf(io)

    if (!repo.ok) {
      await io.setPane(data => ({
        ...data,
        isLoading: false,
        snapshot: null,
        loadError: repo.error,
        repos: [],
        sessionRoot: null,
        chosenRoot: null,
      }))
      return
    }

    const sessionRoot = repo.value.root
    const before = await io.getPane()
    const isSameSession = before.sessionRoot === sessionRoot
    const chosen = chosenOf(before, sessionRoot)
    const root = chosen ?? sessionRoot

    if (before.snapshot === null) await io.setPane(data => ({ ...data, isLoading: true }))

    const run = io.run
    const snapshot = await readSnapshot(run, root)

    if (!snapshot.ok) {
      if (chosen !== null) {
        // The picked repository is gone or broken: show the session's again.
        await io.setPane(data => ({ ...data, chosenRoot: null, notice: { tone: 'error', text: snapshot.error } }))
        return readOnce(io)
      }

      await io.setPane(data => ({ ...data, isLoading: false, loadError: snapshot.error }))
      return
    }

    // In another repository, the old HEAD, selection and notice mean nothing.
    const isSameRepo = before.snapshot?.root === root
    const oldHead = isSameRepo ? before.snapshot?.head : undefined
    const made =
      oldHead === undefined
        ? null
        : await newCommitSince(run, root, oldHead, snapshot.value.head)

    // A new session repository, or none searched yet: search below it.
    const isSearchNeeded = !isSameSession || before.repos.length === 0
    const shown = summaryOf(snapshot.value)

    let selected: Selection | null = null

    await io.setPane(data => {
      const kept: PaneData = isSameRepo ? data : { ...data, selected: null, diff: null, notice: null }
      const repos = isSameSession && data.repos.length > 0
        ? data.repos.map(one => (one.root === root ? shown : one))
        : [shown]
      const next: PaneData = {
        ...kept,
        cwdPrefix: chosen === null ? repo.value.prefix : '',
        snapshot: snapshot.value,
        loadError: null,
        isLoading: false,
        notice: made ? { tone: 'ok', text: `Committed ${made.short}: ${made.subject}` } : kept.notice,
        repos,
        sessionRoot,
        chosenRoot: chosen,
        showsClean: isSameSession ? kept.showsClean : false,
      }
      selected = keptSelection(next)

      return { ...next, selected, diff: selected ? next.diff : null }
    })

    generation += 1
    void prefetch(io, snapshot.value, generation)

    if (isSearchNeeded) void refreshRepos(io, true)
    if (selected) await loadDiff(io, selected)
  }

  /**
   * Reads the Repositories list: with `isSearch`, it first searches below
   * the session's repository again. Without, it reads the change counts of
   * the repositories already found, and nothing when there is only one.
   */
  async function readRepos(io: Host, isSearch: boolean): Promise<void> {
    const data = await io.getPane()
    const sessionRoot = data.sessionRoot
    if (sessionRoot === null) return
    if (!isSearch && data.repos.length <= 1) return

    const roots = isSearch
      ? [sessionRoot, ...(await findNestedRepos(io.list, sessionRoot)).map(rel => joinPath(sessionRoot, rel))]
      : data.repos.map(one => one.root)

    // Only the session's repository: no list, so no extra git call.
    if (roots.length === 1) {
      // Never an empty list, which would start the search again.
      await io.setPane(now => {
        if (now.sessionRoot !== sessionRoot) return now

        const own = now.repos.find(one => one.root === sessionRoot) ?? { root: sessionRoot, branch: '', changeCount: 0 }
        return { ...now, repos: [own], chosenRoot: null }
      })
      return
    }

    const read = await mapLimited(roots, 4, root => readSummary(io.run, root))
    const repos = roots.flatMap((root, index): RepoSummary[] => {
      const summary = read[index]
      if (summary?.ok) return [summary.value]

      // A repository that cannot be read leaves the list, but the session's stays.
      return root === sessionRoot ? [{ root, branch: '', changeCount: 0 }] : []
    })

    await io.setPane(now => {
      if (now.sessionRoot !== sessionRoot) return now

      const chosen = now.chosenRoot
      return { ...now, repos, chosenRoot: chosen !== null && repos.some(one => one.root === chosen) ? chosen : null }
    })
  }

  /**
   * Reads the Repositories list again. A call while a read runs makes one more
   * read after it, which searches again if any call asked to.
   */
  function refreshRepos(io: Host, isSearch: boolean): Promise<void> {
    isSearchDue = isSearchDue || isSearch

    if (readingRepos) {
      isReposAgainDue = true
      return readingRepos
    }

    readingRepos = (async () => {
      do {
        isReposAgainDue = false
        const search = isSearchDue
        isSearchDue = false
        await readRepos(io, search).catch(() => undefined)
      } while (isReposAgainDue)
    })().finally(() => {
      readingRepos = null
    })

    return readingRepos
  }

  /** Shows another repository from the list. */
  async function chooseRepo(io: Host, root: string): Promise<void> {
    await io.setPane(data => ({
      ...data,
      chosenRoot: root === data.sessionRoot ? null : root,
      selected: null,
      diff: null,
      notice: null,
    }))
    await refresh(io)
  }

  /**
   * Checks the repository for a change made anywhere (an editor, a terminal,
   * Claude) and refreshes when it finds one. Cheap: three git reads.
   */
  async function poll(io: Host): Promise<void> {
    if (!isOpen || isPolling || refreshing) return

    isPolling = true
    try {
      const fingerprint = await readFingerprint(io.run, (await io.getPane()).chosenRoot)
      if (fingerprint !== lastFingerprint) {
        lastFingerprint = fingerprint
        await refresh(io)
      }
    } finally {
      isPolling = false
    }
  }

  /**
   * Reads the repository again. A call while a read runs makes one more read
   * after it, so the pane always ends on the latest state.
   */
  function refresh(io: Host): Promise<void> {
    if (refreshing) {
      isAgainDue = true
      return refreshing
    }

    refreshing = (async () => {
      do {
        isAgainDue = false
        await readOnce(io).catch(async (error: unknown) => {
          await io.setPane(data => ({
            ...data,
            isLoading: false,
            notice: { tone: 'error', text: String(error instanceof Error ? error.message : error) },
          }))
        })
      } while (isAgainDue)
    })().finally(() => {
      refreshing = null
    })

    return refreshing
  }

  function scheduleRefresh(): void {
    const io = host
    if (!io || !isOpen || isRefreshDue) return

    isRefreshDue = true
    io.after(REFRESH_DELAY_MS, () => {
      isRefreshDue = false
      void refresh(io).then(() => refreshRepos(io, false))
    })
  }

  /**
   * Runs one change to the repository, shows git's error if it fails, then
   * refreshes the pane.
   */
  function change(
    io: Host,
    busy: string,
    fn: (run: Run, rootPath: string, head: string | null) => Promise<Outcome<unknown>>,
  ): Promise<void> {
    const job = chain.then(async () => {
      const data = await io.getPane()
      const snapshot = data.snapshot
      if (!snapshot) return

      await io.setPane(now => ({ ...now, busy, notice: null }))
      const done = await fn(io.run, snapshot.root, snapshot.head)
      await io.setPane(now => ({
        ...now,
        busy: null,
        notice: done.ok ? now.notice : { tone: 'error', text: done.error },
      }))
      await refresh(io)
    })

    chain = job.catch(() => undefined)

    return job
  }

  /**
   * Pushes the current branch on the person's press, and says where to.
   */
  function pushNow(io: Host): Promise<void> {
    const job = chain.then(async () => {
      const snapshot = (await io.getPane()).snapshot
      if (!snapshot) return

      if (snapshot.upstream !== null && snapshot.ahead === 0) {
        await io.setPane(now => ({ ...now, notice: { tone: 'info', text: `Nothing to push: ${snapshot.upstream} has every commit.` } }))
        return
      }

      await io.setPane(now => ({ ...now, busy: 'Pushing…', notice: null }))
      const hasOwnSsh = ((await io.getSshCommand()) ?? '') !== ''
      const pushed = await push(io.run, snapshot.root, snapshot, hasOwnSsh)
      await io.setPane(now => ({
        ...now,
        busy: null,
        notice: pushed.ok ? { tone: 'ok', text: `Pushed to ${pushed.value}.` } : { tone: 'error', text: pushed.error },
      }))
      await refresh(io)
    })

    chain = job.catch(() => undefined)

    return job
  }

  async function commitNow(io: Host, submit: Submit, typed: string): Promise<void> {
    const data = await io.getPane()
    const snapshot = data.snapshot

    if (!snapshot || snapshot.staged.length === 0) {
      await io.setPane(now => ({ ...now, notice: { tone: 'info', text: 'Nothing is staged. Stage a file to commit it.' } }))
      return
    }

    if (typed.trim() !== '') {
      await change(io, 'Committing…', async (run, rootPath) => {
        const made = await commit(run, rootPath, typed)

        if (made.ok) {
          await io.setMessage('')
          await io.setPane(now => ({
            ...now,
            notice: { tone: 'ok', text: `Committed ${made.value.short}: ${made.value.subject}` },
          }))
        }

        return made
      })
      return
    }

    // An empty message: Claude writes it and commits only what is staged.
    await io.setPane(now => ({ ...now, busy: 'Reading the staged diff…', notice: null }))
    const diff = await readStagedDiff(io.run, snapshot.root)

    if (!diff.ok) {
      await io.setPane(now => ({ ...now, busy: null, notice: { tone: 'error', text: diff.error } }))
      return
    }

    const isOtherRepo = data.sessionRoot !== null && snapshot.root !== data.sessionRoot
    const sent = await submit(commitPrompt(snapshot.staged, diff.value, isOtherRepo ? snapshot.root : undefined))

    await io.setPane(now => ({
      ...now,
      busy: null,
      notice:
        sent.drop === undefined
          ? { tone: 'info', text: 'Sent the staged changes to Claude. Claude writes the message and commits.' }
          : { tone: 'error', text: `Claude did not get the request: ${sent.drop}` },
    }))
  }

  async function select(io: Host, selected: Selection): Promise<void> {
    const root = (await io.getPane()).snapshot?.root
    const cached = root === undefined ? undefined : diffCache.get(cacheKey(root, selected.section, selected.path))

    // A diff read ahead shows at once, in one redraw.
    if (cached) {
      await io.setPane(data => ({ ...data, selected, diff: { ...selected, view: cached } }))
      return
    }

    await io.setPane(data => ({
      ...data,
      selected,
      diff:
        data.diff?.path === selected.path && data.diff.section === selected.section
          ? data.diff
          : null,
    }))
    await loadDiff(io, selected)
  }

  on('session.start', async ($, e, next) => {
    host = {
      run: (argv, init) => $.process.run([...argv], init),
      list: async path => (await $.fs.list(path)).map(({ name, kind }) => ({ name, kind })),
      getPane: () => read($, pane),
      setPane: fn => update($, pane, fn),
      setMessage: text => update($, message, () => text),
      after: (ms, fn) => {
        $.clock.after(ms, fn)
      },
      every: (ms, fn) => {
        $.clock.every(ms, fn)
      },
      getSshCommand: () => $.env.get('GIT_SSH_COMMAND'),
      getPlatform: async () => (await $.session.info()).platform ?? 'unknown',
    }
    const io = host
    io.every(POLL_MS, () => {
      void poll(io)
    })
    io.every(REPOS_POLL_MS, () => {
      if (isOpen) void refreshRepos(io, false)
    })
    await $.command.register({
      name: 'sc',
      description: 'Open a source control pane: stage files, see diffs, commit, and push. /sc full fills the window',
    })

    return next(e)
  })

  on('command.run', { command: 'sc' }, async ($, e) => {
    const isFull = e.args.trim() === 'full'
    const opened = await $.ui.open({ id: PANE, title: TITLE, ...(isFull ? { placement: 'full' as const } : {}) })

    if (!opened.isPlaced) {
      return { text: `Could not open the Source Control pane: ${'reason' in opened ? String(opened.reason) : 'no surface draws panes here'}.` }
    }

    isOpen = true
    if (host) {
      await refresh(host)
      // The first read already started the search; else search again on open.
      await (readingRepos ?? refreshRepos(host, true))
    }

    return { text: 'Opened the Source Control pane.' }
  })

  // These two hooks only watch: if one fails, the close or the tool call goes on.
  on('ui.close', { id: PANE }, ($, e, next) => {
    isOpen = false

    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    try {
      return await next(e)
    } finally {
      if (REFRESH_TOOLS.has(String(e.tool))) scheduleRefresh()
    }
  }).catch(($, e, next) => next(e))

  on('turn.complete', ($, e, next) => {
    scheduleRefresh()

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Code } = $.ui.resolve(e)
    const data = await read($, pane)
    const typed = await read($, message)
    const io = host

    if (!io) return <Text dimColor>Source Control is starting.</Text>

    const submit: Submit = text =>
      $.prompt.submit({
        text,
        consent: 'Pressed Commit in the Source Control pane with an empty message',
      })

    // The pane can outlive a reload of this module, which forgets it is
    // open: read the repository afresh, as the code or the folder may differ.
    if (!isOpen) {
      isOpen = true
      scheduleRefresh()
    }

    const snapshot = data.snapshot
    const stagedCount = snapshot?.staged.length ?? 0
    const isEmptyMessage = typed.trim() === ''
    const sessionRoot = data.sessionRoot
    const hasRepoList = sessionRoot !== null && data.repos.length > 1
    const isFull = e.props.placement === 'full'

    /** The session's repository by its folder's name, any other by its path from it. */
    const nameOf = (root: string) =>
      sessionRoot === null || root === sessionRoot
        ? (root.split(/[\\/]/).filter(part => part !== '').at(-1) ?? root)
        : root.slice(sessionRoot.length).replace(/^[\\/]+/, '')

    const header = (
      <Box flexDirection="row" justifyContent="space-between">
        <Text>
          <Text bold>Source Control</Text>
          {snapshot && hasRepoList ? <Text> {nameOf(snapshot.root)}</Text> : null}
          {snapshot ? <Text dimColor> {snapshot.branch}</Text> : null}
        </Text>
        <Box flexDirection="row" gap={1}>
          {isFull ? (
            <Text dimColor>Esc to dock</Text>
          ) : (
            <Button key="expand" label="Expand" onPress={() => $.ui.open({ id: PANE, title: TITLE, placement: 'full' })} />
          )}
          <Button
            key="refresh"
            label="Refresh"
            onPress={async () => {
              await refresh(io)
              await refreshRepos(io, true)
            }}
          />
        </Box>
      </Box>
    )

    // Repositories: those with changes and the one shown; the rest fold.
    const repoList = (() => {
      if (!hasRepoList) return null

      const shownRoot = snapshot?.root ?? sessionRoot
      const isListed = (one: RepoSummary) => data.showsClean || one.changeCount > 0 || one.root === shownRoot
      const listed = data.repos.filter(isListed)
      const cleanCount = data.repos.filter(one => one.changeCount === 0 && one.root !== shownRoot).length

      return (
        <Box flexDirection="column">
          <Text>
            <Text bold>Repositories</Text>
            <Text dimColor> {data.repos.length}</Text>
          </Text>
          {listed.map(one => {
            const isShown = one.root === shownRoot

            return (
              <Box flexDirection="row" gap={1}>
                <Text color="suggestion">{isShown ? '▸' : ' '}</Text>
                <Button key={`repo:${one.root}`} plain onPress={() => chooseRepo(io, one.root)}>
                  <Text bold={isShown}>{nameOf(one.root)}</Text>
                </Button>
                <Box flexGrow={1} />
                <Text dimColor>{one.changeCount > 0 ? String(one.changeCount) : ''}</Text>
              </Box>
            )
          })}
          {cleanCount === 0 ? null : (
            <Box flexDirection="row" justifyContent="space-between">
              <Text dimColor>
                {data.showsClean ? `${cleanCount} with no changes` : `${cleanCount} more with no changes`}
              </Text>
              <Button
                key="repos-clean"
                label={data.showsClean ? 'Hide' : 'Show'}
                onPress={() => io.setPane(now => ({ ...now, showsClean: !now.showsClean }))}
              />
            </Box>
          )}
        </Box>
      )
    })()

    if (data.loadError !== null && snapshot === null) {
      return (
        <Box flexDirection="column" gap={1}>
          {header}
          <Text color="error">There is no git repository here to show.</Text>
          <Text dimColor>{data.loadError}</Text>
        </Box>
      )
    }

    // Push: ↑ commits to send, ↓ commits the upstream has that this
    // branch lacks. Dim when there is nothing to push or no branch.
    const snap = data.snapshot
    const pushLabel = !snap
      ? 'Push'
      : snap.upstream === null
        ? 'Push new branch'
        : `Push ↑${snap.ahead}${snap.behind > 0 ? ` ↓${snap.behind}` : ''}`
    const canPush = !!snap && !snap.isDetached && snap.head !== null && (snap.upstream === null || snap.ahead > 0)
    const pushButton = canPush ? (
      <Button key="push" label={pushLabel} onPress={() => pushNow(io)} />
    ) : (
      <Button key="push" dimColor label={pushLabel} onPress={() => pushNow(io)} />
    )

    const commitBox = (
      <Box flexDirection="column">
        <Input
          key="message"
          rows={3}
          placeholder="Message (leave empty and Claude writes it)"
          value={typed}
          submitLabel="commit"
          onInput={value => io.setMessage(value)}
          onSubmit={value => (value.trim() === '' ? undefined : commitNow(io, submit, value))}
        />
        <Box flexDirection="row" gap={1}>
          {stagedCount === 0 ? (
            <Button key="commit" dimColor label="Commit" onPress={() => commitNow(io, submit, typed)} />
          ) : (
            <Button
              key="commit"
              variant="primary"
              label={isEmptyMessage ? 'Commit with Claude' : 'Commit'}
              onPress={() => commitNow(io, submit, typed)}
            />
          )}
          {pushButton}
          {data.busy !== null ? <Text dimColor>{data.busy}</Text> : null}
        </Box>
        {data.notice ? (
          <Text color={data.notice.tone === 'ok' ? 'success' : data.notice.tone === 'error' ? 'error' : undefined}>
            {data.notice.text}
          </Text>
        ) : null}
      </Box>
    )

    const statusColor = (entry: FileEntry) =>
      entry.status === 'D' || entry.status === '!'
        ? 'error'
        : entry.status === 'M'
          ? 'warning'
          : 'success'

    const countsOf = (entry: FileEntry) =>
      entry.isBinary ? 'binary' : entry.added === null ? '' : `+${entry.added} −${entry.removed ?? 0}`

    const rowOf = (entry: FileEntry, section: Section) => {
      const isSelected = data.selected?.path === entry.path && data.selected.section === section
      const choose = () => select(io, { path: entry.path, section })
      const shown = pathFrom(data.cwdPrefix, entry.path)
      // The status and name are one plain button, so a click shows the diff
      // at once (a click on a link waits to rule out a double-click). The ↗
      // button after it opens the file with a plain click or Enter, which a
      // `file://` link only does with cmd. A deleted file has nothing to open.
      const isGone = entry.status === 'D' || !snapshot
      const openIt = async () => {
        if (!snapshot) return
        const opened = await openFile(io.run, await io.getPlatform(), snapshot.root, entry.path)
        if (!opened.ok) await io.setPane(now => ({ ...now, notice: { tone: 'error', text: opened.error } }))
      }

      return (
        <Box flexDirection="row" gap={1}>
          <Text color="suggestion">{isSelected ? '▸' : ' '}</Text>
          <Button key={`open:${section}:${entry.path}`} plain onPress={choose}>
            <Text color={statusColor(entry)} bold>
              {entry.status}
            </Text>{' '}
            <Text bold={isSelected} strikethrough={isGone}>
              {shown}
            </Text>
          </Button>
          {isGone ? null : <Button key={`file:${section}:${entry.path}`} plain label="↗" onPress={openIt} />}
          {/* Fills the gap, so the ↗ sits by the name and the counts sit right. */}
          <Box flexGrow={1} />
          <Text dimColor>{countsOf(entry)}</Text>
          {section === 'staged' ? (
            <Button key={`unstage:${entry.path}`} label="−" onPress={() => change(io, 'Unstaging…', (run, r, head) => unstage(run, r, head, [entry.path]))} />
          ) : (
            <Button key={`stage:${entry.path}`} label="+" onPress={() => change(io, 'Staging…', (run, r) => stage(run, r, [entry.path]))} />
          )}
        </Box>
      )
    }

    const sectionOf = (section: Section, title: string, entries: readonly FileEntry[]) => (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text>
            <Text bold>{title}</Text>
            <Text dimColor> {entries.length}</Text>
          </Text>
          {entries.length === 0 ? null : section === 'staged' ? (
            <Button key="unstage-all" label="Unstage all" onPress={() => change(io, 'Unstaging…', (run, r, head) => unstageAll(run, r, head))} />
          ) : (
            <Button key="stage-all" label="Stage all" onPress={() => change(io, 'Staging…', (run, r) => stageAll(run, r))} />
          )}
        </Box>
        {entries.map(entry => rowOf(entry, section))}
      </Box>
    )

    const diffArea = (() => {
      const selected = data.selected
      if (!selected) return <Text dimColor>Click a file to see its diff. Click ↗ to open the file.</Text>

      const diff = data.diff
      const where = selected.section === 'staged' ? 'staged' : 'working tree'
      const title = (
        <Text>
          <Text bold>{selected.path}</Text>
          <Text dimColor> {where}</Text>
        </Text>
      )

      if (!diff) return <Box flexDirection="column">{title}<Text dimColor>Reading the diff…</Text></Box>

      const view = diff.view
      const body =
        view.kind === 'hunks' ? (
          <Box flexDirection="column">
            <Code source={view.source} format="diff" path={selected.path} />
            {view.isCut ? <Text dimColor>The diff is cut at {MAX_DIFF_CHARS.toLocaleString('en')} characters.</Text> : null}
          </Box>
        ) : view.kind === 'text' ? (
          <Code source={view.source} />
        ) : view.kind === 'binary' ? (
          <Text>Binary file</Text>
        ) : view.kind === 'error' ? (
          <Text color="error">{view.text}</Text>
        ) : (
          <Text dimColor>{view.text}</Text>
        )

      return (
        <Box flexDirection="column">
          {title}
          {body}
        </Box>
      )
    })()

    const lists = !snapshot ? (
      <Text dimColor>{data.isLoading ? 'Reading the repository…' : 'No data yet. Press Refresh.'}</Text>
    ) : snapshot.staged.length === 0 && snapshot.changes.length === 0 ? (
      <Text dimColor>No changes.</Text>
    ) : (
      <Box flexDirection="column" gap={1}>
        {snapshot.staged.length > 0 ? sectionOf('staged', 'Staged Changes', snapshot.staged) : null}
        {sectionOf('changes', 'Changes', snapshot.changes)}
        {diffArea}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        {header}
        {repoList}
        {commitBox}
        <Box flexDirection="column" overflowY="scroll">
          {lists}
        </Box>
      </Box>
    )
  })
}
