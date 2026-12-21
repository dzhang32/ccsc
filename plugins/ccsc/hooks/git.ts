/**
 * Every git command ccsc runs, and the parsing of their output.
 *
 * The functions take a `Run` callback, so the hooks module passes
 * `$.process.run` and the real-git tests pass a child-process runner.
 *
 * Safety: this file only reads, stages (`git add`), unstages
 * (`git restore --staged`), commits (`git commit`) and pushes (`git push`,
 * on the person's press). It never force-pushes, amends, resets, discards,
 * or skips hooks with `--no-verify`.
 */

import type {
  DiffView,
  FileEntry,
  FileStatus,
  RepoSummary,
  Section,
  Snapshot,
} from '../types'

export type RunInit = { cwd?: string; stdin?: string; timeoutMs?: number; env?: Record<string, string> }

export type RunResult = { exitCode: number; stdout: string; stderr: string }

export type Run = (argv: readonly string[], init?: RunInit) => Promise<RunResult>

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string }

/** The most diff text one file shows, in characters. */
export const MAX_DIFF_CHARS = 90_000

/** The most staged-diff text the commit prompt holds, in characters. */
export const MAX_PROMPT_DIFF_CHARS = 60_000

/** The most untracked files whose lines are counted in one refresh. */
export const MAX_COUNTED_UNTRACKED = 200

/** How long a commit may run, pre-commit hooks included. */
export const COMMIT_TIMEOUT_MS = 5 * 60_000

/** How long a push may run. */
export const PUSH_TIMEOUT_MS = 5 * 60_000

/**
 * The lead of every read: no optional locks (so a read never takes the index
 * lock from a git the person runs) and paths as their own bytes.
 */
const READ = ['git', '--no-optional-locks', '-c', 'core.quotePath=false']

/**
 * The flags of every `git diff`: no colour, no external diff or textconv
 * program, no rename pairs (a rename lists as D and A), and a blank context
 * line keeps its leading space.
 */
const DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
]

const DIFF = [...READ, '-c', 'diff.suppressBlankEmpty=false']

/** The status read of every refresh: branch, ahead and behind, and each path. */
const STATUS = [...READ, 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--no-renames']

/**
 * Per-file commands read a path as a literal name, so a file named `:x` or
 * `*.ts` is that file and not a pathspec pattern.
 */
const LITERAL = '--literal-pathspecs'

/** The whole repository, from its top folder, as a pathspec. */
const WHOLE_REPO = ':/'

/**
 * git's own error text for a failed run: standard error, else standard output.
 */
export function errorOf(argv: readonly string[], ran: RunResult): string {
  const said = (ran.stderr.trim() || ran.stdout.trim()).slice(0, 4000)
  const command = argv.filter(arg => arg !== '--no-optional-locks').join(' ')

  return said === ''
    ? `${command} failed with exit code ${ran.exitCode}.`
    : said
}

async function runGit(
  run: Run,
  argv: readonly string[],
  init: RunInit,
  okCodes: readonly number[] = [0],
): Promise<Outcome<string>> {
  let ran: RunResult

  try {
    ran = await run(argv, init)
  } catch (error) {
    return { ok: false, error: String(error instanceof Error ? error.message : error) }
  }

  return okCodes.includes(ran.exitCode)
    ? { ok: true, value: ran.stdout }
    : { ok: false, error: errorOf(argv, ran) }
}

/**
 * The top folder of the repository that holds `cwd`.
 */
export async function findRoot(run: Run, cwd?: string): Promise<Outcome<string>> {
  const found = await runGit(
    run,
    [...READ, 'rev-parse', '--show-toplevel'],
    cwd === undefined ? {} : { cwd },
  )

  return found.ok ? { ok: true, value: found.value.trim() } : found
}

export type Repo = {
  /** The repository's top folder. */
  root: string
  /** The session folder's place in it, such as `src/` (empty at the top). */
  prefix: string
}

/**
 * The repository that holds `cwd` (the session's folder when absent), and
 * where `cwd` sits in it.
 */
export async function findRepo(run: Run, cwd?: string): Promise<Outcome<Repo>> {
  const found = await runGit(
    run,
    [...READ, 'rev-parse', '--show-toplevel', '--show-prefix'],
    cwd === undefined ? {} : { cwd },
  )
  if (!found.ok) return found

  const [root = '', prefix = ''] = found.value.split('\n')

  return { ok: true, value: { root: root.trim(), prefix: prefix.trim() } }
}

/** One entry of a folder, as `$.fs.list` lists it. */
export type FolderEntry = { name: string; kind: 'file' | 'dir' | 'other' }

/** Lists a folder by its absolute path. */
export type List = (path: string) => Promise<readonly FolderEntry[]>

/**
 * How many folders below the session's repository ccsc looks for other
 * repositories, as VS Code's `git.repositoryScanMaxDepth`: 2 finds
 * `repos/<name>/`.
 */
export const REPO_SCAN_DEPTH = 2

/** Folders the search never lists. */
const SKIPPED_FOLDERS = new Set(['.git', 'node_modules'])

/** The most folders one search lists, so a huge tree stays cheap. */
export const MAX_LISTED_FOLDERS = 500

/** The most repositories the search finds below the session's one. */
export const MAX_NESTED_REPOS = 50

/** A folder below `root`: `root` itself for an empty `rel`. */
export function joinPath(root: string, rel: string): string {
  return rel === '' ? root : `${root.replace(/[\\/]+$/, '')}/${rel}`
}

/**
 * The repositories below `root`, up to `depth` folders down, as paths from
 * `root` such as `repos/app`, sorted. A folder holds a repository when it has
 * a `.git` folder, or a `.git` file (a worktree or a submodule). The search
 * does not look inside a repository it found, follows no link, and skips
 * `.git` and `node_modules`. A folder it cannot list counts as empty, so
 * ignored folders such as `repos/` are searched too.
 */
export async function findNestedRepos(list: List, root: string, depth = REPO_SCAN_DEPTH): Promise<string[]> {
  const found: string[] = []
  let level = ['']
  let listed = 0

  for (let at = 0; at <= depth && level.length > 0; at += 1) {
    const batch = level.slice(0, Math.max(0, MAX_LISTED_FOLDERS - listed))
    listed += batch.length

    const listings = await mapLimited(batch, 8, rel =>
      list(joinPath(root, rel)).catch((): readonly FolderEntry[] => []),
    )
    const next: string[] = []

    batch.forEach((rel, index) => {
      const entries = listings[index] ?? []

      if (at > 0 && entries.some(entry => entry.name === '.git' && entry.kind !== 'other')) {
        found.push(rel)
        return
      }

      if (at === depth) return

      for (const entry of entries) {
        if (entry.kind === 'dir' && !SKIPPED_FOLDERS.has(entry.name)) {
          next.push(rel === '' ? entry.name : `${rel}/${entry.name}`)
        }
      }
    })

    level = next
  }

  return found.sort().slice(0, MAX_NESTED_REPOS)
}

/**
 * One repository's line in the Repositories list: its branch and how many
 * files have changes, staged or not, from one `git status`.
 */
export async function readSummary(run: Run, root: string): Promise<Outcome<RepoSummary>> {
  const status = await runGit(run, STATUS, { cwd: root })
  if (!status.ok) return status

  const parsed = parseStatus(status.value)

  return { ok: true, value: { root, branch: parsed.branch, changeCount: parsed.rows.length } }
}

/**
 * A repository path as seen from the session's folder: `src/a.ts` from
 * `src/` is `a.ts`, and `docs/b.md` from `src/` is `../docs/b.md`.
 */
export function pathFrom(prefix: string, path: string): string {
  const from = prefix.split('/').filter(part => part !== '')
  const to = path.split('/')
  let same = 0

  while (same < from.length && same < to.length - 1 && from[same] === to[same]) same += 1

  return [...from.slice(same).map(() => '..'), ...to.slice(same)].join('/')
}

/**
 * Removes the control characters a drawing refuses: all but tab and newline.
 */
export function cleanText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
}

function letterOf(code: string): FileStatus {
  if (code === 'A') return 'A'
  if (code === 'D') return 'D'
  return 'M'
}

type StatusRow = {
  path: string
  staged: FileStatus | null
  changes: FileStatus | null
}

export type ParsedStatus = {
  branch: string
  head: string | null
  isDetached: boolean
  upstream: string | null
  ahead: number
  behind: number
  rows: StatusRow[]
}

/**
 * Reads `git status --porcelain=v2 -z --branch --no-renames`.
 */
export function parseStatus(stdout: string): ParsedStatus {
  let branch = ''
  let oid: string | null = null
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  const rows: StatusRow[] = []

  for (const record of stdout.split('\0')) {
    if (record === '') continue

    if (record.startsWith('# branch.oid ')) {
      const value = record.slice('# branch.oid '.length)
      oid = value === '(initial)' ? null : value
    } else if (record.startsWith('# branch.head ')) {
      branch = record.slice('# branch.head '.length)
    } else if (record.startsWith('# branch.upstream ')) {
      upstream = record.slice('# branch.upstream '.length)
    } else if (record.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record)
      ahead = Number(match?.[1] ?? 0)
      behind = Number(match?.[2] ?? 0)
    } else if (record.startsWith('1 ')) {
      // 1 XY sub mH mI mW hH hI path
      const parts = record.split(' ')
      const xy = parts[1] ?? '..'
      const path = parts.slice(8).join(' ')
      const x = xy[0] ?? '.'
      const y = xy[1] ?? '.'
      rows.push({
        path,
        staged: x === '.' ? null : letterOf(x),
        changes: y === '.' ? null : letterOf(y),
      })
    } else if (record.startsWith('u ')) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      rows.push({
        path: record.split(' ').slice(10).join(' '),
        staged: null,
        changes: '!',
      })
    } else if (record.startsWith('? ')) {
      rows.push({ path: record.slice(2), staged: null, changes: 'U' })
    }
  }

  const isDetached = branch === '(detached)'
  if (isDetached) {
    branch = oid === null ? 'detached' : `detached at ${oid.slice(0, 7)}`
  }

  return { branch, head: oid, isDetached, upstream, ahead, behind, rows }
}

export type LineCount = { added: number | null; removed: number | null; isBinary: boolean }

/**
 * Reads `git diff --numstat -z` (with `--no-renames`) into counts by path.
 */
export function parseNumstat(stdout: string): Map<string, LineCount> {
  const counts = new Map<string, LineCount>()

  for (const record of stdout.split('\0')) {
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(record)
    if (!match) continue

    const [, added = '-', removed = '-', path = ''] = match
    const isBinary = added === '-' && removed === '-'

    counts.set(path, {
      added: isBinary ? null : Number(added),
      removed: isBinary ? null : Number(removed),
      isBinary,
    })
  }

  return counts
}

function untrackedArgv(path: string): string[] {
  return [...DIFF, 'diff', '--no-index', ...DIFF_FLAGS, '--', '/dev/null', path]
}

async function countUntracked(run: Run, root: string, path: string): Promise<LineCount> {
  const argv = [...untrackedArgv(path)]
  argv.splice(argv.indexOf('--no-index') + 1, 0, '--numstat')

  // `git diff --no-index` exits 1 when the files differ.
  const counted = await runGit(run, argv, { cwd: root }, [0, 1])
  const match = counted.ok ? /^(-|\d+)\t(-|\d+)\t/.exec(counted.value) : null

  if (!match) return { added: null, removed: null, isBinary: false }

  const isBinary = match[1] === '-'

  return {
    added: isBinary ? null : Number(match[1]),
    removed: isBinary ? null : Number(match[2]),
    isBinary,
  }
}

export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0

  async function worker() {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await fn(items[index] as T)
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))

  return results
}

const byPath = (a: FileEntry, b: FileEntry) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0

/**
 * Reads the repository: branch, HEAD, and both lists with their line counts.
 */
export async function readSnapshot(run: Run, root: string): Promise<Outcome<Snapshot>> {
  const init = { cwd: root }

  const [status, stagedNum, changesNum] = await Promise.all([
    runGit(run, STATUS, init),
    runGit(run, [...DIFF, 'diff', '--cached', '--numstat', '-z', ...DIFF_FLAGS], init),
    runGit(run, [...DIFF, 'diff', '--numstat', '-z', ...DIFF_FLAGS], init),
  ])

  if (!status.ok) return status
  if (!stagedNum.ok) return stagedNum
  if (!changesNum.ok) return changesNum

  const parsed = parseStatus(status.value)
  const stagedCounts = parseNumstat(stagedNum.value)
  const changeCounts = parseNumstat(changesNum.value)

  const untracked = parsed.rows
    .filter(row => row.changes === 'U')
    .map(row => row.path)
    .slice(0, MAX_COUNTED_UNTRACKED)

  const untrackedCounts = new Map<string, LineCount>()
  const counted = await mapLimited(untracked, 8, path => countUntracked(run, root, path))
  untracked.forEach((path, index) => {
    const count = counted[index]
    if (count) untrackedCounts.set(path, count)
  })

  const unknown: LineCount = { added: null, removed: null, isBinary: false }
  const staged: FileEntry[] = []
  const changes: FileEntry[] = []

  for (const row of parsed.rows) {
    if (row.staged) {
      staged.push({ path: row.path, status: row.staged, ...(stagedCounts.get(row.path) ?? unknown) })
    }

    if (row.changes) {
      const count =
        row.changes === 'U'
          ? untrackedCounts.get(row.path)
          : changeCounts.get(row.path)

      changes.push({ path: row.path, status: row.changes, ...(count ?? unknown) })
    }
  }

  return {
    ok: true,
    value: {
      root,
      branch: parsed.branch,
      head: parsed.head,
      isDetached: parsed.isDetached,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      staged: staged.sort(byPath),
      changes: changes.sort(byPath),
    },
  }
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

/**
 * Rewrites a hunk's header so its line counts match the lines it now holds.
 */
function recount(header: string, body: readonly string[]): string {
  const match = HUNK_HEADER.exec(header)
  if (!match) return header

  let old = 0
  let now = 0

  for (const line of body) {
    if (line.startsWith('+')) now += 1
    else if (line.startsWith('-')) old += 1
    else if (line.startsWith(' ') || line === '') {
      old += 1
      now += 1
    }
  }

  return `@@ -${match[1]},${old} +${match[3]},${now} @@${match[5] ?? ''}`
}

/**
 * Cuts unified-diff hunks to at most `max` characters, at a line, with every
 * hunk header still true, so the cut text still parses as a diff.
 */
export function cutHunks(source: string, max: number): { source: string; isCut: boolean } {
  if (source.length <= max) return { source, isCut: false }

  const lines = source.split('\n')
  const kept: string[] = []
  let size = 0
  let header: string | null = null
  let headerAt = -1
  let body: string[] = []

  for (const line of lines) {
    if (size + line.length + 1 > max) break

    if (line.startsWith('@@')) {
      if (header !== null) kept[headerAt] = recount(header, body)
      header = line
      headerAt = kept.length
      body = []
    } else {
      body.push(line)
    }

    kept.push(line)
    size += line.length + 1
  }

  if (header !== null) kept[headerAt] = recount(header, body)

  // A header with no body lines draws nothing useful.
  while (kept.length > 0 && (kept[kept.length - 1] ?? '').startsWith('@@')) kept.pop()

  return { source: kept.join('\n'), isCut: true }
}

/**
 * Turns one file's `git diff` output into what the pane shows.
 */
export function viewOfDiff(stdout: string): DiffView {
  const text = cleanText(stdout)

  if (/^Binary files .* differ$/m.test(text) || /^GIT binary patch$/m.test(text)) {
    return { kind: 'binary' }
  }

  const lines = text.split('\n')
  const first = lines.findIndex(line => line.startsWith('@@'))

  if (first === -1) {
    if (/^new file mode /m.test(text)) return { kind: 'note', text: 'Empty file' }
    if (/^deleted file mode /m.test(text)) return { kind: 'note', text: 'Empty file, deleted' }
    if (/^old mode /m.test(text)) return { kind: 'note', text: 'Only the file mode changed' }
    return { kind: 'note', text: 'No changes' }
  }

  const hunks = lines.slice(first).join('\n').replace(/\n+$/, '')

  // A conflicted file's combined diff (`@@@`) is no unified diff: show it plain.
  if (hunks.startsWith('@@@')) return { kind: 'text', source: hunks.slice(0, MAX_DIFF_CHARS) }

  const cut = cutHunks(hunks, MAX_DIFF_CHARS)

  return { kind: 'hunks', source: cut.source, isCut: cut.isCut }
}

/**
 * The diff argv for one file: the staged diff for a staged file, the
 * working-tree diff for a changed one, and the whole file for an untracked one.
 */
export function diffArgv(entry: FileEntry, section: Section): string[] {
  if (section === 'changes' && entry.status === 'U') return untrackedArgv(entry.path)

  return [
    ...DIFF.slice(0, 1),
    LITERAL,
    ...DIFF.slice(1),
    'diff',
    ...(section === 'staged' ? ['--cached'] : []),
    ...DIFF_FLAGS,
    '--',
    entry.path,
  ]
}

/**
 * Reads one file's diff. New and untracked files show all lines as added,
 * deleted files all lines as removed, and binary files as "Binary file".
 */
export async function readFileDiff(
  run: Run,
  root: string,
  entry: FileEntry,
  section: Section,
): Promise<DiffView> {
  const isUntracked = section === 'changes' && entry.status === 'U'
  const read = await runGit(run, diffArgv(entry, section), { cwd: root }, isUntracked ? [0, 1] : [0])

  return read.ok ? viewOfDiff(read.value) : { kind: 'error', text: read.error }
}

/**
 * Reads the whole staged diff, as `git diff --cached` prints it.
 */
export async function readStagedDiff(run: Run, root: string): Promise<Outcome<string>> {
  return runGit(run, [...DIFF, 'diff', '--cached', ...DIFF_FLAGS], { cwd: root })
}

/** Stages files: `git add -A -- <paths>`, which also stages a deletion. */
export function stage(run: Run, root: string, paths: readonly string[]): Promise<Outcome<string>> {
  return runGit(run, ['git', LITERAL, 'add', '-A', '--', ...paths], { cwd: root })
}

/** Stages every change, untracked files included. */
export function stageAll(run: Run, root: string): Promise<Outcome<string>> {
  return runGit(run, ['git', 'add', '-A', '--', WHOLE_REPO], { cwd: root })
}

/**
 * The tree to unstage against: HEAD, or the empty tree before the first
 * commit. `git restore --staged` then works the same in both cases.
 */
async function unstageSource(run: Run, root: string, head: string | null): Promise<Outcome<string>> {
  if (head !== null) return { ok: true, value: 'HEAD' }

  const empty = await runGit(run, ['git', 'hash-object', '-t', 'tree', '/dev/null'], { cwd: root })

  return empty.ok ? { ok: true, value: empty.value.trim() } : empty
}

/**
 * Unstages files: `git restore --staged`, which changes the index only and
 * never the files in the working tree.
 */
export async function unstage(
  run: Run,
  root: string,
  head: string | null,
  paths: readonly string[],
): Promise<Outcome<string>> {
  const source = await unstageSource(run, root, head)
  if (!source.ok) return source

  return runGit(
    run,
    ['git', LITERAL, 'restore', '--staged', `--source=${source.value}`, '--', ...paths],
    { cwd: root },
  )
}

/** Unstages every staged change. The working tree stays as it is. */
export async function unstageAll(run: Run, root: string, head: string | null): Promise<Outcome<string>> {
  const source = await unstageSource(run, root, head)
  if (!source.ok) return source

  return runGit(
    run,
    ['git', 'restore', '--staged', `--source=${source.value}`, '--', WHOLE_REPO],
    { cwd: root },
  )
}

export type PushTarget = {
  branch: string
  head: string | null
  isDetached: boolean
  upstream: string | null
}

/**
 * The environment of a push: git and ssh fail at once in place of asking for
 * a password, which a pane cannot answer. `hasOwnSsh` says the person has an
 * ssh command of their own (`GIT_SSH_COMMAND`), which then stands.
 */
async function pushEnv(run: Run, root: string, hasOwnSsh: boolean): Promise<Record<string, string>> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' }
  if (hasOwnSsh) return env

  // A `core.sshCommand` in git's config also stands.
  const configured = await runGit(run, [...READ, 'config', '--get', 'core.sshCommand'], { cwd: root }, [0, 1])
  if (configured.ok && configured.value.trim() === '') env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'

  return env
}

/**
 * Pushes the current branch: `git push` when it has an upstream, else
 * `git push --set-upstream <remote> <branch>`, the remote being `origin` or
 * the only one. Hooks run as usual, and it never forces. Answers where it
 * pushed to, such as `origin/main`.
 */
export async function push(run: Run, root: string, target: PushTarget, hasOwnSsh: boolean): Promise<Outcome<string>> {
  if (target.isDetached) return { ok: false, error: 'HEAD is on no branch. Check out a branch to push it.' }
  if (target.head === null) return { ok: false, error: 'This branch has no commits to push yet.' }

  let argv: string[]
  let destination: string

  if (target.upstream !== null) {
    argv = ['git', 'push']
    destination = target.upstream
  } else {
    const listed = await runGit(run, [...READ, 'remote'], { cwd: root })
    if (!listed.ok) return listed

    const remotes = listed.value.split('\n').map(name => name.trim()).filter(name => name !== '')
    const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined

    if (remote === undefined) {
      return {
        ok: false,
        error:
          remotes.length === 0
            ? 'This repository has no remote. Add one with `git remote add origin <url>`, then push.'
            : `This repository has several remotes and none is named origin (${remotes.join(', ')}). Set an upstream with \`git push -u <remote> ${target.branch}\`.`,
      }
    }

    argv = ['git', 'push', '--set-upstream', remote, target.branch]
    destination = `${remote}/${target.branch}`
  }

  const env = await pushEnv(run, root, hasOwnSsh)
  const pushed = await runGit(run, argv, { cwd: root, env, timeoutMs: PUSH_TIMEOUT_MS })

  return pushed.ok ? { ok: true, value: destination } : pushed
}

export type Commit = { hash: string; short: string; subject: string }

async function describeCommit(run: Run, root: string, rev: string): Promise<Outcome<Commit>> {
  const read = await runGit(run, [...READ, 'log', '-1', '--format=%H%x00%h%x00%s', rev, '--'], { cwd: root })
  if (!read.ok) return read

  const [hash = '', short = '', subject = ''] = read.value.replace(/\n$/, '').split('\0')

  return { ok: true, value: { hash, short, subject } }
}

/**
 * Commits what is staged with the person's message: `git commit -F -`.
 * Hooks run as usual.
 */
export async function commit(run: Run, root: string, message: string): Promise<Outcome<Commit>> {
  const made = await runGit(run, ['git', 'commit', '-F', '-'], {
    cwd: root,
    stdin: message,
    timeoutMs: COMMIT_TIMEOUT_MS,
  })

  if (!made.ok) return made

  return describeCommit(run, root, 'HEAD')
}

/**
 * The commit that HEAD moved to, if HEAD moved by a new commit on top of the
 * old one, and not by a checkout or a reset.
 */
export async function newCommitSince(
  run: Run,
  root: string,
  oldHead: string | null,
  newHead: string | null,
): Promise<Commit | null> {
  if (newHead === null || newHead === oldHead) return null

  const parents = await runGit(run, [...READ, 'rev-list', '--parents', '-n', '1', newHead, '--'], { cwd: root })
  if (!parents.ok) return null

  const [, ...ids] = parents.value.trim().split(' ')
  const isOnTop = oldHead === null ? ids.length === 0 : ids.includes(oldHead)
  if (!isOnTop) return null

  const described = await describeCommit(run, root, newHead)

  return described.ok ? described.value : null
}

/**
 * One file as a line of the commit prompt: `M  src/a.ts (+3 -1)`.
 */
function promptLineOf(entry: FileEntry): string {
  const counts = entry.isBinary
    ? ' (binary)'
    : entry.added === null
      ? ''
      : ` (+${entry.added} -${entry.removed ?? 0})`

  return `${entry.status}  ${entry.path}${counts}`
}

/** A path as one shell word. */
export function shellWord(text: string): string {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * The prompt that asks Claude to write the message and commit only what is
 * staged. `repoRoot` names a repository other than the session's, which
 * Claude's shell is not in: the prompt then says `git -C <repoRoot> commit`.
 */
export function commitPrompt(staged: readonly FileEntry[], diff: string, repoRoot?: string): string {
  const git = repoRoot === undefined ? 'git' : `git -C ${shellWord(repoRoot)}`
  const isTooLong = diff.length > MAX_PROMPT_DIFF_CHARS
  const longestTicks = Math.max(0, ...(diff.match(/`+/g) ?? []).map(run => run.length))
  const fence = '`'.repeat(Math.max(3, longestTicks + 1))

  const diffPart = isTooLong
    ? [
        `The staged diff is ${diff.length} characters long, too long to include here.`,
        `Run \`${git} diff --cached\` to read it.`,
      ].join(' ')
    : [`Staged diff (\`${git} diff --cached\`):`, '', `${fence}diff`, diff.replace(/\n$/, ''), fence].join('\n')

  return [
    'Write a concise commit message for the staged changes below. Then commit only the staged changes.',
    ...(repoRoot === undefined ? [] : ['', `The changes are in the repository at \`${repoRoot}\`, not the one your shell is in.`]),
    '',
    `- Run \`${git} commit\` with your message. Do not add \`-a\`, \`--all\`, \`--amend\`, \`--no-verify\`, or file paths.`,
    '- Do not stage, unstage, or edit any file.',
    '- Do not push.',
    '- If the commit fails, stop and tell me the error. Do not try to fix it.',
    '',
    `Staged files (${staged.length}):`,
    ...staged.map(promptLineOf),
    '',
    diffPart,
  ].join('\n')
}

/**
 * A cheap fingerprint of the repository's state, for polling: the session's
 * repository and the session folder's place in it, then for the repository
 * the pane shows (`shownRoot`, else the session's) its `git status` and its
 * unstaged line counts (which change when a modified file changes again).
 */
export async function readFingerprint(run: Run, shownRoot?: string | null): Promise<string> {
  const repo = await findRepo(run)
  if (!repo.ok) return `error:${repo.error}`

  const root = shownRoot ?? repo.value.root
  const init = { cwd: root }
  const [status, numstat] = await Promise.all([
    runGit(run, STATUS, init),
    runGit(run, [...DIFF, 'diff', '--numstat', '-z', ...DIFF_FLAGS], init),
  ])

  return [
    repo.value.root,
    repo.value.prefix,
    root,
    status.ok ? status.value : `error:${status.error}`,
    numstat.ok ? numstat.value : `error:${numstat.error}`,
  ].join('\u0001')
}

/** The app the ↗ opens a file in on macOS, before the file's default app. */
export const EDITOR_APP = 'Visual Studio Code'

/** The operating system, as `$.session.info()` names it. */
export type Platform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'

/**
 * The commands that open a file, in the order to try them: VS Code first,
 * then the file's default app.
 */
export function openCommands(platform: Platform, absolute: string): string[][] {
  switch (platform) {
    case 'macos':
      return [['open', '-a', EDITOR_APP, absolute], ['open', absolute]]
    case 'windows':
      return [['code', absolute], ['explorer.exe', absolute]]
    case 'wsl':
      return [['code', absolute], ['wslview', absolute], ['xdg-open', absolute]]
    default:
      return [['code', absolute], ['xdg-open', absolute]]
  }
}

/**
 * Opens a file in the repository: in VS Code where it is installed, else in
 * the file's default app. A plain click on ↗ runs this.
 */
export async function openFile(run: Run, platform: Platform, root: string, path: string): Promise<Outcome<null>> {
  const absolute = `${root.replace(/[\\/]+$/, '')}/${path}`
  let error = 'No command could open the file.'

  for (const argv of openCommands(platform, absolute)) {
    try {
      const ran = await run(argv)
      // explorer.exe exits 1 even when it opens the file.
      if (ran.exitCode === 0 || argv[0] === 'explorer.exe') return { ok: true, value: null }
      error = errorOf(argv, ran)
    } catch (thrown) {
      // The command is not installed: try the next one.
      error = `${argv[0]}: ${String(thrown instanceof Error ? thrown.message : thrown)}`
    }
  }

  return { ok: false, error }
}
