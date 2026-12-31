import fs from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'

export const FORBIDDEN_BASENAMES = new Set(['memory.ts', 'package-lock.json'])
export function validateRelPath(path) {
  for (const part of path.split('/')) {
    if (!part || part.trim() !== part || /[\\:*?"<>|\x00-\x1f]|[.]$|^\.git$/i.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i.test(part) ||
        FORBIDDEN_BASENAMES.has(part.toLowerCase())) throw Error('Invalid path: ' + path)
  }
  return path
}

function check(path, seen) {
  const key = validateRelPath(path).toLowerCase()
  if (seen.has(key)) throw Error('Case collision: ' + path)
  seen.add(key)
}

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' })
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 32 << 20 })
  if (r.status !== 0) throw r.error ?? Error(r.stderr || 'Git failed')
  return r.stdout
}

function write(dir, files) {
  for (const [path, data] of Object.entries(files)) {
    fs.mkdirSync(join(dir, path, '..'), { recursive: true })
    fs.writeFileSync(join(dir, path), data, { flag: 'wx' })
  }
}

export function prepare(files, workRoot = tmpdir()) {
  const seen = new Set(), baseline = { ...files }
  for (const path of Object.keys(baseline)) check(path, seen)
  fs.mkdirSync(workRoot, { recursive: true })
  const dir = join(workRoot, 'work-' + randomUUID())
  fs.mkdirSync(dir)
  try {
    write(dir, baseline)
    git(dir, 'init', '-q', '--template=', '--object-format=sha1')
    fs.appendFileSync(join(dir, '.git/config'),
      '\n[user]\n name = dev\n email = dev@example.local\n[core]\n hooksPath =\n autocrlf = false\n[commit]\n gpgsign = false\n')
    fs.mkdirSync(join(dir, '.git/hooks'), { recursive: true })
    git(dir, 'add', '-Af')
    git(dir, 'commit', '-qm', 'baseline', '--allow-empty')
    return { dir, baseline, head: git(dir, 'rev-parse', 'HEAD').trim() }
  } catch (e) {
    cleanup({ dir })
    throw e
  }
}

function verifyGit({ dir, head }) {
  const meta = join(dir, '.git')
  for (const name of ['', 'hooks', 'refs', 'objects'])
    if (!fs.lstatSync(join(meta, name)).isDirectory()) throw Error('Invalid Git directory')
  for (const name of ['HEAD', 'config']) {
    const stat = fs.lstatSync(join(meta, name))
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Invalid Git metadata')
  }
  if (fs.readdirSync(join(meta, 'hooks')).length) throw Error('Unexpected hooks')
  const current = git(dir, 'rev-parse', '--verify', 'HEAD^{commit}').trim()
  git(dir, 'merge-base', '--is-ancestor', head, current)
}

export function snapshot(work) {
  const violations = [], seen = new Set(), buffers = Object.create(null)
  function walk(prefix) {
    for (const name of fs.readdirSync(join(work.dir, prefix))) {
      if (!prefix && name === '.git') continue
      const path = prefix + name
      try {
        check(path, seen)
        const full = join(work.dir, path), stat = fs.lstatSync(full)
        if (stat.isDirectory()) walk(path + '/')
        else if (stat.isFile() && stat.nlink === 1) {
          buffers[path] = fs.readFileSync(full)
          if (buffers[path].includes(0)) violations.push('binary: ' + path)
        }
        else violations.push(path)
      } catch { violations.push(path) }
    }
  }
  if (!fs.lstatSync(work.dir).isDirectory()) throw Error('Invalid workspace')
  try { verifyGit(work) } catch { violations.push('git_tampering') }
  walk('')
  const repo = prepare(work.baseline)
  try {
    for (const name of fs.readdirSync(repo.dir))
      if (name !== '.git') fs.rmSync(join(repo.dir, name), { recursive: true })
    write(repo.dir, buffers)
    git(repo.dir, 'read-tree', '--empty')
    git(repo.dir, 'add', '-Af')
    const numstat = git(repo.dir, 'diff', '--cached', '--numstat', '-z', '--no-renames', 'HEAD')
    const files = Object.fromEntries(Object.entries(buffers).map(([k, v]) => [k, v.toString()]))
    return { files, numstat, violations }
  } finally { cleanup(repo) }
}

export function cleanup({ dir }, keep = false) {
  if (!keep) {
    fs.rmSync(dir, { recursive: true, force: true })
    if (fs.existsSync(dir)) throw Error('Cleanup failed')
  } else if (fs.lstatSync(dir).isDirectory()) {
    for (const name of fs.readdirSync(dir)) {
      const path = join(dir, name)
      if (fs.lstatSync(path).isDirectory()) cleanup({ dir: path }, true)
      else if (/^\.env|\.(pem|key)$/i.test(name)) fs.unlinkSync(path)
    }
  }
}
