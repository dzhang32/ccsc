/**
 * A fake git for the pane tests: it answers `$.process.run` with outputs
 * that real git printed for the same repository state, and records each call.
 */

export type Call = { argv: string[]; stdin?: string; cwd?: string }

export type Answer = { exitCode: number; stdout: string; stderr: string }

const ok = (stdout = ''): Answer => ({ exitCode: 0, stdout, stderr: '' })

export const ROOT = '/repo'
export const HEAD = 'a'.repeat(40)
export const NEW_HEAD = 'b'.repeat(40)

/**
 * The repository the tests draw:
 * - staged: `src/app.ts` modified (+1 −1), `docs/new.md` added (+2)
 * - changes: `src/app.ts` modified again (+1), `old.txt` deleted (−2),
 *   `logo.png` modified binary, `notes.txt` untracked (+2)
 */
export const STATUS = [
  `# branch.oid ${HEAD}`,
  '# branch.head main',
  '1 MM N... 100644 100644 100644 1111111 2222222 src/app.ts',
  '1 A. N... 000000 100644 100644 0000000 3333333 docs/new.md',
  '1 .D N... 100644 100644 000000 4444444 4444444 old.txt',
  '1 .M N... 100644 100644 100644 5555555 5555555 logo.png',
  '? notes.txt',
  '',
].join('\0')

export const STAGED_NUMSTAT = ['1\t1\tsrc/app.ts', '2\t0\tdocs/new.md', ''].join('\0')

export const CHANGES_NUMSTAT = ['1\t0\tsrc/app.ts', '0\t2\told.txt', '-\t-\tlogo.png', ''].join('\0')

export const DIFFS: Record<string, string> = {
  'staged:src/app.ts': [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 1111111..2222222 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,2 +1,2 @@',
    '-const a = 1',
    '+const a = 2',
    ' export { a }',
    '',
  ].join('\n'),
  'staged:docs/new.md': [
    'diff --git a/docs/new.md b/docs/new.md',
    'new file mode 100644',
    'index 0000000..3333333',
    '--- /dev/null',
    '+++ b/docs/new.md',
    '@@ -0,0 +1,2 @@',
    '+# New',
    '+text',
    '',
  ].join('\n'),
  'changes:old.txt': [
    'diff --git a/old.txt b/old.txt',
    'deleted file mode 100644',
    'index 4444444..0000000',
    '--- a/old.txt',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-gone 1',
    '-gone 2',
    '',
  ].join('\n'),
  'changes:logo.png': [
    'diff --git a/logo.png b/logo.png',
    'index 5555555..6666666 100644',
    'Binary files a/logo.png and b/logo.png differ',
    '',
  ].join('\n'),
  'untracked:notes.txt': [
    'diff --git a/notes.txt b/notes.txt',
    'new file mode 100644',
    'index 0000000..7777777',
    '--- /dev/null',
    '+++ b/notes.txt',
    '@@ -0,0 +1,2 @@',
    '+first note',
    '+second note',
    '',
  ].join('\n'),
}

/**
 * Makes a fake git. `override` answers a call first, when it returns an answer;
 * `cwd` is the folder git runs in, absent for the session's own folder.
 */
export function fakeGit(override?: (argv: readonly string[], stdin?: string, cwd?: string) => Answer | undefined) {
  const calls: Call[] = []
  const state = { head: HEAD, status: STATUS }

  function answer(argv: readonly string[], stdin?: string, cwd?: string): Answer {
    calls.push({ argv: [...argv], ...(stdin === undefined ? {} : { stdin }), ...(cwd === undefined ? {} : { cwd }) })

    const given = override?.(argv, stdin, cwd)
    if (given) return given

    const has = (arg: string) => argv.includes(arg)
    const last = argv[argv.length - 1] ?? ''

    if (has('rev-parse') && has('--show-toplevel')) return ok(`${ROOT}\n`)
    if (has('status')) return ok(state.status)
    if (has('diff') && has('--numstat') && has('--no-index')) return { exitCode: 1, stdout: `2\t0\t/dev/null => ${last}\n`, stderr: '' }
    if (has('diff') && has('--numstat')) return ok(has('--cached') ? STAGED_NUMSTAT : CHANGES_NUMSTAT)
    if (has('diff') && has('--no-index')) return { exitCode: 1, stdout: DIFFS[`untracked:${last}`] ?? '', stderr: '' }
    if (has('diff') && has('--cached') && !has('--')) return ok(`${DIFFS['staged:src/app.ts']}${DIFFS['staged:docs/new.md']}`)
    if (has('diff')) return ok(DIFFS[`${has('--cached') ? 'staged' : 'changes'}:${last}`] ?? '')
    if (has('add') || has('restore')) return ok()
    if (has('hash-object')) return ok('4b825dc642cb6eb9a060e54bf8d69288fbee4904\n')
    if (has('commit')) {
      state.head = NEW_HEAD
      state.status = STATUS.replace(HEAD, NEW_HEAD)
      return ok('[main bbbbbbb] done\n')
    }
    if (has('log')) return ok(`${state.head}\0${state.head.slice(0, 7)}\0Fix the thing\n`)
    if (has('rev-list')) return ok(`${NEW_HEAD} ${HEAD}\n`)
    if (has('remote')) return ok('origin\n')
    if (has('config') && has('--get')) return { exitCode: 1, stdout: '', stderr: '' }
    if (has('push')) return { exitCode: 0, stdout: '', stderr: 'To example.com:me/repo.git\n   aaaaaaa..bbbbbbb  main -> main\n' }

    return { exitCode: 1, stdout: '', stderr: `fake git: no answer for ${argv.join(' ')}` }
  }

  return { calls, answer, state }
}

/** The git subcommand of a call: `add`, `diff`, `commit`... */
export function subcommandOf(call: Call): string | undefined {
  const argv = call.argv
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '-c') {
      index += 1
      continue
    }
    if (!arg.startsWith('-')) return arg
  }
  return undefined
}
