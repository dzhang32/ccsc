import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { FsEntry, On, SessionInfo } from 'claude-code'

import { fakeGit, ROOT, STATUS, subcommandOf } from './fake-git.ts'
import type { Answer } from './fake-git.ts'

const PANE = {
  plugin: 'ccsc',
  component: 'Pane',
  requestId: 'ccsc',
  props: {
    title: 'Source Control',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop'] as const

/** The only git subcommands ccsc may run. */
const ALLOWED = ['rev-parse', 'status', 'diff', 'add', 'restore', 'hash-object', 'commit', 'log', 'rev-list']

/** Folders by path, for `$.fs.list`: a folder not named lists as empty. */
type Tree = Record<string, FsEntry[]>

const dir = (name: string): FsEntry => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
const file = (name: string): FsEntry => ({ name, kind: 'file', size: 1, mtimeMs: 0, isLink: false })

/**
 * Starts a session with a fake git beneath, and runs /sc.
 */
async function setup(
  $: Engine,
  on: On,
  override?: (argv: readonly string[], stdin?: string, cwd?: string) => Answer | undefined,
  tree: Tree = {},
) {
  const git = fakeGit(override)
  const listed: string[] = []
  const opens: { placement?: string }[] = []
  const prompts: string[] = []
  const envs: Record<string, string>[] = []
  const clock = mock.clock(on)

  on('command.register', () => ({ value: { command: 'sc' } }))
  on('ui.open', (_, e) => {
    opens.push({ ...(e.placement === undefined ? {} : { placement: e.placement }) })
    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    if (e.init?.env) envs.push(e.init.env)
    const cwd = e.init?.cwd === ROOT ? undefined : e.init?.cwd
    return { value: { ...git.answer(e.argv, e.init?.stdin, cwd), isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.list', (_, e) => {
    listed.push(e.path)
    return { value: tree[e.path] ?? [] }
  })
  on('env.get', () => ({ value: undefined }))
  on('session.info', () => ({ value: { platform: 'macos' } as SessionInfo }))
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })

  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  const opened = await $.command.run({
    command: 'sc',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 200 },
  })

  const statusReads = () => git.calls.filter(call => subcommandOf(call) === 'status').length
  const commits = () => git.calls.filter(call => subcommandOf(call) === 'commit')

  const pushes = () => git.calls.filter(call => subcommandOf(call) === 'push')

  return { git, prompts, envs, clock, opened, statusReads, commits, pushes, listed, opens }
}

test('/sc opens the pane and lists both sections with status and counts', async ($, on) => {
  const { opened, git } = await setup($, on)
  expect(opened).toEqual({ text: 'Opened the Source Control pane.' })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect(await ui.find({ type: 'Text', text: 'Staged Changes' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Changes$/ })).toBeDefined()

    // Each row is one button: the status letter, then the name.
    expect((await ui.find({ key: 'open:staged:src/app.ts' }))?.text).toBe('M src/app.ts')
    expect((await ui.find({ key: 'open:staged:docs/new.md' }))?.text).toBe('A docs/new.md')
    expect((await ui.find({ key: 'open:changes:old.txt' }))?.text).toBe('D old.txt')
    expect((await ui.find({ key: 'open:changes:notes.txt' }))?.text).toBe('U notes.txt')

    // Line counts.
    expect(await ui.find({ type: 'Text', text: '+1 −1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '+0 −2' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'binary' })).toBeDefined()

    // A ↗ button after each name opens the file; a deleted file has none.
    expect((await ui.find({ key: 'file:changes:notes.txt' }))?.text).toBe('↗')
    expect((await ui.find({ key: 'file:staged:src/app.ts' }))?.text).toBe('↗')
    expect(await ui.find({ key: 'file:changes:old.txt' })).toBeUndefined()

    // The stage buttons are bracketed buttons (`[ + ]` on the terminal).
    expect((await ui.find({ key: 'stage:notes.txt' }))?.text).toBe('+')
    expect((await ui.find({ key: 'unstage:src/app.ts' }))?.text).toBe('−')

    // Per-file and per-section buttons; no discard button anywhere.
    expect(await ui.find({ key: 'stage:notes.txt' })).toBeDefined()
    expect(await ui.find({ key: 'unstage:src/app.ts' })).toBeDefined()
    expect(await ui.find({ key: 'stage-all' })).toBeDefined()
    expect(await ui.find({ key: 'unstage-all' })).toBeDefined()
    expect(await ui.find({ type: 'Button', text: /discard|revert/i })).toBeUndefined()

    // One repository: no Repositories list.
    expect(await ui.find({ type: 'Text', text: 'Repositories' })).toBeUndefined()

    await ui.unmount()
  }

  expect(git.calls.every(call => ALLOWED.includes(subcommandOf(call) ?? ''))).toBe(true)
})

test('a click on a file row shows its staged diff', async ($, on) => {
  await setup($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'open:staged:src/app.ts' })

  const code = await ui.find({ type: 'Code' })
  expect(code?.text).toBe('@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2\n export { a }')
  await ui.unmount()
})

test('an untracked file shows the whole file as added lines', async ($, on) => {
  const { git } = await setup($, on)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'open:changes:notes.txt' })

    expect((await ui.find({ type: 'Code' }))?.text).toBe('@@ -0,0 +1,2 @@\n+first note\n+second note')
    await ui.unmount()
  }

  const read = git.calls.find(call => call.argv.includes('--no-index') && !call.argv.includes('--numstat'))
  expect(read?.argv.slice(-3)).toEqual(['--', '/dev/null', 'notes.txt'])
})

test('a newly added file shows the whole file as added lines', async ($, on) => {
  await setup($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'open:staged:docs/new.md' })

  expect((await ui.find({ type: 'Code' }))?.text).toBe('@@ -0,0 +1,2 @@\n+# New\n+text')
  await ui.unmount()
})

test('a deleted file shows the whole old file as removed lines', async ($, on) => {
  await setup($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'open:changes:old.txt' })

  expect((await ui.find({ type: 'Code' }))?.text).toBe('@@ -1,2 +0,0 @@\n-gone 1\n-gone 2')
  await ui.unmount()
})

test('a binary file shows "Binary file" in place of a diff', async ($, on) => {
  await setup($, on)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'open:changes:logo.png' })

    expect(await ui.find({ type: 'Text', text: 'Binary file' })).toBeDefined()
    expect(await ui.find({ type: 'Code' })).toBeUndefined()
    await ui.unmount()
  }
})

test('+ stages a file, − unstages one, and each refreshes the pane', async ($, on) => {
  const { git, statusReads } = await setup($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  const before = statusReads()
  await ui.press({ key: 'stage:notes.txt' })
  expect(git.calls.some(call => call.argv.join(' ') === 'git --literal-pathspecs add -A -- notes.txt')).toBe(true)
  expect(statusReads()).toBe(before + 1)

  await ui.press({ key: 'unstage:docs/new.md' })
  expect(
    git.calls.some(call => call.argv.join(' ') === 'git --literal-pathspecs restore --staged --source=HEAD -- docs/new.md'),
  ).toBe(true)
  expect(statusReads()).toBe(before + 2)
  await ui.unmount()
})

test('Stage all and Unstage all act on the whole repository', async ($, on) => {
  const { git } = await setup($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'stage-all' })
  await ui.press({ key: 'unstage-all' })

  const lines = git.calls.map(call => call.argv.join(' '))
  expect(lines).toContain('git add -A -- :/')
  expect(lines).toContain('git restore --staged --source=HEAD -- :/')
  await ui.unmount()
})

test('a typed message commits directly and shows the new short hash', async ($, on) => {
  const { commits, prompts } = await setup($, on)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.input({ key: 'message', text: 'Fix the thing', kind: 'change' })
  expect((await ui.find({ key: 'commit' }))?.text).toBe('Commit')
  await ui.press({ key: 'commit' })

  expect(commits().map(call => [call.argv.join(' '), call.stdin])).toEqual([['git commit -F -', 'Fix the thing']])
  expect(prompts).toEqual([])
  expect(await ui.find({ type: 'Text', text: 'Committed bbbbbbb: Fix the thing' })).toBeDefined()
  expect((await ui.find({ key: 'message' }))?.text ?? '').toBe('')
  await ui.unmount()
})

test('Enter in the message box commits a typed message', async ($, on) => {
  const { commits } = await setup($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.input({ key: 'message', text: '' })
  expect(commits()).toEqual([])

  await ui.input({ key: 'message', text: 'From Enter' })
  expect(commits().map(call => call.stdin)).toEqual(['From Enter'])
  await ui.unmount()
})

test('an empty message sends the staged files and diff to Claude, and runs no commit', async ($, on) => {
  const { commits, prompts } = await setup($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect((await ui.find({ key: 'commit' }))?.text).toBe('Commit with Claude')
  await ui.press({ key: 'commit' })

  expect(commits()).toEqual([])
  expect(prompts.length).toBe(1)
  const text = prompts[0] ?? ''
  expect(text).toContain('Write a concise commit message')
  expect(text).toContain('commit only the staged changes')
  expect(text).toContain('Do not stage, unstage, or edit any file.')
  expect(text).toContain('M  src/app.ts (+1 -1)')
  expect(text).toContain('A  docs/new.md (+2 -0)')
  expect(text).toContain('+const a = 2')
  expect(text).toContain('+# New')
  expect(text).not.toContain('notes.txt')
  expect(await ui.find({ type: 'Text', text: /Sent the staged changes to Claude/ })).toBeDefined()
  await ui.unmount()
})

test('Commit does nothing when nothing is staged', async ($, on) => {
  const noStaged = STATUS.replace('1 MM ', '1 .M ').replace('1 A. N... 000000 100644 100644 0000000 3333333 docs/new.md\0', '')
  const { commits, prompts } = await setup($, on, argv => (argv.includes('status') ? { exitCode: 0, stdout: noStaged, stderr: '' } : undefined))

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: 'Staged Changes' })).toBeUndefined()

    await ui.input({ key: 'message', text: 'Anything', kind: 'change' })
    await ui.press({ key: 'commit' })
    expect(await ui.find({ type: 'Text', text: /Nothing is staged/ })).toBeDefined()
    await ui.unmount()
  }

  expect(commits()).toEqual([])
  expect(prompts).toEqual([])
})

test('a failed git command shows git\'s error output in the pane', async ($, on) => {
  await setup($, on, argv =>
    argv.includes('commit') ? { exitCode: 1, stdout: '', stderr: 'pre-commit: lint failed in src/app.ts' } : undefined,
  )
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.input({ key: 'message', text: 'Will fail', kind: 'change' })
  await ui.press({ key: 'commit' })

  expect(await ui.find({ type: 'Text', text: 'pre-commit: lint failed in src/app.ts' })).toBeDefined()
  // The message stays, so the person can try again.
  expect((await ui.find({ key: 'message' }))?.text).toBe('Will fail')
  await ui.unmount()
})

test('outside a git repository the pane says so, with git\'s output', async ($, on) => {
  await setup($, on, argv =>
    argv.includes('--show-toplevel')
      ? { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git' }
      : undefined,
  )
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Text', text: /no git repository here/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /fatal: not a git repository/ })).toBeDefined()
  await ui.unmount()
})

test('the pane refreshes after Claude edits a file or runs a shell command', async ($, on) => {
  // The engine's own tool run, beneath the plugin.
  on('tool.call', () => ({ result: {} }))
  const { clock, statusReads } = await setup($, on)

  const start = statusReads()

  await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/src/app.ts`, old_string: 'a', new_string: 'b' })
  await clock.advance(300)
  expect(statusReads()).toBe(start + 1)

  await $.tool.call({ tool: 'Bash', command: 'npm run format' })
  await clock.advance(300)
  expect(statusReads()).toBe(start + 2)

  // A read-only tool changes nothing, so it does not refresh.
  await $.tool.call({ tool: 'Read', file_path: `${ROOT}/src/app.ts` })
  await clock.advance(300)
  expect(statusReads()).toBe(start + 2)
})

test('Refresh follows the session into another repository', async ($, on) => {
  const where = { root: ROOT }
  const otherStatus = ['# branch.oid ' + 'c'.repeat(40), '# branch.head feature', '? other.txt', ''].join('\0')

  await setup($, on, argv => {
    if (argv.includes('--show-toplevel')) return { exitCode: 0, stdout: `${where.root}\n`, stderr: '' }
    if (where.root !== ROOT && argv.includes('status')) return { exitCode: 0, stdout: otherStatus, stderr: '' }
    if (where.root !== ROOT && argv.includes('--numstat') && !argv.includes('--no-index')) return { exitCode: 0, stdout: '', stderr: '' }
    return undefined
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'open:staged:src/app.ts' })
  expect(await ui.find({ type: 'Code' })).toBeDefined()

  // The session moves to another worktree, then the person presses Refresh.
  where.root = '/repo-worktree'
  await ui.press({ key: 'refresh' })

  expect(await ui.find({ key: 'open:staged:src/app.ts' })).toBeUndefined()
  expect((await ui.find({ key: 'file:changes:other.txt' }))?.text).toBe('↗')
  expect(await ui.find({ type: 'Text', text: /feature/ })).toBeDefined()
  // The old file's diff is gone with the old repository.
  expect(await ui.find({ type: 'Code' })).toBeUndefined()
  await ui.unmount()
})

test('a click on a file shows its diff with no git call, once diffs are read ahead', async ($, on) => {
  const { git } = await setup($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const diffReads = () => git.calls.filter(call => call.argv.includes('diff') && !call.argv.includes('--numstat')).length

  const before = diffReads()
  await ui.press({ key: 'open:changes:old.txt' })
  await ui.press({ key: 'open:staged:docs/new.md' })

  expect(diffReads()).toBe(before)
  expect((await ui.find({ type: 'Code' }))?.text).toBe('@@ -0,0 +1,2 @@\n+# New\n+text')
  await ui.unmount()
})

test('file names show relative to the session folder', async ($, on) => {
  await setup($, on, argv =>
    argv.includes('--show-prefix') ? { exitCode: 0, stdout: `${ROOT}\nsrc/\n`, stderr: '' } : undefined,
  )
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect((await ui.find({ key: 'open:staged:src/app.ts' }))?.text).toBe('M app.ts')
  expect((await ui.find({ key: 'open:changes:notes.txt' }))?.text).toBe('U ../notes.txt')
  expect((await ui.find({ key: 'file:changes:notes.txt' }))?.text).toBe('↗')
  await ui.unmount()
})

test('an open pane picks up a change made outside Claude within two seconds', async ($, on) => {
  const where = { status: STATUS }
  const { clock, statusReads } = await setup($, on, argv =>
    argv.includes('status') ? { exitCode: 0, stdout: where.status, stderr: '' } : undefined,
  )
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  // The first check takes a fingerprint; nothing has changed since.
  await clock.advance(2000)
  const settled = statusReads()
  await clock.advance(2000)
  expect(statusReads()).toBe(settled + 1)
  expect(await ui.find({ key: 'open:changes:editor.txt' })).toBeUndefined()

  // The person saves a new file in their editor.
  where.status = STATUS + '? editor.txt\0'
  await clock.advance(2000)

  expect(await ui.find({ key: 'open:changes:editor.txt' })).toBeDefined()
  await ui.unmount()
})

/** The status of a branch with an upstream, `ahead` and `behind` it. */
function trackedStatus(ahead: number, behind: number): string {
  return STATUS.replace('# branch.head main\0', `# branch.head main\0# branch.upstream origin/main\0# branch.ab +${ahead} -${behind}\0`)
}

test('Push shows the commits to send and runs a plain git push', async ($, on) => {
  const where = { status: trackedStatus(2, 1) }
  const { pushes, envs } = await setup($, on, argv =>
    argv.includes('status') ? { exitCode: 0, stdout: where.status, stderr: '' } : undefined,
  )
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'push' }))?.text).toBe('Push ↑2 ↓1')

  where.status = trackedStatus(0, 1)
  await ui.press({ key: 'push' })

  expect(pushes().map(call => call.argv)).toEqual([['git', 'push']])
  // A push asks for no password: git and ssh fail in place of a prompt.
  expect(envs.at(-1)).toEqual({ GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' })
  expect(await ui.find({ text: 'Pushed to origin/main.' })).toBeDefined()
  expect((await ui.find({ key: 'push' }))?.text).toBe('Push ↑0 ↓1')
  await ui.unmount()
})

test('Push publishes a branch with no upstream to origin', async ($, on) => {
  const { pushes } = await setup($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'push' }))?.text).toBe('Push new branch')

  await ui.press({ key: 'push' })

  expect(pushes().map(call => call.argv)).toEqual([['git', 'push', '--set-upstream', 'origin', 'main']])
  expect(await ui.find({ text: 'Pushed to origin/main.' })).toBeDefined()
  await ui.unmount()
})

test('Push runs nothing when the upstream has every commit', async ($, on) => {
  const { pushes } = await setup($, on, argv =>
    argv.includes('status') ? { exitCode: 0, stdout: trackedStatus(0, 0), stderr: '' } : undefined,
  )
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'push' })

  expect(pushes()).toEqual([])
  expect(await ui.find({ text: 'Nothing to push: origin/main has every commit.' })).toBeDefined()
  await ui.unmount()
})

test('a rejected push shows git\'s error output', async ($, on) => {
  await setup($, on, argv => {
    if (argv.includes('status')) return { exitCode: 0, stdout: trackedStatus(1, 1), stderr: '' }
    if (argv.includes('push')) return { exitCode: 1, stdout: '', stderr: ' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs\n' }
    return undefined
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'push' })

  expect((await ui.find({ text: /failed to push some refs/ }))).toBeDefined()
  await ui.unmount()
})

test('a press on ↗ opens the file in VS Code, else its default app, and a failure shows a notice', async ($, on) => {
  const broken = { editor: false, open: false }
  const { git } = await setup($, on, argv => {
    if (argv[0] !== 'open') return undefined
    const isEditor = argv[1] === '-a'
    if ((isEditor && broken.editor) || (!isEditor && broken.open)) {
      return { exitCode: 1, stdout: '', stderr: isEditor ? 'Unable to find application.' : 'The file does not exist.' }
    }
    return { exitCode: 0, stdout: '', stderr: '' }
  })
  const opens = () => git.calls.filter(call => call.argv[0] === 'open').map(call => call.argv)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'file:staged:src/app.ts' })
    expect(opens().at(-1)).toEqual(['open', '-a', 'Visual Studio Code', '/repo/src/app.ts'])
    await ui.unmount()
  }

  // No VS Code: the file opens in its default app.
  broken.editor = true
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'file:changes:notes.txt' })
  expect(opens().slice(-2)).toEqual([
    ['open', '-a', 'Visual Studio Code', '/repo/notes.txt'],
    ['open', '/repo/notes.txt'],
  ])
  expect(await ui.find({ type: 'Text', text: /Unable to find|does not exist/ })).toBeUndefined()
  await ui.unmount()

  // Both fail: the last error shows.
  broken.open = true
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'file:changes:notes.txt' })
  expect(await ui.find({ type: 'Text', text: /The file does not exist/ })).toBeDefined()
  await ui.unmount()
})

/**
 * The session's repository with two below it, in a `repos/` folder:
 * `repos/app` (a `.git` folder) with `main.ts` staged and changed again, and
 * `repos/lib` (a `.git` file, as a worktree has) with no changes.
 */
const NESTED: Tree = {
  [ROOT]: [dir('.git'), dir('node_modules'), dir('repos'), dir('src'), file('README.md')],
  [`${ROOT}/repos`]: [dir('app'), dir('lib')],
  [`${ROOT}/repos/app`]: [dir('.git'), dir('src'), file('main.ts')],
  [`${ROOT}/repos/lib`]: [file('.git')],
  [`${ROOT}/src`]: [dir('deep')],
}

const APP = `${ROOT}/repos/app`
const LIB = `${ROOT}/repos/lib`

const APP_STATUS = [
  `# branch.oid ${'c'.repeat(40)}`,
  '# branch.head feature',
  '1 MM N... 100644 100644 100644 1111111 2222222 main.ts',
  '',
].join('\0')

const CLEAN_LIB = [`# branch.oid ${'d'.repeat(40)}`, '# branch.head main', ''].join('\0')

/** Answers git for the two nested repositories; `where.lib` is lib's status. */
function nestedGit(where: { lib: string }) {
  return (argv: readonly string[], _stdin?: string, cwd?: string): Answer | undefined => {
    const ok = (stdout: string): Answer => ({ exitCode: 0, stdout, stderr: '' })
    const has = (arg: string) => argv.includes(arg)

    if (cwd === APP) {
      if (has('status')) return ok(APP_STATUS)
      if (has('--numstat') && !has('--no-index')) return ok(has('--cached') ? '1\t1\tmain.ts\0' : '1\t0\tmain.ts\0')
      if (has('diff') && has('--cached') && !has('--')) return ok('diff --git a/main.ts b/main.ts\n@@ -1 +1 @@\n-old\n+new\n')
      if (has('diff')) return ok('diff --git a/main.ts b/main.ts\n@@ -1 +1 @@\n-old\n+new\n')
    }

    if (cwd === LIB) {
      if (has('status')) return ok(where.lib)
      if (has('--numstat') && !has('--no-index')) return ok('')
    }

    return undefined
  }
}

test('the Repositories list shows the repositories below the session\'s, with the clean ones folded', async ($, on) => {
  const { listed } = await setup($, on, nestedGit({ lib: CLEAN_LIB }), NESTED)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect(await ui.find({ type: 'Text', text: 'Repositories' })).toBeDefined()
    expect((await ui.find({ key: `repo:${ROOT}` }))?.text).toBe('repo')
    expect((await ui.find({ key: `repo:${APP}` }))?.text).toBe('repos/app')
    expect(await ui.find({ key: `repo:${LIB}` })).toBeUndefined()
    // The rows name no branch: the header shows the shown repository's.
    expect(await ui.find({ type: 'Text', text: 'feature' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: '1 more with no changes' })).toBeDefined()

    // Show lists the clean repository; Hide folds it again.
    await ui.press({ key: 'repos-clean' })
    expect((await ui.find({ key: `repo:${LIB}` }))?.text).toBe('repos/lib')
    expect((await ui.find({ key: 'repos-clean' }))?.text).toBe('Hide')
    await ui.press({ key: 'repos-clean' })
    expect(await ui.find({ key: `repo:${LIB}` })).toBeUndefined()

    await ui.unmount()
  }

  // Two folders down, never into .git, node_modules or a repository found.
  expect(listed).toContain(`${ROOT}/src/deep`)
  expect(listed.some(path => /node_modules|\.git|repos\/app\/|src\/deep\//.test(path))).toBe(false)
})

test('a press on a repository shows its files, and stages and commits there', async ($, on) => {
  const { git, prompts, commits } = await setup($, on, nestedGit({ lib: CLEAN_LIB }), NESTED)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: `repo:${APP}` })
  expect((await ui.find({ key: 'open:changes:main.ts' }))?.text).toBe('M main.ts')
  expect(await ui.find({ key: 'open:staged:src/app.ts' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /feature/ })).toBeDefined()

  await ui.press({ key: 'open:staged:main.ts' })
  expect((await ui.find({ type: 'Code' }))?.text).toBe('@@ -1 +1 @@\n-old\n+new')

  await ui.press({ key: 'stage:main.ts' })
  const staged = git.calls.find(call => call.argv.join(' ') === 'git --literal-pathspecs add -A -- main.ts')
  expect(staged?.cwd).toBe(APP)

  // Claude's shell is in the session's folder, so the prompt names the repository.
  await ui.press({ key: 'commit' })
  expect(commits()).toEqual([])
  expect(prompts[0]).toContain(`Run \`git -C ${APP} commit\` with your message.`)
  expect(prompts[0]).toContain(`The changes are in the repository at \`${APP}\``)

  // Back to the session's repository.
  await ui.press({ key: `repo:${ROOT}` })
  expect(await ui.find({ key: 'open:staged:src/app.ts' })).toBeDefined()
  expect(await ui.find({ key: 'open:changes:main.ts' })).toBeUndefined()
  await ui.unmount()
})

test('the other repositories\' counts refresh every ten seconds', async ($, on) => {
  const where = { lib: CLEAN_LIB }
  const { clock } = await setup($, on, nestedGit(where), NESTED)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: `repo:${LIB}` })).toBeUndefined()

  // A file changes in lib, outside the repository the pane shows.
  where.lib = CLEAN_LIB + '? todo.md\0'
  await clock.advance(10_000)

  expect((await ui.find({ key: `repo:${LIB}` }))?.text).toBe('repos/lib')
  expect(await ui.find({ type: 'Text', text: /more with no changes/ })).toBeUndefined()
  await ui.unmount()
})

test('Expand and /sc full open the pane in the whole window', async ($, on) => {
  const { opens } = await setup($, on)
  expect(opens).toEqual([{}])

  // Docked: an Expand button asks for the full window.
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'expand' })
  expect(opens.at(-1)).toEqual({ placement: 'full' })
  await ui.unmount()

  // Full: no Expand, and a hint for the way back.
  ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, placement: 'full' } })
  expect(await ui.find({ key: 'expand' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Esc to dock' })).toBeDefined()
  await ui.unmount()

  await $.command.run({
    command: 'sc',
    args: 'full',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 200 },
  })
  expect(opens.at(-1)).toEqual({ placement: 'full' })
})
