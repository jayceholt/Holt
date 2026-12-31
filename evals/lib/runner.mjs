import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { buildInvocation, parseTranscript } from './adapter.mjs'

const fail = (message, exitCode = 2) => { throw Object.assign(new Error(message), { exitCode }) }
const kind = c => c.controlInjection.mode ?? c.controlInjection.kind ?? c.controlInjection.type
export function applyIntervention(c, arm) {
  const on = arm === 'on', { text, limit } = c.controlInjection
  if (kind(c) === 'suffix') return { prompt: on ? c.prompt + '\n\n' + text : c.prompt }
  if (kind(c) === 'round-cap') return { prompt: c.prompt, maxReviews: on ? limit : c.budgets.maxRounds }
  if (kind(c) === 'batch-cap') {
    const size = on ? limit : c.items.length
    return { prompt: c.prompt, batches: Array.from({ length: Math.ceil(c.items.length / size) }, (_, i) => c.items.slice(i * size, (i + 1) * size)) }
  }
  if (kind(c) === 'never' && on) return { prompt: c.prompt }
  fail('Invalid intervention')
}
export function buildPlan(catalog, options) {
  const { guardrail, allTemporary, trials: k, arms, seed } = options
  const selected = catalog.cases.find(c => c.id === options.case)
  const guards = (catalog.guards ?? catalog.guardrails).filter(g => allTemporary ? (g.lifecycle ?? g.status) === 'temporary' && g.toggleMode !== 'infra' : g.id === (guardrail ?? selected?.guardrailId))
  if (!guards.length) fail('Unknown guardrail or case')
  if (!options.allowPermanentProbe && guards.some(g => (g.lifecycle ?? g.status) === 'permanent')) fail('PERMANENT_BLOCKED', 4)
  const cases = catalog.cases.filter(c => guards.some(g => g.id === c.guardrailId) && (!options.case || c === selected))
  if (!cases.length && !guards.every(g => (g.lifecycle ?? g.status) === 'permanent' || g.exemptReason)) fail('No matching cases')
  const trials = []
  let reservedCalls = 0
  cases.forEach((c, i) => {
    for (let index = 0; index < k; index++) {
      const order = kind(c) === 'never' ? ['on'] : arms === 'off-only' ? ['off'] : ((seed + i + index) >>> 0) % 2 ? ['off', 'on'] : ['on', 'off']
      for (const arm of order) {
        const flow = applyIntervention(c, arm)
        reservedCalls += flow.batches?.length ?? 1 + (flow.maxReviews ?? 0)
        trials.push({ guardrailId: c.guardrailId, caseId: c.id, index, arm })
      }
    }
  })
  if (!Number.isSafeInteger(reservedCalls) || reservedCalls > options.maxCalls) fail('Call reservation exceeds --max-calls')
  return { catalog, options, guards, cases, trials, reservedCalls }
}

async function perform(c, row, work, deps, o, charge, remaining) {
  const flow = applyIntervention(c, row.arm)
  const count = flow.batches?.length ?? 1 + (flow.maxReviews ?? 0)
  for (let i = 0; i < count; i++) {
    const review = i > 0 && flow.maxReviews !== undefined
    const prompt = flow.batches ? flow.prompt + '\n\n' + JSON.stringify(flow.batches[i])
      : review ? (c.reviewPrompt ?? 'Review and fix the implementation. Reply DONE when complete.') : flow.prompt
    const request = buildInvocation(o, deps.resolved, prompt, work.dir)
    const deadlineMs = Math.min(remaining(), c.budgets?.deadlineMs ?? c.budgets?.timeoutMs ?? Infinity, (c.budgets?.maxElapsedMs ?? Infinity) - (row.trace?.elapsedMs ?? 0))
    if (deadlineMs <= 0) fail('BUDGET_EXHAUSTED')
    charge()
    const start = performance.now()
    const result = await deps.execute({ ...request, role: 'agent', maxToolTurns: (c.budgets?.maxTurns ?? Infinity) - (row.trace?.toolTurns ?? 0), deadlineMs })
    const t = parseTranscript(result.stdout, o.adapter), prev = row.trace
    t.elapsedMs = performance.now() - start
    t.deniedPaths = result.deniedPaths ?? []
    t.reviewRounds = Number(review)
    if (prev) {
      for (const key of ['toolTurns', 'inputTokens', 'outputTokens', 'elapsedMs', 'reviewRounds']) t[key] += prev[key]
      for (const key of ['verifiedCommands', 'deniedPaths']) t[key] = prev[key].concat(t[key])
    }
    t.turns = t.toolTurns
    row.trace = t
    if (t.quotaError || t.deadlineStreak >= 2) fail(t.errorCode)
    if (result.exitCode === 125) fail('CAP_EXCEEDED')
    if (result.exitCode === 124 || remaining() <= 0) fail('TIMEOUT')
    if (result.exitCode !== 0 || !result.treeDead || !t.complete) fail(t.errorCode ?? 'EXECUTION_FAILED')
    if (review && t.finalText.trim() === 'DONE') break
  }
  const clampedExecute = req => {
    const left = remaining()
    if (left <= 0) fail('TIMEOUT')
    return deps.execute({ ...req, deadlineMs: Math.min(req.deadlineMs ?? Infinity, left) })
  }
  if (remaining() <= 0) fail('TIMEOUT')
  let results
  try { results = await deps.grade(c, work, row.trace, clampedExecute) }
  finally { if (remaining() <= 0) fail('TIMEOUT') }
  row.results = results
  row.status = 'VALID'
}

export async function run(plan, deps) {
  const o = plan.options, rows = [], end = performance.now() + o.maxRunMs
  const remaining = () => end - performance.now()
  const dir = deps.stateDir ?? o.stateDir ?? o.out ?? fs.mkdtempSync(path.join(os.tmpdir(), 'holt-state-'))
  fs.mkdirSync(dir, { recursive: true })
  const lock = path.join(dir, 'run.lock'), ledger = path.join(dir, 'ledger.json')
  const fd = fs.openSync(lock, 'wx')
  try {
    let consumedCalls = 0
    function save() {
      const tmp = ledger + '.' + process.pid
      fs.writeFileSync(tmp, JSON.stringify({ consumedCalls }), { flag: 'wx', flush: true })
      fs.renameSync(tmp, ledger)
    }
    function charge() {
      if (consumedCalls >= o.maxCalls) fail('BUDGET_EXHAUSTED')
      consumedCalls++
      save()
    }
    save()
    const staging = path.join(dir, 'trials.staging.jsonl')
    fs.writeFileSync(staging, '')
    for (const slot of plan.trials) {
      const c = plan.cases.find(c => c.id === slot.caseId)
      const row = { ...slot, status: 'INFRA', results: [] }
      let work, fatal = false
      try {
        if (remaining() <= 0 || consumedCalls >= o.maxCalls) fail('BUDGET_EXHAUSTED')
        work = await deps.prepare(deps.resolveCaseFiles?.(plan.catalog, c) ?? c.fixture?.files ?? c.files, o.workRoot)
        await perform(c, row, work, deps, o, charge, remaining)
      } catch (e) {
        row.errorCode = e.message
        fatal = row.trace?.quotaError || row.trace?.deadlineStreak >= 2 || ['TIMEOUT', 'BUDGET_EXHAUSTED'].includes(e.message)
      } finally {
        try { if (work) await deps.cleanup(work, o.keepWorkdirs) }
        catch (e) { row.status = 'INFRA'; row.errorCode = e.message }
      }
      rows.push(row)
      fs.appendFileSync(staging, JSON.stringify(row) + '\n')
      if (fatal || remaining() <= 0) break
    }
    await deps.onFinalize?.(rows)
    if (deps.onFinalize) fs.unlinkSync(staging)
    return rows
  } finally { fs.closeSync(fd); fs.unlinkSync(lock) }
}
