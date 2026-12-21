/**
 * ccsc's data types and its `$.state` contract.
 */

/**
 * A file's status letter: M modified, A added, D deleted, U untracked, ! conflict.
 */
export type FileStatus = 'M' | 'A' | 'D' | 'U' | '!'

/**
 * The list a file is in: "Staged Changes" or "Changes".
 */
export type Section = 'staged' | 'changes'

/**
 * One file in a list, with its line counts. A count is null when it is not known.
 */
export type FileEntry = {
  path: string
  status: FileStatus
  added: number | null
  removed: number | null
  isBinary: boolean
}

/**
 * The repository as one read of `git status` saw it.
 */
export type Snapshot = {
  root: string
  branch: string
  /** The full HEAD commit id, or null before the first commit. */
  head: string | null
  /** True when HEAD is on no branch. */
  isDetached: boolean
  /** The branch's upstream, such as `origin/main`, or null when it has none. */
  upstream: string | null
  /** Commits on the branch that the upstream does not have. */
  ahead: number
  /** Commits on the upstream that the branch does not have. */
  behind: number
  staged: FileEntry[]
  changes: FileEntry[]
}

/**
 * What the diff area shows for one file.
 */
export type DiffView =
  | { kind: 'hunks'; source: string; isCut: boolean }
  | { kind: 'text'; source: string }
  | { kind: 'binary' }
  | { kind: 'note'; text: string }
  | { kind: 'error'; text: string }

/**
 * One repository in the Repositories list.
 */
export type RepoSummary = {
  /** The repository's top folder. */
  root: string
  branch: string
  /** How many files have changes, staged or not. */
  changeCount: number
}

export type Selection = { path: string; section: Section }

export type Notice = { tone: 'ok' | 'error' | 'info'; text: string }

/**
 * Everything the pane draws, except the commit message.
 */
export type PaneData = {
  snapshot: Snapshot | null
  /** Set when the repository cannot be read, with git's output. */
  loadError: string | null
  isLoading: boolean
  selected: Selection | null
  diff: (Selection & { view: DiffView }) | null
  notice: Notice | null
  /** What runs now, such as "Committing…". */
  busy: string | null
  /** The session folder's place in the repository, such as `src/`. */
  cwdPrefix: string
  /**
   * The session's repository, then the repositories found below it. The
   * Repositories list shows only when there are two or more.
   */
  repos: RepoSummary[]
  /** The top folder of the session's repository, once read. */
  sessionRoot: string | null
  /** The repository picked in the list, or null for the session's. */
  chosenRoot: string | null
  /** True when the list also shows the repositories with no changes. */
  showsClean: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'ccsc': {
      pane: Shaped<PaneData>
      message: string
    }
  }
}
