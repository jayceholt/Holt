#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { parseArgs, resolveCodex, createLocalExecute } from './lib/adapter.mjs'
import { buildPlan, run } from './lib/runner.mjs'
import { buildReport, compareBaseline, writeReport } from './lib/report.mjs'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const print = value => console.log(JSON.stringify(value))
export async function main(argv, deps) {
  try {
    const options = parseArgs(argv)
    const root = 'D:/CodeWorkspace/ai-data-buffer'
    options.workRoot ??= fs.existsSync(root) ? path.join(root, 'tmp', 'holt-evals') : os.tmpdir()
    if (deps == null) {
      deps = Object.assign({}, ...await Promise.all(['catalog', 'stats', 'workspace', 'graders'].map(name => import('./lib/' + name + '.mjs'))))
      const required = 'loadCatalog validateCatalog resolveCaseFiles computeStudyHash computeConfigHash summarize evaluateGuard decide prepare cleanup grade'.split(' ')
      const invalid = required.filter(key => typeof deps[key] !== 'function')
      if (typeof deps.GRADER_VERSION !== 'string' || !deps.GRADER_VERSION.trim()) invalid.push('GRADER_VERSION')
      if (invalid.length) throw new Error('Missing or invalid production exports: ' + invalid.join(', '))
    }
    const catalog = await deps.loadCatalog(import.meta.dirname)
    if (await deps.validateCatalog?.(catalog) === false) throw new Error('Invalid catalog')
    if (options.validateOnly) {
      print({ ok: true, guards: (catalog.guards ?? catalog.guardrails).length, cases: catalog.cases.length })
      return 0
    }
    const plan = buildPlan(catalog, options)
    const { model, effort, tier, adapter, trials, arms, seed } = options
    const resolved = adapter === 'codex' ? (deps.resolveCodex ?? resolveCodex)(options) : { version: hash(fs.readFileSync(options.cmd).toString('base64')) }
    const adapterVersion = resolved.version
    const study = [plan.guards, plan.cases, catalog.fixtures ?? {}, deps.GRADER_VERSION ?? '1']
    const studyHash = deps.computeStudyHash?.(...study) ?? hash(study)
    const config = { model, effort, tier, adapter, adapterVersion, trials, arms, seed }
    const configHash = deps.computeConfigHash?.(studyHash, config) ?? hash([studyHash, config])
    const isolation = options.isolate && await import(pathToFileURL(options.isolate))
    const execute = isolation ? isolation.execute ?? isolation.default : deps.execute ?? createLocalExecute()
    if (typeof execute !== 'function') throw new Error('Invalid isolation module')
    if (options.dryRun) {
      print({ ...config, studyHash, configHash, reservedCalls: plan.reservedCalls, slots: plan.trials })
      return 0
    }
    if (options.compare) compareBaseline({ studyHash, guards: [] }, options.compare)
    options.out ??= fs.mkdtempSync(path.join(os.tmpdir(), 'holt-eval-'))
    let report
    await run(plan, { ...deps, resolved, execute, onFinalize(rows) {
      report = buildReport({ plan, rows, studyHash, configHash, adapterVersion, deps })
      if (options.compare) report.comparison = compareBaseline(report, options.compare)
      writeReport(options.out, report, rows)
    } })
    const verdicts = report.guards.map(g => g.verdict)
    print({ out: options.out, verdicts, comparison: report.comparison })
    const codes = ['RETIRE_CANDIDATE', 'KEEP', 'ERROR', 'INCONCLUSIVE', 'PERMANENT_BLOCKED']
    if (verdicts.some(v => !codes.includes(v))) return 2
    return [2, 4, 3, 1, 0].find(i => verdicts.includes(codes[i])) ?? 2
  } catch (e) {
    console.error(e.message)
    return e.exitCode === 4 ? 4 : 2
  }
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
