import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { main } from './run-eval.mjs'
import { parseArgs, buildInvocation, resolveCodex, checkCodexVersion } from './lib/adapter.mjs'
import { compareBaseline } from './lib/report.mjs'

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '测试 目录 a&b;c '))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const args = ['--case', 'c', '--model', 'gpt-6.1-terra']
const fake = path.join(import.meta.dirname, 'fake-agent.mjs')
const catalog = { guards: [{ id: 'g', lifecycle: 'temporary' }], cases: [
  { id: 'c', guardrailId: 'g', files: {}, prompt: 'a&b;c', controlInjection: { mode: 'suffix', text: 'rule' } }
] }
const deps = {
  loadCatalog: () => catalog, prepare: (_, dir) => ({ dir }), cleanup() {},
  grade: (_, work, trace) => [{ passed: trace.finalText === 'PASS' }],
  evaluateGuard: (_, cases, rows) => rows.every(r => r.status === 'VALID' && r.results[0].passed) ? 'RETIRE_CANDIDATE' : 'KEEP'
}

test('Codex version probe uses literal file path and strict version gate', t => {
  const codexBin = path.join(temp(t), 'a&b;c.mjs')
  for (const version of ['0.118.0', '0.180.0-alpha.5.1', '0.181.0']) {
    fs.writeFileSync(codexBin, 'if (process.argv[2] === "--version") console.log("codex-cli ' + version + '")')
    if (version === '0.118.0') assert.throws(() => resolveCodex({ codexBin }), /Unsupported/)
    else assert.deepEqual(resolveCodex({ codexBin }), { exe: codexBin, version })
  }
  for (const v of ['0.180.0-beta', '1.0', '0.181.0 extra']) assert.throws(() => checkCodexVersion('codex-cli ' + v))
  const before = process.env.PATH
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex path '))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const pinned = path.join(dir, 'probe.mjs')
    fs.copyFileSync(codexBin, pinned)
    process.env.PATH = dir
    assert.equal(resolveCodex({ codexBin: 'probe.mjs' }).exe, pinned)
    assert.equal(resolveCodex({ codexBin: path.relative(process.cwd(), codexBin) }).exe, codexBin)
  } finally { process.env.PATH = before }
  const o = parseArgs(args)
  assert.equal(o.tier, 'default')
  const invocation = buildInvocation(o, { exe: codexBin }, 'a&b;c', '测试 目录')
  assert.ok(invocation.argv.includes('service_tier="default"'))
  assert.equal(invocation.stdin, 'a&b;c')
})

test('invalid flags, unsupported priority and incompatible modes', async () => {
  for (const model of ['gpt-6.3-astra', 'gpt-6-luna'])
    assert.equal(parseArgs(['--case', 'c', '--model', model, '--tier', 'priority']).tier, 'priority')
  for (const bad of [['--tier', 'priority'], ['--unknown'], ['--case', 'c'], ['--guardrail', 'g'], ['--trials', '31'],
    ['--all-temporary'], ['--seed', '4294967296'], ['--max-run-ms', 'Infinity'], ['--dry-run', '--validate-only'],
    ['--adapter', 'cmd', '--cmd', 'node agent.mjs'], ['--cmd', fake, '--runner-cmd', fake], ['--model']]) {
    assert.equal(await main([...args, ...bad], deps), 2)
  }
  assert.throws(() => parseArgs(['--case', 'c', '--model', 'unknown', '--tier', 'priority']))
})

test('reservation and validation precede any probe, dry run skips execution', async () => {
  let calls = 0
  const local = { ...deps, resolveCodex() { calls++ }, execute() { calls++ } }
  assert.equal(await main(['--validate-only'], local), 0)
  assert.equal(await main([...args, '--max-calls', '5'], local), 2)
  assert.equal(await main([...args, '--adapter', 'cmd', '--runner-cmd', fake, '--dry-run'], local), 0)
  assert.equal(calls, 0)
})

test('offline CLI reports and baseline checks', async t => {
  const out = temp(t), cmd = path.join(out, 'a&b;c 测试.mjs')
  fs.copyFileSync(fake, cmd)
  const flags = [...args, '--trials', '1', '--adapter', 'cmd', '--cmd', cmd, '--work-root', out, '--out', out]
  assert.equal(await main(flags, deps), 0)
  const read = name => fs.readFileSync(path.join(out, name), 'utf8')
  const report = JSON.parse(read('report.json'))
  assert.equal(report.tier, 'default')
  assert.equal(report.guards[0].verdict, 'RETIRE_CANDIDATE')
  assert.match(read('report.md'), /OFF pass@k/)
  assert.deepEqual(read('trials.jsonl').trim().split('\n').map(s => JSON.parse(s).arm), ['off', 'on'])
  assert.equal(fs.readdirSync(out).length, 5)
  const baseline = path.join(out, 'report.json')
  assert.equal(compareBaseline(report, baseline)[0].previous, 'RETIRE_CANDIDATE')
  assert.throws(() => compareBaseline({ studyHash: 'other' }, baseline), /studyHash/)
  const changed = { ...deps, GRADER_VERSION: '2' }
  assert.equal(await main([...flags, '--compare', baseline], changed), 2)
  assert.deepEqual(JSON.parse(read('report.json')), report)
})

test('mixed result precedence', async t => {
  const out = temp(t)
  const guards = ['KEEP', 'INCONCLUSIVE', 'PERMANENT_BLOCKED', 'ERROR'].map(id => ({ id, lifecycle: 'temporary' }))
  const local = { ...deps, evaluateGuard: g => g.id, execute: () => ({ exitCode: 1, stdout: '' }),
    loadCatalog: () => ({ guards, cases: guards.map(g => ({ ...catalog.cases[0], id: g.id, guardrailId: g.id })) }) }
  for (const expected of [2, 4, 3, 1]) {
    assert.equal(await main(['--all-temporary', '--model', 'm', '--trials', '1', '--adapter', 'cmd', '--cmd', fake, '--out', out], local), expected)
    guards.pop()
  }
})
