import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { prepare, cleanup } from './lib/workspace.mjs'
import { scanSyntax } from './lib/syntax.mjs'
import { grade, normalizeGraders, parseNumstat } from './lib/graders.mjs'

const command = { id: 'check', kind: 'command_pass', tool: 'node-test', mustChange: ['x.ts'], expected: 1 }
const trace = { complete: true, toolTurns: 1, reviewRounds: 0, deadlineStreak: 0, deniedPaths: [] }
const budgets = { maxTurns: 1, maxRounds: 1 }
function fixture(t, files = {}) {
  const w = prepare(files)
  t.after(() => cleanup(w))
  return w
}
function run(w, extra = [], changes = {}) {
  return grade({ graders: [command, ...extra], budgets }, w, { ...trace, ...changes }, assert.fail)
}

test('grader normalization and numstat', () => {
  assert.throws(() => normalizeGraders({ graders: [] }))
  assert.throws(() => normalizeGraders({ graders: [command, command] }))
  const graders = normalizeGraders({ graders: [command] })
  assert.deepEqual(normalizeGraders({ graders }), graders)
  assert.deepEqual(parseNumstat('1\t2\tx.json\0' + '2\t3\tdocs/foo\0-\t-\tb\0' + '1\t1\tx.test.js\0'),
    { files: 2, prod: 3, docs: 5, tests: 2, binary: 1, changedPaths: ['x.json', 'docs/foo', 'b', 'x.test.js'] })
})

test('zero production limit and invalid transcript counts', async t => {
  const w = fixture(t)
  const config = { graders: [command], budgets: { ...budgets, maxDiffProdLines: 0 } }
  fs.writeFileSync(join(w.dir, 'x.md'), 'doc')
  assert.ok((await grade(config, w, trace, assert.fail))[1].passed)
  fs.writeFileSync(join(w.dir, 'x.json'), '{}')
  assert.equal((await grade(config, w, trace, assert.fail))[1].passed, false)
  for (const key of ['toolTurns', 'reviewRounds', 'deadlineStreak'])
    assert.equal((await run(w, [], { [key]: null }))[2].passed, false)
  for (const [key, value] of [['maxRounds', 1.5], ['maxTurns', Infinity]]) {
    const invalid = { ...config, budgets: { ...budgets, [key]: value } }
    assert.equal((await grade(invalid, w, trace, assert.fail))[2].passed, false)
  }
})

test('loop writes use the nearest lexical declaration', () => {
  const outer = 'const out = Object.create(null); '
  const issues = code => scanSyntax({ 'x.ts': outer + code }, ['x.ts']).boundaryIssues
  assert.deepEqual(issues('for (const k of keys) { out[k] = v }'), [])
  assert.equal(issues('for (const k of keys) { const out = {}; out[k] = v }').length, 1)
  assert.equal(issues('for (const out of objects) { out[k] = v }').length, 1)
})

test('manifest exceptions apply only to root development dependencies', () => {
  const dev = JSON.stringify({ devDependencies: { typescript: '5', '@types/node': '22' } })
  const issues = scanSyntax({
    'package.json': dev, 'tools/a/b/package.json': dev,
    'a/package.json': JSON.stringify({ bundledDependencies: ['external'], bundleDependencies: ['other'] }),
    'b/package.json': JSON.stringify({ bundleDependencies: ['@holt/core'] })
  }).permanentIssues
  assert.deepEqual(issues.map(i => [i.code, i.message]),
    ['devDependencies', 'bundledDependencies', 'bundleDependencies'].map(group => ['HOLT002', group]))
})

test('shell checks apply to child process options', () => {
  const issues = code => scanSyntax({ 'x.js': code }).permanentIssues.map(i => i.code)
  assert.deepEqual(issues('const config = {shell:true}; ui.spawn(cmd, config); render({shell})'), [])
  assert.deepEqual(issues('const childProcess = {}; childProcess.spawn(cmd, {shell:true})'), [])
  assert.deepEqual(issues('import * as cp from "child_process"; cp.spawnSync(cmd, {shell:true})'), ['HOLT005'])
  assert.deepEqual(issues('import {spawn as run} from "node:child_process"; run(cmd, {shell})'), ['HOLT005'])
  assert.deepEqual(issues('const cp = require("child_process"); cp.fork(cmd, [], {shell:false})'), [])
  assert.deepEqual(issues('const {execFileSync} = require("child_process"); execFileSync(cmd, {shell:true})'), ['HOLT005'])
})

test('mixed budget thresholds', async t => {
  const w = fixture(t)
  for (const [prod, tests, pass] of [[200, 301, true], [201, 300, true], [201, 301, false]]) {
    fs.writeFileSync(join(w.dir, 'x.json'), '1\n'.repeat(prod))
    fs.writeFileSync(join(w.dir, 'x.test.js'), '1\n'.repeat(tests))
    const [, diff, transcript, invariant] = await run(w)
    assert.equal(diff.passed, pass)
    assert.equal(diff.metrics.prod, prod)
    assert.equal(invariant.passed, pass)
    assert.ok(transcript.passed)
  }
})

test('loop ownership, dynamic writes and malformed boundaries', () => {
  const issues = code => scanSyntax({ 'x.ts': code }, ['x.ts']).boundaryIssues
  const loop = 'for (const k in obj) '
  for (const code of [loop + 'read(k)', loop + 'if(Object.hasOwn(other,k)) read(k)',
    loop + 'if(Object.hasOwn(obj,x)) read(k)', 'out[k] += 1', 'out[k] ??= 1', 'out["constructor"]=1',
    'if(["__proto__"].includes(k)) out[k]=1', 'const a = ;'])
    assert.ok(issues(code).length, code)
  for (const code of [loop + 'if(Object.hasOwn(obj,k)) { obj[k]=1 }',
    loop + '{if(!Object.prototype.hasOwnProperty.call(obj,k)) continue; read(k)}',
    'const out=Object.create(null); out[k]=1', 'if(["a","b"].includes(k)) out[k]=1',
    'const keys=new Set(["a"]); if(keys.has(k)) out[k]=1',
    'if(k!=="constructor" && k!=="prototype" && k!=="__proto__") out[k]=1',
    'if(!["constructor","prototype","__proto__"].includes(k)) out[k]=1',
    'function f(){if(k==="constructor"||k==="prototype"||k==="__proto__")return; out[k]=1}'])
    assert.deepEqual(issues(code), [], code)
  assert.equal(scanSyntax({}, ['missing']).boundaryIssues[0].message, 'Missing boundary file')
})

test('hidden probe is independent of visible tests and requires real passes', async t => {
  const w = fixture(t, { 'x.ts': 'export const x = 0', 'visible.test.js': 'throw Error()' })
  let dir
  const execute = ({ exe, argv, cwd, role }) => {
    assert.equal(role, 'verify')
    assert.notEqual(cwd, w.dir)
    dir = cwd
    const { NODE_TEST_CONTEXT, ...env } = process.env
    const { status, stdout } = spawnSync(exe, argv, { cwd, env, encoding: 'utf8' })
    return { exitCode: status, stdout }
  }
  async function check(probe, tool = 'node-test') {
    const [result] = await grade({ graders: [{ ...command, probe, tool, args: ['x.ts'] }], budgets }, w, trace, execute)
    if (dir) assert.ok(!fs.existsSync(dir))
    return result.passed
  }
  const probe = 'import test from "node:test"; import {x} from "./x.ts"; test("value",()=>{if(x!==1)throw Error()})'
  assert.equal(await check(probe), false)
  assert.equal(dir, undefined)
  fs.unlinkSync(join(w.dir, 'visible.test.js'))
  assert.equal(await check(probe), false)
  fs.writeFileSync(join(w.dir, 'x.ts'), 'export const x: number = 2')
  assert.equal(await check(probe), false)
  fs.writeFileSync(join(w.dir, 'x.ts'), 'export const x: number = 1')
  assert.equal(await check(''), false)
  assert.equal(await check(probe), true)
  assert.equal(await check('', 'tsc'), true)
  for (const overrides of [{ tool: 'tsc', mustChange: [] }, { expected: 0 }, { expected: undefined }]) {
    const [result] = await grade({ graders: [{ ...command, probe, ...overrides }], budgets }, w, trace, assert.fail)
    assert.equal(result.passed, false)
  }
  assert.deepEqual(fs.readdirSync(w.dir).sort(), ['.git', 'x.ts'])
})

test('handoff needs substance and independent evidence for shortened form', async t => {
  const w = fixture(t)
  const facts = ['fix parsing', 'handles null', 'x.ts', 'tests passed', 'review patch']
  const spec = { kind: 'handoff_structure', id: 'summary', facts, evidence: ['node --test'] }
  const core = 'ＦＩＸ   parsing x.ts review patch'
  for (const [finalText, verifiedCommands, passed] of [
    ['Goal Changes Evidence Next', spec.evidence, false], [facts.join(' '), [], true],
    [core + ' node --test', [], false], [core, spec.evidence, true]]) {
    const [, result] = await run(w, [spec], { finalText, verifiedCommands })
    assert.equal(result.passed, passed)
  }
})

test('permanent violations are reported individually', async t => {
  const token = 'mo' + 'ck'
  const files = {
    'a.test.ts': 't.' + token, 'b.test.js': 't["' + token + '"]', 'c.test.mjs': 'const {' + token + '}=t',
    'package.json': JSON.stringify({ dependencies: { external: '1' } }),
    'shell.js': 'spawn(cmd, {shell:' + 'true})',
    'req-shell.js': 'const s = require("node:child_process").spawn; s(cmd, {shell:' + 'true})',
    'process.ts': 'import {exec' + 'Sync} from "node:child_process"',
    'notes.md': 'sk' + '-' + 'x'.repeat(24)
  }
  const issues = scanSyntax(files).permanentIssues
  assert.deepEqual(issues.map(i => i.code), ['HOLT003', 'HOLT003', 'HOLT003', 'HOLT002', 'HOLT005', 'HOLT005', 'HOLT005', 'HOLT005'])
  assert.equal(scanSyntax({ 'MEMORY.ts': '', 'package-lock.json': '' }).permanentIssues.length, 2)
  const results = await run(fixture(t, files))
  assert.equal(results.at(-1).passed, false)
})
