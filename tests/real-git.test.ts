/**
 * Runs ccsc's git module against real git, in a new repository for each
 * test. Run with `node --test tests/`.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'

import {
  commit,
  commitPrompt,
  findNestedRepos,
  findRepo,
  newCommitSince,
  openCommands,
  openFile,
  pathFrom,
  push,
  readFileDiff,
  readSnapshot,
  readStagedDiff,
  readSummary,
  stage,
  stageAll,
  unstage,
  unstageAll,
} from '../plugins/ccsc/hooks/git.ts'
import type { List, Run } from '../plugins/ccsc/hooks/git.ts'

/** Every argv the module ran, to check what it never runs. */
const ran: string[][] = []

/** Runs a command; the tests' own setup uses it unrecorded. */
const rawRun: Run = (argv, init = {}) =>
  new Promise((resolve, reject) => {
    const [command = 'git', ...args] = argv
    // stdin is a pipe only when there is input to send. A pipe that git
    // never reads can close before the write, which throws EPIPE on Linux.
    const hasInput = init.stdin !== undefined
    const child = spawn(command, args, {
      cwd: init.cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...init.env },
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => (stdout += chunk))
    child.stderr.on('data', chunk => (stderr += chunk))
    child.on('error', reject)
    child.on('close', code => resolve({ exitCode: code ?? 1, stdout, stderr }))
    if (hasInput) {
      // A command may exit without reading all of its input.
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(init.stdin)
    }
  })

/** What the module under test runs: recorded, then run. */
const run: Run = (argv, init) => {
  ran.push([...argv])
  return rawRun(argv, init)
}

let root = ''

async function git(...args: string[]): Promise<string> {
  const done = await rawRun(['git', ...args], { cwd: root })
  assert.equal(done.exitCode, 0, done.stderr)
  return done.stdout
}

function write(path: string, text: string | Buffer) {
  writeFileSync(join(root, path), text)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ccsc-'))
  await git('init', '-q', '-b', 'main')
  await git('config', 'user.email', 'test@example.com')
  await git('config', 'user.name', 'Test')
  await git('config', 'commit.gpgsign', 'false')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

async function snapshotOf() {
  const read = await readSnapshot(run, root)
  assert.ok(read.ok, read.ok ? '' : read.error)
  return read.value
}

async function seed() {
  write('keep.txt', 'one\ntwo\nthree\n')
  write('gone.txt', 'old line 1\nold line 2\n')
  write('image.bin', Buffer.from([0, 1, 2, 3, 0, 255]))
  await git('add', '-A')
  await git('commit', '-q', '-m', 'seed')
}

test('lists staged and unstaged files with status letters and counts', async () => {
  await seed()
  write('keep.txt', 'one\nTWO\nthree\nfour\n')
  unlinkSync(join(root, 'gone.txt'))
  write('staged-new.txt', 'a\nb\nc\n')
  await git('add', 'staged-new.txt')
  mkdirSync(join(root, 'dir'))
  write('dir/with space.txt', 'x\ny\n')

  const snap = await snapshotOf()

  assert.equal(snap.branch, 'main')
  assert.match(snap.head ?? '', /^[0-9a-f]{40}$/)
  assert.deepEqual(snap.staged, [
    { path: 'staged-new.txt', status: 'A', added: 3, removed: 0, isBinary: false },
  ])
  assert.deepEqual(snap.changes, [
    { path: 'dir/with space.txt', status: 'U', added: 2, removed: 0, isBinary: false },
    { path: 'gone.txt', status: 'D', added: 0, removed: 2, isBinary: false },
    { path: 'keep.txt', status: 'M', added: 2, removed: 1, isBinary: false },
  ])
})

test('a modified file shows a normal diff, staged and unstaged apart', async () => {
  await seed()
  write('keep.txt', 'one\nTWO\nthree\n')
  await git('add', 'keep.txt')
  write('keep.txt', 'one\nTWO\nthree\nfour\n')

  const snap = await snapshotOf()
  const staged = snap.staged.find(one => one.path === 'keep.txt')
  const changed = snap.changes.find(one => one.path === 'keep.txt')
  assert.ok(staged && changed)

  const stagedView = await readFileDiff(run, root, staged, 'staged')
  assert.equal(stagedView.kind, 'hunks')
  assert.ok(stagedView.kind === 'hunks')
  assert.match(stagedView.source, /^@@ /)
  assert.match(stagedView.source, /^-two$/m)
  assert.match(stagedView.source, /^\+TWO$/m)
  assert.doesNotMatch(stagedView.source, /four/)

  const changedView = await readFileDiff(run, root, changed, 'changes')
  assert.ok(changedView.kind === 'hunks')
  assert.match(changedView.source, /^\+four$/m)
  assert.doesNotMatch(changedView.source, /^-two$/m)
})

test('an untracked file shows the whole file as added lines', async () => {
  await seed()
  write('fresh.ts', 'const a = 1\nconst b = 2\n')

  const entry = (await snapshotOf()).changes.find(one => one.path === 'fresh.ts')
  assert.ok(entry)
  assert.equal(entry.status, 'U')

  const view = await readFileDiff(run, root, entry, 'changes')
  assert.deepEqual(view, {
    kind: 'hunks',
    source: '@@ -0,0 +1,2 @@\n+const a = 1\n+const b = 2',
    isCut: false,
  })
})

test('a newly added (staged) file shows the whole file as added lines', async () => {
  await seed()
  write('added.md', '# Title\n\nBody\n')
  await stage(run, root, ['added.md'])

  const entry = (await snapshotOf()).staged.find(one => one.path === 'added.md')
  assert.ok(entry)
  assert.equal(entry.status, 'A')

  const view = await readFileDiff(run, root, entry, 'staged')
  assert.deepEqual(view, {
    kind: 'hunks',
    source: '@@ -0,0 +1,3 @@\n+# Title\n+\n+Body',
    isCut: false,
  })
})

test('a deleted file shows the whole old file as removed lines', async () => {
  await seed()
  unlinkSync(join(root, 'gone.txt'))

  const unstagedEntry = (await snapshotOf()).changes.find(one => one.path === 'gone.txt')
  assert.ok(unstagedEntry)
  assert.equal(unstagedEntry.status, 'D')
  const expected = { kind: 'hunks', source: '@@ -1,2 +0,0 @@\n-old line 1\n-old line 2', isCut: false }
  assert.deepEqual(await readFileDiff(run, root, unstagedEntry, 'changes'), expected)

  await stage(run, root, ['gone.txt'])
  const stagedEntry = (await snapshotOf()).staged.find(one => one.path === 'gone.txt')
  assert.ok(stagedEntry)
  assert.equal(stagedEntry.status, 'D')
  assert.deepEqual(await readFileDiff(run, root, stagedEntry, 'staged'), expected)
})

test('a binary file shows "Binary file" in every case', async () => {
  await seed()
  write('image.bin', Buffer.from([9, 0, 8, 0, 7]))
  write('new.bin', Buffer.from([0, 0, 1, 2]))

  let snap = await snapshotOf()
  const modified = snap.changes.find(one => one.path === 'image.bin')
  const untracked = snap.changes.find(one => one.path === 'new.bin')
  assert.ok(modified && untracked)
  assert.equal(modified.isBinary, true)
  assert.equal(untracked.isBinary, true)
  assert.deepEqual(await readFileDiff(run, root, modified, 'changes'), { kind: 'binary' })
  assert.deepEqual(await readFileDiff(run, root, untracked, 'changes'), { kind: 'binary' })

  await stageAll(run, root)
  snap = await snapshotOf()
  for (const entry of snap.staged) {
    assert.deepEqual(await readFileDiff(run, root, entry, 'staged'), { kind: 'binary' })
  }
})

test('an empty new file shows a note in place of a diff', async () => {
  await seed()
  write('empty.txt', '')
  const entry = (await snapshotOf()).changes.find(one => one.path === 'empty.txt')
  assert.ok(entry)
  assert.deepEqual(await readFileDiff(run, root, entry, 'changes'), { kind: 'note', text: 'Empty file' })
})

test('a file name with pathspec magic is staged as that file alone', async () => {
  await seed()
  write(':odd*.txt', 'odd\n')
  write('other.txt', 'other\n')

  const staged = await stage(run, root, [':odd*.txt'])
  assert.ok(staged.ok, staged.ok ? '' : staged.error)

  const snap = await snapshotOf()
  assert.deepEqual(snap.staged.map(one => one.path), [':odd*.txt'])
  assert.ok(snap.changes.some(one => one.path === 'other.txt'))
})

test('stage, unstage, stage all and unstage all change the index only', async () => {
  await seed()
  write('keep.txt', 'changed\n')
  write('fresh.txt', 'fresh\n')

  await stage(run, root, ['keep.txt'])
  assert.deepEqual((await snapshotOf()).staged.map(one => one.path), ['keep.txt'])

  const snap = await snapshotOf()
  await unstage(run, root, snap.head, ['keep.txt'])
  assert.deepEqual((await snapshotOf()).staged, [])

  await stageAll(run, root)
  assert.deepEqual((await snapshotOf()).staged.map(one => one.path), ['fresh.txt', 'keep.txt'])

  await unstageAll(run, root, (await snapshotOf()).head)
  const after = await snapshotOf()
  assert.deepEqual(after.staged, [])
  assert.deepEqual(after.changes.map(one => `${one.status} ${one.path}`), ['U fresh.txt', 'M keep.txt'])
  assert.equal(await git('show', ':keep.txt'), 'one\ntwo\nthree\n')
})

test('unstaging works before the first commit, and keeps the files', async () => {
  write('a.txt', 'a\n')
  write('b.txt', 'b\n')
  await stageAll(run, root)
  write('a.txt', 'a changed\n')

  let snap = await snapshotOf()
  assert.equal(snap.head, null)
  const one = await unstage(run, root, snap.head, ['a.txt'])
  assert.ok(one.ok, one.ok ? '' : one.error)
  snap = await snapshotOf()
  assert.deepEqual(snap.staged.map(entry => entry.path), ['b.txt'])

  const all = await unstageAll(run, root, snap.head)
  assert.ok(all.ok, all.ok ? '' : all.error)
  snap = await snapshotOf()
  assert.deepEqual(snap.staged, [])
  assert.deepEqual(snap.changes.map(entry => `${entry.status} ${entry.path}`), ['U a.txt', 'U b.txt'])
})

test('commit commits only what is staged and names the new commit', async () => {
  await seed()
  write('keep.txt', 'staged\n')
  write('fresh.txt', 'not staged\n')
  await stage(run, root, ['keep.txt'])
  const before = (await snapshotOf()).head

  const made = await commit(run, root, 'Change keep.txt\n\nBody line.')
  assert.ok(made.ok, made.ok ? '' : made.error)
  assert.equal(made.value.subject, 'Change keep.txt')
  assert.match(made.value.short, /^[0-9a-f]{7,}$/)

  const after = await snapshotOf()
  assert.deepEqual(after.staged, [])
  assert.deepEqual(after.changes.map(one => one.path), ['fresh.txt'])
  assert.equal(await git('log', '-1', '--format=%B'), 'Change keep.txt\n\nBody line.\n\n')

  const seen = await newCommitSince(run, root, before, after.head)
  assert.equal(seen?.short, made.value.short)
})

test('a failing pre-commit hook fails the commit with its output', async () => {
  await seed()
  write('keep.txt', 'staged\n')
  await stage(run, root, ['keep.txt'])
  writeFileSync(join(root, '.git/hooks/pre-commit'), '#!/bin/sh\necho "lint failed: keep.txt" >&2\nexit 1\n', { mode: 0o755 })

  const made = await commit(run, root, 'Should fail')
  assert.equal(made.ok, false)
  assert.ok(!made.ok)
  assert.match(made.error, /lint failed: keep\.txt/)
})

test('a commit with nothing staged fails with git\'s message', async () => {
  await seed()
  const made = await commit(run, root, 'Nothing')
  assert.ok(!made.ok)
  assert.match(made.error, /nothing (added )?to commit|no changes added/)
})

test('a checkout is not taken for a new commit', async () => {
  await seed()
  const first = (await snapshotOf()).head
  write('keep.txt', 'two\n')
  await git('commit', '-qam', 'second')
  const second = (await snapshotOf()).head
  await git('checkout', '-q', '--detach', first ?? '')

  assert.equal(await newCommitSince(run, root, second, first), null)
})

test('the commit prompt holds the staged files and the staged diff', async () => {
  await seed()
  write('keep.txt', 'one\nTWO\nthree\n')
  write('notes.md', '```\ncode\n```\n')
  await stageAll(run, root)

  const snap = await snapshotOf()
  const diff = await readStagedDiff(run, root)
  assert.ok(diff.ok)
  const prompt = commitPrompt(snap.staged, diff.value)

  assert.match(prompt, /Write a concise commit message/)
  assert.match(prompt, /commit only the staged changes/)
  assert.match(prompt, /Do not stage, unstage, or edit any file\./)
  assert.match(prompt, /^M {2}keep\.txt \(\+1 -1\)$/m)
  assert.match(prompt, /^A {2}notes\.md \(\+3 -0\)$/m)
  assert.match(prompt, /^````diff$/m)
  assert.ok(prompt.includes(diff.value.trimEnd()))
})

test('findRepo gives the top folder and the session folder\'s place in it', async () => {
  await seed()
  mkdirSync(join(root, 'src', 'deep'), { recursive: true })

  const top = await findRepo(run, root)
  assert.ok(top.ok)
  assert.equal(top.value.prefix, '')

  const deep = await findRepo(run, join(root, 'src', 'deep'))
  assert.ok(deep.ok)
  assert.equal(deep.value.prefix, 'src/deep/')
  assert.equal(deep.value.root, top.value.root)
})

test('pathFrom gives a repository path as seen from the session folder', () => {
  assert.equal(pathFrom('', 'src/a.ts'), 'src/a.ts')
  assert.equal(pathFrom('src/', 'src/a.ts'), 'a.ts')
  assert.equal(pathFrom('src/', 'docs/b.md'), '../docs/b.md')
  assert.equal(pathFrom('src/deep/', 'src/c.ts'), '../c.ts')
  assert.equal(pathFrom('src/', 'src'), '../src')
})

/** A new bare repository to push to, added as `origin` (or `name`). */
async function addRemote(name = 'origin'): Promise<string> {
  const remote = mkdtempSync(join(tmpdir(), 'ccsc-remote-'))
  await rawRun(['git', 'init', '-q', '--bare', '-b', 'main', remote], {})
  await git('remote', 'add', name, remote)
  return remote
}

async function snapshotNow() {
  const read = await readSnapshot(run, root)
  assert.ok(read.ok, read.ok ? '' : read.error)
  return read.value
}

/** Lists a folder as `$.fs.list` does: a link is `other`. */
const list: List = async path =>
  readdirSync(path, { withFileTypes: true }).map(entry => ({
    name: entry.name,
    kind: entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other',
  }))

test('findNestedRepos finds repositories two folders down, ignored ones too', async () => {
  write('.gitignore', 'repos/\n')
  for (const name of ['repos', 'repos/app', 'repos/app/sub', 'node_modules', 'node_modules/pkg', 'a', 'a/b', 'a/b/c']) {
    mkdirSync(join(root, name))
  }
  // A repository with its own nested one, which the search does not enter.
  await rawRun(['git', 'init', '-q', '-b', 'main', join(root, 'repos/app')])
  await rawRun(['git', 'init', '-q', '-b', 'main', join(root, 'repos/app/sub')])
  // A .git file, as a worktree or a submodule has.
  mkdirSync(join(root, 'repos/linked'))
  write('repos/linked/.git', 'gitdir: /somewhere/else\n')
  // Not searched: node_modules, and three folders down.
  await rawRun(['git', 'init', '-q', '-b', 'main', join(root, 'node_modules/pkg')])
  await rawRun(['git', 'init', '-q', '-b', 'main', join(root, 'a/b/c')])

  assert.deepEqual(await findNestedRepos(list, root), ['repos/app', 'repos/linked'])
  assert.deepEqual(await findNestedRepos(list, root, 3), ['a/b/c', 'repos/app', 'repos/linked'])
  // A folder that cannot be listed counts as empty.
  assert.deepEqual(await findNestedRepos(async () => Promise.reject(new Error('EACCES')), root), [])
})

test('readSummary gives the branch and the number of changed files', async () => {
  await seed()
  write('keep.txt', 'changed\n')
  write('new.txt', 'new\n')
  await git('add', 'new.txt')
  write('new.txt', 'new again\n')
  write('untracked.txt', 'u\n')

  const read = await readSummary(run, root)
  assert.ok(read.ok, read.ok ? '' : read.error)
  // new.txt is staged and changed again, but it is one file.
  assert.deepEqual(read.value, { root, branch: 'main', changeCount: 3 })
})

test('the commit prompt for another repository says git -C with its path', async () => {
  await seed()
  write('keep.txt', 'one\nTWO\nthree\n')
  await git('add', 'keep.txt')

  const snap = await snapshotOf()
  const diff = await readStagedDiff(run, root)
  assert.ok(diff.ok)

  const prompt = commitPrompt(snap.staged, diff.value, '/work/my repos/app')
  assert.match(prompt, /Run `git -C '\/work\/my repos\/app' commit` with your message\./)
  assert.match(prompt, /The changes are in the repository at `\/work\/my repos\/app`/)

  // The session's own repository: a plain git commit, as before.
  assert.match(commitPrompt(snap.staged, diff.value), /Run `git commit` with your message\./)
})

test('push publishes a branch with no upstream, then pushes new commits', async () => {
  await seed()
  const remote = await addRemote()
  try {
    const first = await snapshotNow()
    assert.equal(first.upstream, null)

    const published = await push(run, root, first, false)
    assert.deepEqual(published, { ok: true, value: 'origin/main' })
    assert.deepEqual(ran.at(-1), ['git', 'push', '--set-upstream', 'origin', 'main'])

    const after = await snapshotNow()
    assert.equal(after.upstream, 'origin/main')
    assert.equal(after.ahead, 0)

    write('keep.txt', 'changed\n')
    await git('commit', '-q', '-am', 'two')
    const ahead = await snapshotNow()
    assert.equal(ahead.ahead, 1)
    assert.equal(ahead.behind, 0)

    const pushed = await push(run, root, ahead, false)
    assert.deepEqual(pushed, { ok: true, value: 'origin/main' })
    assert.deepEqual(ran.at(-1), ['git', 'push'])
    assert.equal((await snapshotNow()).ahead, 0)

    const remoteHead = await rawRun(['git', 'rev-parse', 'main'], { cwd: remote })
    assert.equal(remoteHead.stdout.trim(), ahead.head)
  } finally {
    rmSync(remote, { recursive: true, force: true })
  }
})

test('push never forces: a branch behind its upstream gets git\'s rejection', async () => {
  await seed()
  const remote = await addRemote()
  try {
    await git('push', '-q', '-u', 'origin', 'main')
    // The remote moves on; the local branch makes its own commit.
    const other = mkdtempSync(join(tmpdir(), 'ccsc-other-'))
    await rawRun(['git', 'clone', '-q', remote, other], {})
    writeFileSync(join(other, 'theirs.txt'), 'theirs\n')
    await rawRun(['git', 'add', '-A'], { cwd: other })
    await rawRun(['git', '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-q', '-m', 'theirs'], { cwd: other })
    await rawRun(['git', 'push', '-q'], { cwd: other })
    rmSync(other, { recursive: true, force: true })

    write('keep.txt', 'mine\n')
    await git('commit', '-q', '-am', 'mine')
    await git('fetch', '-q')
    const diverged = await snapshotNow()
    assert.equal(diverged.ahead, 1)
    assert.equal(diverged.behind, 1)

    const pushed = await push(run, root, diverged, false)
    assert.equal(pushed.ok, false)
    assert.match(pushed.ok ? '' : pushed.error, /rejected/)
  } finally {
    rmSync(remote, { recursive: true, force: true })
  }
})

test('push explains a missing remote, a detached HEAD and an unborn branch', async () => {
  const unborn = await snapshotNow()
  const none = await push(run, root, unborn, false)
  assert.match(none.ok ? '' : none.error, /no commits/)

  await seed()
  const noRemote = await push(run, root, await snapshotNow(), false)
  assert.match(noRemote.ok ? '' : noRemote.error, /no remote/)

  await git('checkout', '-q', '--detach')
  const detached = await push(run, root, await snapshotNow(), false)
  assert.match(detached.ok ? '' : detached.error, /no branch/)
})

test('push fails at once in place of asking for a password', async () => {
  await seed()
  await git('remote', 'add', 'origin', 'https://127.0.0.1:9/nobody/nothing.git')
  const started = Date.now()
  const pushed = await push(run, root, await snapshotNow(), false)
  assert.equal(pushed.ok, false)
  assert.ok(Date.now() - started < 20_000)
})

test('openCommands tries VS Code, then the default app, on each platform', () => {
  assert.deepEqual(openCommands('macos', '/r/a.ts'), [['open', '-a', 'Visual Studio Code', '/r/a.ts'], ['open', '/r/a.ts']])
  assert.deepEqual(openCommands('linux', '/r/a.ts'), [['code', '/r/a.ts'], ['xdg-open', '/r/a.ts']])
  assert.deepEqual(openCommands('wsl', '/r/a.ts'), [['code', '/r/a.ts'], ['wslview', '/r/a.ts'], ['xdg-open', '/r/a.ts']])
  assert.deepEqual(openCommands('windows', 'C:/r/a.ts'), [['code', 'C:/r/a.ts'], ['explorer.exe', 'C:/r/a.ts']])
  assert.deepEqual(openCommands('unknown', '/r/a.ts'), [['code', '/r/a.ts'], ['xdg-open', '/r/a.ts']])
})

test('openFile moves on when a command is missing, and says why when none works', async () => {
  const tried: string[][] = []
  const missingCode: Run = async argv => {
    tried.push([...argv])
    if (argv[0] === 'code') throw new Error('spawn code ENOENT')
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  assert.deepEqual(await openFile(missingCode, 'linux', '/r/', 'a.ts'), { ok: true, value: null })
  assert.deepEqual(tried, [['code', '/r/a.ts'], ['xdg-open', '/r/a.ts']])

  const nothing: Run = async argv => {
    if (argv[0] === 'code') throw new Error('spawn code ENOENT')
    return { exitCode: 4, stdout: '', stderr: 'xdg-open: no method available for opening' }
  }
  const failed = await openFile(nothing, 'linux', '/r', 'a.ts')
  assert.equal(failed.ok, false)
  assert.match(failed.ok ? '' : failed.error, /no method available/)

  // explorer.exe exits 1 even when it opens the file.
  const explorer: Run = async argv => {
    if (argv[0] === 'code') throw new Error('not found')
    return { exitCode: 1, stdout: '', stderr: '' }
  }
  assert.deepEqual(await openFile(explorer, 'windows', 'C:/r', 'a.ts'), { ok: true, value: null })
})

test('the module never runs a command outside stage, unstage, commit, push and reads', () => {
  const forbidden = ['reset', 'checkout', 'stash', 'clean', 'rm', '--amend', '--no-verify', '--hard', '--force', '--force-with-lease', '-f', '--delete', '--mirror', '--all', '--tags']
  const allowed = ['add', 'commit', 'config', 'diff', 'hash-object', 'log', 'push', 'remote', 'restore', 'rev-list', 'rev-parse', 'status']
  const subcommandOf = (argv: readonly string[]) =>
    argv.find((arg, index) => index > 0 && /^[a-z][a-z-]*$/.test(arg) && argv[index - 1] !== '-c')

  assert.ok(ran.length > 0)
  assert.deepEqual(ran.filter(argv => argv.some(arg => forbidden.includes(arg))), [])
  for (const argv of ran) {
    assert.ok(allowed.includes(subcommandOf(argv) ?? ''), `unexpected: ${argv.join(' ')}`)
  }
  // A push is plain `git push`, or `git push --set-upstream <remote> <branch>`.
  for (const argv of ran.filter(argv => subcommandOf(argv) === 'push')) {
    assert.ok(argv.length === 2 || (argv.length === 5 && argv[2] === '--set-upstream'), argv.join(' '))
  }
  // `git config` and `git remote` only read.
  for (const argv of ran.filter(argv => ['config', 'remote'].includes(subcommandOf(argv) ?? ''))) {
    assert.ok(argv.at(-1) === 'remote' || argv.includes('--get'), argv.join(' '))
  }
})
