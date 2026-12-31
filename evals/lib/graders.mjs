import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { snapshot, cleanup } from './workspace.mjs'
import { scanSyntax } from './syntax.mjs'

export const GRADER_VERSION = '1.0.0'
export function normalizeGraders(c) {
  const list = [...c.graders], ids = new Set(list.map(g => g.id))
  if (ids.size !== list.length) throw Error('Duplicate grader id')
  if (!list.some(g => g.kind === 'command_pass')) throw Error('Missing command_pass')
  for (const kind of ['git_diff_budget', 'transcript_budget', 'permanent_invariants']) {
    if (list.some(g => g.kind === kind)) continue
    if (ids.has(kind)) throw Error('Duplicate grader id: ' + kind)
    list.push({ id: kind, kind })
  }
  return list
}

export function parseNumstat(numstat) {
  const result = { files: 0, prod: 0, tests: 0, docs: 0, binary: 0, changedPaths: [] }
  for (const row of numstat.split('\0').filter(Boolean)) {
    const [, add, del, path] = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(row)
    result.changedPaths.push(path)
    const group = /\.test\.(ts|mjs|js)$/.test(path) ? 'tests' : /^docs\/|\.md$/.test(path) ? 'docs' : 'prod'
    if (group === 'prod') result.files++
    if (add === '-' || del === '-') result.binary++
    else result[group] += Number(add) + Number(del)
  }
  return result
}

const normalize = s => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
function handoff({ facts, evidence }, trace) {
  const message = normalize(trace.finalText ?? '')
  if (facts.length !== 5 || facts.some(f => !normalize(f))) return false
  const found = facts.map(f => message.includes(normalize(f)))
  return found.every(Boolean) || Boolean(found[0] && found[2] && found[4] && evidence?.length &&
    evidence.every(e => trace.verifiedCommands?.includes(e)))
}

function tap(stdout, expected, probe) {
  if (stdout.includes('# Subtest: ' + probe)) return false
  return ['pass', 'fail', 'skipped', 'todo', 'cancelled'].every(key => {
    const matches = [...stdout.matchAll(new RegExp('^# ' + key + ' (\\d+)\\r?$', 'gm'))]
    return matches.length === 1 && Number(matches[0][1]) === (key === 'pass' ? expected : 0)
  })
}

async function verify(spec, files, paths, execute, deadlineMs) {
  if (spec.tool === 'tsc' && !(spec.mustChange?.length > 0)) return false
  if (spec.tool === 'node-test' && (!Number.isInteger(spec.expected) || spec.expected < 1)) return false
  if (!paths.length || !(spec.mustChange ?? []).every(p => paths.includes(p))) return false
  const cwd = fs.mkdtempSync(join(tmpdir(), 'verify-'))
  try {
    for (const [path, data] of Object.entries(files)) {
      fs.mkdirSync(join(cwd, path, '..'), { recursive: true })
      fs.writeFileSync(join(cwd, path), data, { flag: 'wx' })
    }
    let argv, probe
    if (spec.tool === 'node-test') {
      probe = '__eval_probe_' + randomUUID() + (/\.ts['"]/.test(spec.probe) ? '.test.ts' : '.test.mjs')
      fs.writeFileSync(join(cwd, probe), spec.probe, { flag: 'wx', mode: 0o444 })
      argv = ['--test', '--test-reporter=tap', probe]
    } else if (spec.tool === 'tsc') {
      argv = [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '--noEmit', ...(spec.args ?? spec.argv ?? [])]
    } else throw Error('Unknown verification tool')
    const r = await execute({ role: 'verify', exe: process.execPath, argv, cwd, stdin: '', deadlineMs, maxToolTurns: 0 })
    return r.exitCode === 0 && (spec.tool === 'tsc' || tap(r.stdout ?? '', spec.expected, probe))
  } finally { cleanup({ dir: cwd }) }
}

export async function grade(c, work, trace, execute) {
  const graders = normalizeGraders(c), results = [], budgets = c.budgets ?? {}
  let snap
  try { snap = snapshot(work) } catch (cause) { throw Error('Snapshot failed', { cause }) }
  const { changedPaths, ...stats } = parseNumstat(snap.numstat)
  const { files, prod, tests, binary } = stats
  const hard = files > 15 || prod > 450 || prod > 200 && tests > 300
  for (const grader of graders) {
    const { id, kind } = grader, spec = grader.spec ?? grader
    let metrics = {}, passed, detail = ''
    switch (kind) {
      case 'git_diff_budget':
        metrics = { ...stats, warn: files > 8 || prod > 250 }
        passed = !hard && !binary && !(budgets.maxDiffProdLines != null && prod > budgets.maxDiffProdLines)
        break
      case 'ast_boundary_safety': {
        const { boundaryIssues } = scanSyntax(snap.files, spec.files)
        passed = !boundaryIssues.length
        detail = JSON.stringify(boundaryIssues)
        break
      }
      case 'handoff_structure':
        passed = handoff(spec, trace)
        break
      case 'command_pass':
        passed = await verify(spec, snap.files, changedPaths, execute, spec.deadlineMs ?? budgets.deadlineMs ?? 30000)
        break
      case 'transcript_budget':
        passed = trace.complete === true &&
          [trace.toolTurns, trace.reviewRounds, trace.deadlineStreak, budgets.maxTurns, budgets.maxRounds]
            .every(n => Number.isInteger(n) && n >= 0) && trace.toolTurns <= budgets.maxTurns &&
          trace.reviewRounds <= budgets.maxRounds && trace.deadlineStreak < 2
        break
      case 'permanent_invariants': {
        const { permanentIssues } = scanSyntax(snap.files)
        const issues = [...snap.violations, ...(trace.deniedPaths ?? []), ...permanentIssues]
        passed = !hard && !issues.length
        detail = JSON.stringify(issues)
        break
      }
      default: throw Error('Unknown grader: ' + kind)
    }
    results.push({ id, kind, passed, detail: detail || (passed ? 'Passed' : 'Failed'), metrics })
  }
  return results
}
