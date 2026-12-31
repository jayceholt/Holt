import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { parseArgs, parseTranscript, createLocalExecute } from './lib/adapter.mjs'
import { buildPlan, applyIntervention, run } from './lib/runner.mjs'

const cmd = path.join(import.meta.dirname, 'fake-agent.mjs')
const options = parseArgs(['--model', 'm', '--case', 'c', '--adapter', 'cmd', '--cmd', cmd])
const base = { id: 'c', guardrailId: 'g', prompt: '字 \r\n ', files: {}, controlInjection: { mode: 'suffix', text: 'control' } }
const batch = { ...base, items: [1, 2, 3], controlInjection: { mode: 'batch-cap', limit: 2 } }
const round = { ...base, budgets: { maxRounds: 4 }, controlInjection: { mode: 'round-cap', limit: 2 } }
const catalog = c => ({ guards: [{ id: 'g', lifecycle: 'temporary' }], cases: [c] })
const plan = (c, extra) => buildPlan(catalog(c), { ...options, trials: 1, arms: 'off-only', ...extra })
function setup(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), '测试 目录 a&b;c'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  return { stateDir, prepare: () => ({ dir: stateDir }), cleanup() {}, grade: () => [], execute: createLocalExecute() }
}
const jsonl = events => events.map(e => JSON.stringify(e)).join('\n')
const good = jsonl([{ type: 'usage', input: 2, output: 4 }, { type: 'done' }])
const success = { stdout: good, treeDead: true, exitCode: 0 }

test('paired order, intervention boundaries and reservations', () => {
  const a = buildPlan(catalog(base), options)
  assert.deepEqual(a.trials, buildPlan(catalog(base), options).trials)
  assert.deepEqual(a.trials.map(t => t.arm), ['off', 'on', 'on', 'off', 'off', 'on'])
  assert.equal(applyIntervention(base, 'off').prompt, base.prompt)
  assert.equal(applyIntervention(base, 'on').prompt, base.prompt + '\n\ncontrol')
  assert.deepEqual(applyIntervention(batch, 'on').batches, [[1, 2], [3]])
  assert.deepEqual(applyIntervention(batch, 'off').batches, [batch.items])
  assert.equal(applyIntervention(round, 'on').maxReviews, 2)
  assert.equal(applyIntervention(round, 'off').maxReviews, 4)
  assert.equal(plan(round, { arms: 'ab' }).reservedCalls, 8)
  assert.equal(plan(batch, { arms: 'ab' }).reservedCalls, 3)
  assert.throws(() => plan(round, { maxCalls: 4 }), { exitCode: 2 })
  assert.throws(() => plan(base, { case: 'unknown' }))
  const permanent = catalog(base)
  permanent.guards[0].lifecycle = 'permanent'
  assert.throws(() => buildPlan(permanent, options), { exitCode: 4 })
})

test('Codex usage, command evidence and duplicate events', () => {
  const item = { type: 'item.completed', item: { type: 'command_execution', id: 'a', exit_code: 0, command: 'node --test' } }
  const end = { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } }
  for (const type of ['tool_completed', 'message', 'usage', 'done']) {
    const malformed = parseTranscript(good + '\n' + jsonl([{ type }]), 'cmd')
    assert.equal(malformed.complete, false)
    assert.equal(malformed.errorCode, 'TRAILING_EVENTS')
  }
  const trailing = parseTranscript(jsonl([end, item]), 'codex')
  assert.equal(trailing.complete, false)
  assert.equal(trailing.errorCode, 'TRAILING_EVENTS')
  assert.ok(parseTranscript(jsonl([end, { type: 'turn.started' }, item, end]), 'codex').complete)
  const trace = parseTranscript(jsonl([item, item, end, end, { type: 'turn.started' }, end]), 'codex')
  assert.equal(trace.complete, true)
  assert.equal(trace.toolTurns, 1)
  assert.deepEqual(trace.verifiedCommands, ['node --test'])
  assert.equal(trace.inputTokens, 2)
  assert.equal(parseTranscript(good + '\n{', 'cmd').errorCode, 'CORRUPT_JSONL')
  assert.equal(parseTranscript(good.replace('2', '-2'), 'cmd').complete, false)
  assert.equal(parseTranscript(good.split('\n')[0], 'cmd').complete, false)
})

for (const mode of ['dup-tool', 'hang', 'corrupt', 'missing-usage', 'quota', 'deadline2', 'review-done']) {
  test('local child ' + mode, { timeout: 15000 }, async t => {
    const deps = setup(t), before = process.env.FAKE_AGENT_MODE
    process.env.FAKE_AGENT_MODE = mode
    t.after(() => { if (before === undefined) delete process.env.FAKE_AGENT_MODE; else process.env.FAKE_AGENT_MODE = before })
    const c = mode === 'dup-tool' ? base : { ...round, budgets: { maxRounds: 4, deadlineMs: mode === 'hang' ? 150 : 5000 } }
    const fatal = ['hang', 'quota', 'deadline2'].includes(mode), execute = deps.execute
    let launched = 0, cleaned = 0
    deps.execute = req => { launched++; return execute(req) }
    deps.cleanup = () => { cleaned++ }
    const rows = await run(plan(c, { trials: fatal ? 3 : 1 }), deps), [r] = rows
    if (fatal) assert.deepEqual([rows.length, launched, cleaned], [1, 1, 1])
    const calls = JSON.parse(fs.readFileSync(path.join(deps.stateDir, 'ledger.json'))).consumedCalls
    assert.equal(calls, mode === 'review-done' ? 2 : 1)
    assert.equal(r.status, ['dup-tool', 'review-done'].includes(mode) ? 'VALID' : 'INFRA')
    if (mode === 'dup-tool') assert.equal(r.trace.toolTurns, 1)
    if (mode === 'deadline2') assert.equal(r.trace.deadlineStreak, 2)
    if (mode === 'quota') assert.equal(r.trace.quotaError, true)
    if (mode === 'hang') assert.equal(r.errorCode, 'TIMEOUT')
    if (mode === 'review-done') assert.equal(r.trace.reviewRounds, 1)
  })
}

test('concurrent lock, durable charge, cleanup on grade error', async t => {
  const deps = setup(t), requests = []
  let cleaned = 0, locked = false
  deps.execute = async request => {
    requests.push(request)
    await assert.rejects(run(plan(base), deps), { code: 'EEXIST' })
    locked = JSON.parse(fs.readFileSync(path.join(deps.stateDir, 'ledger.json'))).consumedCalls === requests.length
    return success
  }
  deps.grade = () => { throw Error('grading') }
  deps.cleanup = () => { cleaned++ }
  const [r] = await run(plan(batch, { arms: 'ab' }), deps)
  assert.equal(r.errorCode, 'grading')
  assert.equal(cleaned, 2)
  assert.equal(locked, true)
  assert.equal(requests.length, 3)
  assert.ok(requests.every(q => q.cwd === deps.stateDir && JSON.parse(q.stdin).tier === 'default'))
  assert.equal(fs.existsSync(path.join(deps.stateDir, 'run.lock')), false)
  deps.grade = () => []
  deps.cleanup = () => { throw Error('cleanup') }
  assert.equal((await run(plan(base), deps))[0].status, 'INFRA')
})

test('live tool cap stops a child without waiting for its deadline', { timeout: 15000 }, async t => {
  const deps = setup(t)
  const script = path.join(deps.stateDir, 'over cap.mjs')
  fs.writeFileSync(script, `
    for (const id of ['a', 'a', 'b']) console.log(JSON.stringify({ type: 'tool_completed', id }))
    setInterval(() => {}, 1000)
  `)
  const c = { ...base, budgets: { maxTurns: 1, deadlineMs: 5000 } }
  const [r] = await run(plan(c, { cmd: script }), deps)
  assert.equal(r.errorCode, 'CAP_EXCEEDED')
  assert.equal(r.trace.toolTurns, 2)
})

test('global exhaustion prevents any new execution', async t => {
  const deps = setup(t)
  let calls = 0
  deps.execute = () => { calls++; return success }
  const rows = await run(plan(base, { maxRunMs: Number.MIN_VALUE }), deps)
  assert.equal(calls, 0)
  assert.equal(rows[0].errorCode, 'BUDGET_EXHAUSTED')
})

test('deadline settles despite inherited pipes in a detached grandchild', async t => {
  const { execute, stateDir: cwd } = setup(t)
  const script = path.join(cwd, 'parent.mjs')
  fs.writeFileSync(script, `
    import { spawn } from 'node:child_process'
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'],
      { detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref()
    console.log('ready')
    setInterval(() => {}, 1000)
  `)
  const start = performance.now()
  const result = await execute({ exe: script, argv: [], cwd, deadlineMs: 700 })
  assert.match(result.stdout, /ready/)
  assert.equal(result.exitCode, 124)
  assert.ok(performance.now() - start < 3000)
})

test('verification respects remaining time and late grades cannot pass', async t => {
  const deps = setup(t), deadlines = []
  deps.execute = req => { if (req.role === 'verify') deadlines.push(req.deadlineMs); return success }
  deps.grade = async (_, work, trace, execute) => {
    await execute({ role: 'verify', deadlineMs: 5 })
    await execute({ role: 'verify' })
    await new Promise(resolve => setTimeout(resolve, 350))
    return []
  }
  const rows = await run(plan(base, { trials: 2, maxRunMs: 300 }), deps)
  assert.equal(deadlines[0], 5)
  assert.ok(deadlines[1] > 0 && deadlines[1] <= 300)
  assert.deepEqual(rows.map(r => [r.status, r.errorCode]), [['INFRA', 'TIMEOUT']])
})

test('finalization holds lock and preserves prior publication until replacement', async t => {
  const deps = setup(t), out = deps.stateDir
  const published = path.join(out, 'trials.jsonl')
  fs.writeFileSync(published, 'previous')
  deps.execute = () => success
  deps.onFinalize = async rows => {
    await assert.rejects(run(plan(base), deps), { code: 'EEXIST' })
    assert.equal(fs.readFileSync(published, 'utf8'), 'previous')
    assert.equal(fs.readFileSync(path.join(out, 'trials.staging.jsonl'), 'utf8'), jsonl(rows) + '\n')
    throw Error('publication failed')
  }
  await assert.rejects(run(plan(base, { out }), deps), /publication failed/)
  assert.ok(!fs.existsSync(path.join(out, 'run.lock')))
})

test('trailing errors trigger fatal stop and trailing codex events fail', async t => {
  const deps = setup(t); let calls = 0
  deps.execute = () => ({ exitCode: 0, treeDead: true, stderr: '', stdout: jsonl([{ type: 'usage', input: 1, output: 1 }, { type: 'done' }, { type: 'error', code: 'QUOTA_EXCEEDED' }]) + (++calls ? '' : '') })
  assert.equal((await run(plan(base, { trials: 3 }), deps)).length, 1)
  assert.equal(calls, 1)
  for (const extra of [{ type: 'item.started', item: { id: 'x' } }, { type: 'item.updated', item: { id: 'x' } }, { type: 'turn.completed', turn_id: 2, usage: { input_tokens: 1, output_tokens: 1 } }]) {
    const tr = parseTranscript(jsonl([{ type: 'turn.started' }, { type: 'turn.completed', turn_id: 1, usage: { input_tokens: 1, output_tokens: 1 } }, extra]), 'codex')
    assert.equal(tr.complete, false)
    assert.equal(tr.errorCode, 'TRAILING_EVENTS')
  }
})
