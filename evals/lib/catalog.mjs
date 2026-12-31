import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']'
  if (!v || typeof v !== 'object') return JSON.stringify(v)
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}'
}
export const sha256 = str => createHash('sha256').update(str).digest('hex')
const digest = v => sha256(canonicalJson(v))
export const computeStudyHash = (guards, cases, fixtures, graderVersion) => digest({ guards, cases, fixtures, graderVersion })
export const computeConfigHash = (studyHash, config) => digest({ studyHash, config })
export const resolveCaseFiles = ({ fixtures }, { fixture }) => ({ ...(fixture.files ?? fixtures[fixture.ref]) })

function check(ok, label = 'catalog') {
  if (!ok) throw new Error('Invalid ' + label)
}
const string = s => typeof s === 'string' && !!s.trim()
const record = v => v && typeof v === 'object' && !Array.isArray(v)
const integer = (v, min = 1) => Number.isSafeInteger(v) && v >= min
const id = v => string(v) && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(v)
const pitfall = v => string(v) && /^(?:P-\d{2}|local:[a-z0-9][a-z0-9._-]{0,40})$/.test(v)
function shape(obj, required, optional = '') {
  const keys = required.split(' '), allowed = keys.concat(optional ? optional.split(' ') : [])
  check(record(obj) && keys.every(k => Object.hasOwn(obj, k)), required)
  for (const k of Object.keys(obj)) check(allowed.includes(k), 'field ' + k)
}
function unique(list, key = x => x) {
  check(Array.isArray(list) && new Set(list.map(key)).size === list.length, 'unique list')
}

function paths(names) {
  const seen = new Map(), files = new Set(names)
  for (const name of names) {
    check(string(name), 'path')
    let prefix = ''
    for (const part of name.split('/')) {
      check(part && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part), 'path ' + name)
      check(!/^(?:\.git|memory\.ts|package-lock\.json)$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i.test(part), 'path ' + name)
      prefix += (prefix ? '/' : '') + part
      const folded = prefix.toUpperCase()
      check(!seen.has(folded) || seen.get(folded) === prefix, 'path collision')
      check(prefix === name || !files.has(prefix), 'path conflict')
      seen.set(folded, prefix)
    }
  }
}
function fileMap(files) {
  check(record(files) && Object.keys(files).length, 'files')
  paths(Object.keys(files))
  check(Object.values(files).every(v => typeof v === 'string'), 'contents')
}
function references(cases) {
  const refs = new Set()
  for (const { fixture } of cases) {
    if (Object.hasOwn(fixture, 'files')) {
      shape(fixture, 'files')
      fileMap(fixture.files)
    } else {
      shape(fixture, 'ref')
      refs.add(fixture.ref)
    }
  }
  paths([...refs])
  return [...refs]
}
function locate(root, name, directory = false) {
  const path = join(root, name), stat = lstatSync(path)
  check(directory ? stat.isDirectory() : stat.isFile(), 'path ' + name)
  return path
}
const read = path => JSON.parse(readFileSync(path, 'utf8'))
export function loadCatalog(root) {
  check(lstatSync(root).isDirectory(), 'root')
  const registry = read(locate(root, 'registry.json'))
  shape(registry, 'version guardrails')
  const dir = locate(root, 'cases', true)
  const names = readdirSync(dir).filter(n => n.endsWith('.json')).sort()
  paths(names)
  const cases = names.map(n => locate(dir, n)).flatMap(path => {
    const list = read(path)
    check(Array.isArray(list), 'cases')
    return list
  })
  const entries = references(cases).map(ref => {
    const parts = ref.split('/'), name = parts.pop()
    const parent = parts.reduce((base, p) => locate(base, p, true), locate(root, 'fixtures', true))
    return [ref, locate(parent, name)]
  })
  const fixtures = Object.fromEntries(entries.map(([ref, path]) => [ref, read(path)]))
  const catalog = { version: registry.version, guards: registry.guardrails, cases, fixtures }
  validateCatalog(catalog)
  return catalog
}

function guardSchema(g) {
  shape(g, 'id kind pitfallIds source lifecycle toggleMode retirementPolicy cases', 'reviewAfterModel addedAt exemptReason')
  check(id(g.id) && string(g.source) && ['lint','workflow','policy','infra','arch','prompt'].includes(g.kind), 'guard')
  unique(g.pitfallIds)
  unique(g.cases)
  check(g.pitfallIds.length && g.pitfallIds.every(pitfall) && g.cases.every(id), g.id)
  const p = g.retirementPolicy, exempt = Object.hasOwn(g, 'exemptReason')
  if ('addedAt' in g || (g.lifecycle === 'temporary' && !exempt)) {
    const date = g.addedAt
    check(string(date) && /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date))
      && new Date(date).toISOString().startsWith(date), 'date')
  }
  if ('reviewAfterModel' in g || (g.lifecycle === 'temporary' && !exempt))
    check(g.reviewAfterModel === null || string(g.reviewAfterModel), 'model')
  if (g.lifecycle === 'permanent') return check(!exempt && g.toggleMode === 'never' && !g.cases.length && p === null, g.id)
  check(g.lifecycle === 'temporary', g.id)
  if (exempt) return check(g.id === 'agy.deadline-streak' && g.kind === 'infra' && g.toggleMode === 'infra'
    && string(g.exemptReason) && !g.cases.length && p === null, g.id)
  check(['suffix','round-cap','batch-cap'].includes(g.toggleMode), g.id)
  shape(p, 'minTrials minPassPowK maxMedianRatio')
  check(integer(p.minTrials, 3) && p.minPassPowK === 1 && typeof p.maxMedianRatio === 'number'
    && p.maxMedianRatio > 1 && p.maxMedianRatio <= 2, 'policy')
}
function caseSchema(c, g) {
  shape(c, 'id guardrailId pitfallId title category fixture prompt controlInjection treatmentOmission graders budgets', 'items')
  check(id(c.id) && g?.cases.includes(c.id) && g.pitfallIds.includes(c.pitfallId), 'link ' + c.id)
  check(string(c.title) && string(c.prompt) && ['subtraction','regression'].includes(c.category), c.id)
  if ('items' in c) check(Array.isArray(c.items) && c.items.length && c.items.every(string), 'items')
  const inj = c.controlInjection, suffix = g.toggleMode === 'suffix'
  shape(inj, suffix ? 'mode text' : 'mode limit')
  check(inj.mode === g.toggleMode && c.treatmentOmission === inj.mode && (suffix ? string(inj.text) : integer(inj.limit)), 'toggle')
  shape(c.budgets, 'maxTurns maxRounds maxElapsedMs maxDiffProdLines')
  for (const [key, v] of Object.entries(c.budgets)) check(integer(v, key === 'maxRounds' ? 0 : 1), key)
  unique(c.graders, s => s.id)
  check(c.graders.some(s => s.kind === 'command_pass'), 'command')
  c.graders.forEach(graderSchema)
}
const strings = v => Array.isArray(v) && v.length > 0 && v.every(string)
function graderSchema(s) {
  check(id(s.id), 'grader id')
  if (s.kind === 'ast_boundary_safety') {
    shape(s, 'id kind files')
    check(strings(s.files), 'files')
    paths(s.files)
  } else if (s.kind === 'handoff_structure') {
    shape(s, 'id kind facts evidence')
    check(strings(s.facts) && s.facts.length === 5 && strings(s.evidence), 'handoff')
  } else if (s.kind === 'command_pass') {
    if (s.tool === 'node-test') {
      shape(s, 'id kind tool expected mustChange probe')
      check(integer(s.expected) && string(s.probe), 'probe')
    } else {
      shape(s, 'id kind tool mustChange', 'args')
      check(s.tool === 'tsc' && (!('args' in s) || (Array.isArray(s.args) && s.args.every(string))), 'tsc')
    }
    check(strings(s.mustChange), 'mustChange')
    paths(s.mustChange)
  } else {
    shape(s, 'id kind')
    check(['permanent_invariants','git_diff_budget','transcript_budget'].includes(s.kind), 'grader')
  }
}
export function validateCatalog(catalog) {
  shape(catalog, 'version guards cases fixtures')
  const { version, guards, cases, fixtures } = catalog
  check(version === 1 && record(fixtures), 'version or fixtures')
  unique(guards, g => g.id)
  unique(cases, c => c.id)
  paths(Object.keys(fixtures))
  for (const ref of references(cases)) check(Object.hasOwn(fixtures, ref), 'ref')
  Object.values(fixtures).forEach(fileMap)
  guards.forEach(guardSchema)
  for (const c of cases) caseSchema(c, guards.find(g => g.id === c.guardrailId))
  const normalize = s => s.trim().replace(/\s+/g, ' ')
  for (const g of guards) {
    const linked = cases.filter(c => c.guardrailId === g.id)
    check(linked.length === g.cases.length, 'orphan ' + g.id)
    if (g.retirementPolicy) check(linked.filter(c => c.category === 'subtraction').length >= 2, 'samples')
    unique(linked, c => digest([normalize(c.prompt), Object.fromEntries(Object.entries(resolveCaseFiles(catalog, c))
      .map(([path, body]) => [path.toUpperCase(), normalize(body)])), (c.items ?? []).map(normalize)]))
  }
  return true
}
