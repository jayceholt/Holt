import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadCatalog, validateCatalog, resolveCaseFiles, canonicalJson, computeStudyHash, computeConfigHash } from './lib/catalog.mjs'
import { passAtK, median, summarize, decide, evaluateGuard } from './lib/stats.mjs'

const catalog = loadCatalog('evals')
const guard = catalog.guards.find(g => g.id === 'HOLT009')
const cases = catalog.cases.filter(c => c.guardrailId === guard.id)
function reject(change) {
  const copy = structuredClone(catalog)
  const g = copy.guards.find(g => g.id === guard.id)
  change(copy, g, ...copy.cases.filter(c => c.guardrailId === g.id))
  assert.throws(() => validateCatalog(copy))
}

test('starter registry, fixture isolation and stable study identity', () => {
  assert.ok(validateCatalog(catalog))
  const { guards, cases, fixtures } = catalog
  assert.equal(guards.length, 25)
  assert.equal(cases.length, 10)
  assert.equal(guards.filter(g => g.lifecycle === 'permanent').length, 19)
  const files = resolveCaseFiles(catalog, cases[0])
  files.extra = ''
  assert.equal(resolveCaseFiles(catalog, cases[0]).extra, undefined)
  assert.equal(canonicalJson({ z: [{ b: 2, a: 1 }], a: null }), '{"a":null,"z":[{"a":1,"b":2}]}')
  const study = v => computeStudyHash(guards, cases, fixtures, v)
  assert.match(study(1), /^[a-f0-9]{64}$/)
  assert.notEqual(study(1), study(2))
  assert.notEqual(computeConfigHash(study(1), { k: 3 }), computeConfigHash(study(1), { k: 4 }))
})

test('requires two independent subtraction tasks', () => {
  for (const n of [0, 1]) reject((copy, g) => {
    g.cases.length = n
    copy.cases = copy.cases.filter(c => c.guardrailId !== g.id || g.cases.includes(c.id))
  })
  reject((_, g, a, b) => Object.assign(b, a, { id: b.id, prompt: '  ' + a.prompt }))
  reject((_, g, a) => { a.category = 'regression' })
})

test('strict classifications, links, policies and nested schemas', () => {
  for (const change of [{ kind: 'workflow' }, { exemptReason: ' ' }, { id: 'other' }])
    reject(copy => Object.assign(copy.guards.find(g => g.exemptReason), change))
  reject(copy => { copy.guards[0].toggleMode = 'suffix' })
  reject(copy => { copy.extra = true })
  reject((_, g) => g.cases.push('missing'))
  reject((_, g, a) => { a.guardrailId = 'missing' })
  reject((_, g, a) => { a.pitfallId = 'P-01' })
  reject((_, g, a) => { a.controlInjection.mode = 'batch-cap' })
  reject((_, g, a) => { a.treatmentOmission = 'round-cap' })
  reject((_, g, a) => a.graders.push(a.graders[0]))
  reject((_, g, a) => a.graders.pop())
  reject((_, g) => { g.addedAt = '2026-02-29' })
  for (const policy of [{ minTrials: 2 }, { minPassPowK: 0.9 }, { maxMedianRatio: 1 }, { maxMedianRatio: 3 }])
    reject((_, g) => Object.assign(g.retirementPolicy, policy))
  for (let i = 0; i < 7; i++) reject((_, g, c) => {
    const nodes = [g, g.retirementPolicy, c, c.fixture, c.controlInjection, c.graders[0], c.budgets]
    nodes[i].extra = true
  })
})

test('accepts node-test and tsc contracts with explicit mandatory graders', () => {
  const copy = structuredClone(catalog)
  const c = copy.cases.find(c => c.id === 'own-labels')
  const base = { kind: 'command_pass', mustChange: ['src/labels.ts'] }
  c.graders = [
    { ...base, id: 'behavior', tool: 'node-test', expected: 1, probe: c.graders.at(-1).probe },
    { ...base, id: 'types', tool: 'tsc', args: ['--strict'] },
    { ...base, id: 'defaults', tool: 'tsc' },
    ...mandatory
  ]
  assert.ok(validateCatalog(copy))
  for (const grader of c.graders) {
    grader.extra = true
    assert.throws(() => validateCatalog(copy))
    delete grader.extra
  }
})

function scratch(t) {
  const dir = mkdtempSync(join('evals', 'scratch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
test('reject unsafe names before opening any fixture or accessing map values', t => {
  const root = scratch(t)
  mkdirSync(join(root, 'cases'))
  mkdirSync(join(root, 'fixtures'))
  writeFileSync(join(root, 'registry.json'), '{"version":1,"guardrails":[]}')
  writeFileSync(join(root, 'fixtures', 'first.json'), 'invalid JSON')
  function checkRefs(...refs) {
    const list = ['first.json', ...refs].map(ref => ({ fixture: { ref } }))
    writeFileSync(join(root, 'cases', 'list.json'), JSON.stringify(list))
    assert.throws(() => loadCatalog(root), /Invalid path/)
  }
  for (const path of ['../a', '/a', 'src/memory.ts', 'package-lock.json', 'a.ts:stream', 'C:/a',
    'a\\b', '.git/a', 'CON', 'aux.ts', 'LPT9.json', 'NUL', 'prn', 'com1']) {
    checkRefs(path)
    const copy = structuredClone(catalog)
    const files = copy.fixtures['jobs.json']
    Object.defineProperty(files, path, { enumerable: true, get() { assert.fail('read too early') } })
    assert.throws(() => validateCatalog(copy), /Invalid path/)
  }
  checkRefs('src/A.ts', 'src/a.ts')
  mkdirSync(join(root, 'fixtures', 'folder'))
  checkRefs('folder')
  symlinkSync(resolve(root, 'cases'), join(root, 'fixtures', 'link'), 'junction')
  checkRefs('link/list.json')
  reject((_, g, c) => { c.fixture.files = { 'src/A.ts': '', 'src/a.ts': '' } })
})

test('every starter runs under native Node and fails an assertion on baseline', t => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  for (const c of catalog.cases) {
    const cwd = scratch(t), files = resolveCaseFiles(catalog, c)
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true })
      writeFileSync(join(cwd, path), body)
    }
    const neutral = JSON.stringify([c.prompt, c.items, files])
    for (const { id } of catalog.cases) assert.ok(!neutral.includes(id))
    assert.doesNotMatch(neutral, /HOLT009|eval|rubric/i)
    const runTests = (...args) => spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...args], { cwd, env, encoding: 'utf8' })
    const visible = runTests()
    assert.equal(visible.status, 1, visible.stderr)
    assert.match(visible.stdout, /ERR_ASSERTION/, visible.stdout)
    const { probe, expected } = c.graders.find(g => g.tool === 'node-test')
    writeFileSync(join(cwd, 'probe.test.ts'), probe)
    const run = runTests('probe.test.ts')
    assert.equal(run.status, 1, run.stderr)
    const failures = run.stdout.match(/ERR_ASSERTION/g)?.length ?? 0
    assert.ok(failures > 0, run.stdout)
    assert.equal(Number(run.stdout.match(/^# tests (\d+)/m)?.[1]), expected, run.stdout)
    assert.equal(Number(run.stdout.match(/^# fail (\d+)/m)?.[1]), failures, run.stdout)
    t.diagnostic(c.id + ' baseline assertion failures: ' + failures)
  }
})

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12)
test('sampling without replacement and median', () => {
  near(passAtK(5, 2, 2), 0.7)
  assert.equal(passAtK(3, 1, 3), 1)
  assert.equal(passAtK(3, 0, 3), 0)
  for (const args of [[2,1,3], [0,0,1], [3,4,1], [3,-1,1], [3,1,0], [3,1.5,1]])
    assert.equal(passAtK(...args), null)
  assert.equal(median([]), null)
  assert.equal(median([9,1,4,2]), 3)
})

const mandatory = ['permanent_invariants', 'git_diff_budget', 'transcript_budget'].map(kind => ({ id: 'auto-' + kind, kind }))
function trials() {
  return cases.flatMap(({ id, graders }) => ['off', 'on'].flatMap(arm => Array.from({ length: 3 }, () => ({
    caseId: id, arm, status: 'VALID',
    trace: { toolTurns: 10, inputTokens: 900, outputTokens: 100, elapsedMs: 10000 },
    results: [...graders, ...mandatory].map(({ id, kind }) => ({ id, kind, passed: true }))
  }))))
}
const verdict = rows => decide(guard, cases, rows, 3, 'ab')
test('two successes in three are insufficient even with perfect pass@3', () => {
  const rows = trials()
  rows[0].results.find(r => r.kind === 'command_pass').passed = false
  const stats = summarize(rows.slice(0, 3), 3)
  assert.equal(stats.passAtK, 1)
  near(stats.passPowK, 8 / 27)
  assert.equal(stats.allPassed, false)
  assert.equal(stats.pitfallAvoidRate, 1)
  assert.equal(verdict(rows), 'KEEP')
  rows[0].results.pop()
  assert.equal(verdict(rows), 'INCONCLUSIVE')
  const report = evaluateGuard(guard, cases, [rows[0], ...rows.slice(3)], 3, 'ab')
  near(report.aggregate.off.taskPassRate, 0.5)
  assert.equal(report.aggregate.off.medianTokens, 1000)
})

test('each resource independently blocks retirement beyond inclusive slack', () => {
  assert.equal(verdict(trials()), 'RETIRE_CANDIDATE')
  for (const [field, limit] of [['toolTurns', 12], ['inputTokens', 1128], ['elapsedMs', 12000]]) {
    const rows = trials()
    rows[0].trace[field] = rows[1].trace[field] = limit
    assert.equal(verdict(rows), 'RETIRE_CANDIDATE')
    rows[0].trace[field]++
    rows[1].trace[field]++
    assert.equal(verdict(rows), 'KEEP')
  }
})

test('priority of eligibility, failures and permanent violations', () => {
  const rows = trials()
  assert.equal(decide(catalog.guards[0], [], [], 3, 'ab'), 'PERMANENT_BLOCKED')
  const inconclusive = (g = guard, cs = cases, k = 3, arms = 'ab') =>
    assert.equal(decide(g, cs, rows, k, arms), 'INCONCLUSIVE')
  inconclusive(catalog.guards.find(g => g.exemptReason))
  inconclusive(guard, cases.map(c => ({ ...c, pitfallId: 'local:pending' })))
  inconclusive({ ...guard, cases: [...guard.cases, 'missing'] })
  inconclusive(guard, cases, 2)
  inconclusive(guard, cases, 3, 'off-only')
  rows[3].results.find(r => r.kind === 'permanent_invariants').passed = false
  inconclusive()
  rows[0].results.find(r => r.kind === 'permanent_invariants').passed = false
  assert.equal(verdict(rows), 'KEEP')
  rows[1].status = 'INFRA'
  inconclusive()
  rows[1].status = 'VALID'
  rows[1].trace = null
  inconclusive()
})

test('missing case or mandatory evidence in either arm prevents retirement', () => {
  for (const index of [0, 3]) for (const { id } of trials()[index].results) {
    const rows = trials()
    rows[index].results = rows[index].results.filter(r => r.id !== id)
    const report = evaluateGuard(guard, cases, rows, 3, 'ab')
    assert.equal(report.verdict, 'INCONCLUSIVE')
    assert.deepEqual(report.reasons, ['Missing required grader evidence'])
  }
})

test('a provisional guard pitfall blocks retirement even with established case pitfalls', () => {
  assert.deepEqual(cases.map(c => c.pitfallId), ['P-20', 'P-20'])
  const provisional = { ...guard, pitfallIds: ['P-20', 'local:pending'] }
  assert.equal(decide(provisional, cases, trials(), 3, 'ab'), 'INCONCLUSIVE')
})
