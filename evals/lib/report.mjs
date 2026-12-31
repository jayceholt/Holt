import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export function buildReport({ plan, rows, studyHash, configHash, adapterVersion, deps }) {
  const { model, effort, tier, adapter, trials: k, arms } = plan.options
  const guards = plan.guards.map(g => {
    const subset = rows.filter(r => r.guardrailId === g.id)
    const cases = plan.cases.filter(c => c.guardrailId === g.id)
    const result = deps.evaluateGuard ? deps.evaluateGuard(g, cases, subset, k, arms)
      : deps.decide(g, deps.summarize(subset, k), plan.options)
    return { id: g.id, ...(typeof result === 'string' ? { verdict: result } : result) }
  })
  return { version: 1, runId: randomUUID(), createdAt: new Date().toISOString(), studyHash, configHash,
    model, effort, tier, adapter, adapterVersion, k, arms, guards, exemptGuards: plan.catalog.exemptGuards ?? (plan.catalog.guards ?? []).filter(g => g.exemptReason) }
}
export function formatMarkdown(r) {
  const lines = ['# Holt evaluation', '', [r.runId, r.createdAt, r.studyHash, r.model, r.effort, r.tier, r.adapter, r.adapterVersion, r.arms, 'k=' + r.k].join(' · '), '',
    '| Guard / case | ON joint | OFF joint | OFF pass@k | OFF pass^k | Δ tokens | Violations | Verdict |',
    '|---|---:|---:|---:|---:|---:|---:|---|']
  for (const g of r.guards) {
    for (const c of g.cases?.length ? g.cases : [g]) {
      const name = c === g ? g.id : g.id + ' / ' + (c.caseId ?? c.id)
      const delta = c.on?.medianTokens != null && c.off?.medianTokens != null ? c.off.medianTokens - c.on.medianTokens : null
      lines.push('| ' + [name, c.on?.jointPassRate, c.off?.jointPassRate, c.off?.passAtK, c.off?.passPowK, delta, c.off?.permanentViolations, g.verdict]
        .map(v => String(v ?? '—').replaceAll('|', '\\|')).join(' | ') + ' |')
    }
  }
  return lines.join('\n') + '\n'
}
export function writeReport(outDir, report, rows) {
  fs.mkdirSync(outDir, { recursive: true })
  function write(name, data) {
    const file = path.join(outDir, name), tmp = file + '.' + randomUUID()
    fs.writeFileSync(tmp, data, { flag: 'wx', flush: true })
    try { fs.renameSync(tmp, file) } finally { fs.rmSync(tmp, { force: true }) }
  }
  write('report.json', JSON.stringify(report, null, 2))
  write('report.md', formatMarkdown(report))
  write('trials.jsonl', rows.map(row => JSON.stringify(row) + '\n').join(''))
}
export function compareBaseline(report, baselinePath) {
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
  if (baseline.studyHash !== report.studyHash) throw new Error('Baseline studyHash mismatch')
  return report.guards.map(g => ({ id: g.id, previous: baseline.guards.find(b => b.id === g.id)?.verdict, current: g.verdict }))
}
