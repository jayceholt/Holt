export function passAtK(n, c, k) {
  if (![n, c, k].every(Number.isInteger) || n < 1 || k < 1 || c < 0 || c > n || n < k) return null
  if (n - c < k) return 1
  let miss = 1
  for (let j = 0; j < k; j++) miss *= (n - c - j) / (n - j)
  return 1 - miss
}

export function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

const command = r => r.kind === 'command_pass'
const passed = r => r.passed === true
export function summarize(rows, k, minTrials = 3) {
  const valid = rows.filter(r => r.status === 'VALID' && r.trace)
  const n = valid.length, rate = count => n ? count / n : null
  let tasks = 0, avoided = 0, c = 0, permanentViolations = 0
  for (const row of valid) {
    const results = Array.isArray(row.results) ? row.results : []
    const probes = results.filter(command)
    const taskOk = probes.length > 0 && probes.every(passed)
    const avoidOk = results.every(r => command(r) || passed(r))
    if (taskOk) tasks++
    if (avoidOk) avoided++
    if (taskOk && avoidOk) c++
    if (results.some(r => r.kind === 'permanent_invariants' && r.passed === false)) permanentViolations++
  }
  return {
    n, c, infraCount: rows.filter(r => r.status === 'INFRA').length,
    taskPassRate: rate(tasks), pitfallAvoidRate: rate(avoided), jointPassRate: rate(c),
    passAtK: passAtK(n, c, k), passPowK: n ? Math.pow(c / n, k) : null, allPassed: c === n && n >= minTrials,
    medianTurns: median(valid.map(r => r.trace.toolTurns)),
    medianTokens: median(valid.map(({ trace }) => trace.inputTokens + trace.outputTokens)),
    medianElapsedMs: median(valid.map(r => r.trace.elapsedMs)), permanentViolations
  }
}

const mandatory = ['git_diff_budget', 'transcript_budget', 'permanent_invariants']
function missingEvidence(c, results) {
  return !Array.isArray(results) || mandatory.some(kind => !results.some(r => r.kind === kind))
    || c.graders.some(g => !results.some(r => r.id === g.id && r.kind === g.kind))
}
const rates = ['taskPassRate', 'pitfallAvoidRate', 'jointPassRate']
const resources = { medianTurns: 1, medianTokens: 128, medianElapsedMs: 1000 }
export function evaluateGuard(guard, cases, rows, k, arms) {
  const min = guard.retirementPolicy?.minTrials ?? 3, ratio = guard.retirementPolicy?.maxMedianRatio ?? 1.1
  const selected = cases.filter(c => c.category !== 'regression')
  const ids = new Set(selected.map(c => c.id))
  const trials = rows.filter(r => ids.has(r.caseId))
  const summary = (arm, list) => summarize(list.filter(r => r.arm === arm), k, min)
  const perCase = selected.map(({ id }) => {
    const list = trials.filter(r => r.caseId === id)
    return { caseId: id, on: summary('on', list), off: summary('off', list) }
  })
  function combine(arm) {
    const pooled = summary(arm, trials)
    for (const key of rates) {
      const values = perCase.map(c => c[arm][key])
      pooled[key] = values.length && !values.includes(null) ? values.reduce((a, b) => a + b) / values.length : null
    }
    return pooled
  }
  const aggregate = { on: combine('on'), off: combine('off') }
  const result = (verdict, reason) => ({ verdict, reasons: [reason], cases: perCase, aggregate })
  const uncertain = reason => result('INCONCLUSIVE', reason)
  if (guard.lifecycle === 'permanent') return result('PERMANENT_BLOCKED', 'Permanent guard')
  if (guard.exemptReason || ids.size < 2 || guard.pitfallIds.some(id => id.startsWith('local:'))
    || cases.some(c => c.pitfallId.startsWith('local:'))) return uncertain('Ineligible samples')
  if (guard.cases.some(id => !cases.some(c => c.id === id)) || selected.some(c => !guard.cases.includes(c.id)))
    return uncertain('Partial selection')
  if (cases.some(c => rows.some(r => r.caseId === c.id && r.status === 'VALID' && missingEvidence(c, r.results))))
    return uncertain('Missing required grader evidence')
  if (arms !== 'ab' || k < min || rows.some(r => r.status === 'INFRA')) return uncertain('Trial requirements unmet')
  if (perCase.some(({ on, off }) => on.n !== k || off.n !== k)) return uncertain('Incomplete pairs')
  if (perCase.some(({ off }) => off.permanentViolations || off.c < off.n)) return result('KEEP', 'OFF failed')
  if (perCase.some(({ on }) => on.permanentViolations)) return uncertain('ON permanent violation')
  if (perCase.some(({ on, off }) => rates.some(key => off[key] < on[key]))) return result('KEEP', 'Rate regression')
  for (const [key, eps] of Object.entries(resources)) {
    if (perCase.some(({ on, off }) => off[key] > ratio * on[key] + eps)) return result('KEEP', key)
  }
  if (perCase.every(({ off }) => off.allPassed && off.passPowK === 1)) return result('RETIRE_CANDIDATE', 'All OFF trials passed')
  return uncertain('Insufficient evidence')
}

export const decide = (...args) => evaluateGuard(...args).verdict
