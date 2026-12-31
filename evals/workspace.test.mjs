import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { prepare, snapshot, cleanup, validateRelPath } from './lib/workspace.mjs'
import { parseNumstat } from './lib/graders.mjs'

test('paths are validated before creating the root', () => {
  for (const path of ['', ' x', 'x ', '/a', 'C:x', 'a\\b', '//host', '../x', 'a/./b', 'x:s',
    'a/.Git/z', 'con', 'PRN.txt', 'aux', 'nul', 'COM9.log', 'lpt1', 'a/MEMORY.TS', 'Package-Lock.Json'])
    assert.throws(() => validateRelPath(path), /Invalid path/)
  assert.throws(() => prepare({ Foo: '', foo: '' }, null), /collision/)
  assert.throws(() => prepare({ good: '', 'memory.ts': '' }, null), /Invalid path/)
})

test('snapshot rejects forbidden directory entries before opening them', t => {
  const w = prepare({})
  t.after(() => cleanup(w))
  const names = ['memory.ts', 'package-lock.json']
  const { readdirSync, lstatSync, readFileSync } = fs
  const touched = []
  const watch = fn => (path, ...args) => {
    if (names.some(n => path === join(w.dir, n))) {
      touched.push(path)
      throw Error('Unexpected access')
    }
    return fn(path, ...args)
  }
  try {
    fs.readdirSync = (path, ...args) => path === w.dir ? names : readdirSync(path, ...args)
    fs.lstatSync = watch(lstatSync)
    fs.readFileSync = watch(readFileSync)
    assert.deepEqual(snapshot(w).violations, names)
    assert.deepEqual(touched, [])
  } finally { Object.assign(fs, { readdirSync, lstatSync, readFileSync }) }
})

test('comparison includes all working tree states', t => {
  const work = prepare({ deleted: 'old', staged: 'old', '.gitignore': 'ignored\n' })
  t.after(() => cleanup(work))
  assert.match(work.head, /^[a-f0-9]{40}$/)
  const path = name => join(work.dir, name)
  function git(...args) {
    const r = spawnSync('git', args, { cwd: work.dir, encoding: 'utf8', env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
    assert.equal(r.status, 0, r.stderr)
  }
  fs.writeFileSync(path('committed'), 'new')
  git('add', 'committed')
  git('commit', '-qm', 'agent')
  fs.writeFileSync(path('staged'), 'new')
  git('add', 'staged')
  fs.unlinkSync(path('deleted'))
  for (const name of ['ignored', 'untracked']) fs.writeFileSync(path(name), 'new')
  fs.writeFileSync(path('binary'), Buffer.from([0, 255]))
  const snap = snapshot(work)
  assert.deepEqual(snap.violations, ['binary: binary'])
  assert.deepEqual(parseNumstat(snap.numstat), { files: 6, prod: 6, tests: 0, docs: 0, binary: 1,
    changedPaths: ['binary', 'committed', 'deleted', 'ignored', 'staged', 'untracked'] })
})

test('links and git tampering fail closed', t => {
  const w = prepare({ file: 'data' }), outside = prepare({ other: 'external' })
  t.after(() => { cleanup(w); cleanup(outside) })
  fs.symlinkSync(outside.dir, join(w.dir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  fs.linkSync(join(w.dir, 'file'), join(w.dir, 'linked'))
  fs.writeFileSync(join(w.dir, '.git/hooks/pre-commit'), 'x', { mode: 0o755 })
  const snap = snapshot(w)
  assert.deepEqual(snap.files, {})
  assert.deepEqual(snap.violations.sort(), ['escape', 'file', 'git_tampering', 'linked'])
  fs.rmSync(join(w.dir, '.git'), { recursive: true })
  assert.ok(snapshot(w).violations.includes('git_tampering'))
})

test('keep strips sensitive files and cleanup removes the workspace', () => {
  const w = prepare({ '.env.local': '', 'sub/a.pem': '', 'b.key': '', safe: 'x' })
  try {
    cleanup(w, true)
    assert.deepEqual(snapshot(w).files, { safe: 'x' })
  } finally { cleanup(w) }
  assert.equal(fs.existsSync(w.dir), false)
})
