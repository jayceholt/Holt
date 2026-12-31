import ts from 'typescript'
import { FORBIDDEN_BASENAMES } from './workspace.mjs'

const K = ts.SyntaxKind, text = n => n?.getText()
const dangerous = ['__proto__', 'constructor', 'prototype']
const safe = n => ts.isNumericLiteral(n) || ts.isStringLiteral(n) && !dangerous.includes(n.text)
const secrets = /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----|gh[po]_[\da-zA-Z]{36}|sk-[\w-]{20,}|AKIA[A-Z0-9]{16}/
function own(n, obj, key) {
  return ts.isCallExpression(n) && ['Object.hasOwn', 'Object.prototype.hasOwnProperty.call'].includes(text(n.expression))
    && n.arguments.length === 2 && text(n.arguments[0]) === obj && text(n.arguments[1]) === key
}
const statements = n => ts.isBlock(n) ? n.statements : [n]
function exits(n, loop = false) {
  const first = statements(n)[0]
  return !!first && (ts.isContinueStatement(first) && !first.label ||
    !loop && (ts.isReturnStatement(first) || ts.isThrowStatement(first)))
}
function guardedLoop(n) {
  const body = statements(n.statement), first = body[0], obj = text(n.expression)
  const key = text(n.initializer.declarations?.[0]?.name ?? n.initializer)
  if (!first || !ts.isIfStatement(first) || first.elseStatement) return false
  const test = first.expression
  return body.length === 1 && own(test, obj, key) ||
    test.operator === K.ExclamationToken && own(test.operand, obj, key) && exits(first.thenStatement, true)
}

const checkers = new WeakMap()
function declaration(id) {
  if (!ts.isIdentifier(id)) return
  const sf = id.getSourceFile()
  if (!checkers.has(sf)) {
    const options = { noLib: true, noResolve: true, allowJs: true, types: [] }
    const host = { ...ts.createCompilerHost(options), getSourceFile: () => sf, fileExists: () => false, readFile: () => undefined }
    checkers.set(sf, ts.createProgram([sf.fileName], options, host).getTypeChecker())
  }
  return checkers.get(sf).getSymbolAtLocation(id)?.declarations?.[0]
}
function constant(id) {
  const d = declaration(id)
  if (d && ts.isVariableDeclaration(d) && d.end <= id.pos && d.parent.flags & ts.NodeFlags.Const) return d.initializer
}
function literalList(test, key) {
  if (!ts.isCallExpression(test) || text(test.arguments[0]) !== key || !ts.isPropertyAccessExpression(test.expression)) return
  const { name, expression } = test.expression
  const list = constant(expression) ?? expression
  const array = name.text === 'includes' ? list : name.text === 'has' && ts.isNewExpression(list)
    && text(list.expression) === 'Set' && list.arguments?.[0]
  if (!array || !ts.isArrayLiteralExpression(array)) return
  if (list !== expression && list.getSourceFile().text.slice(list.end, test.pos).includes(text(expression))) return
  return array.elements
}
function allowed(test, obj, key) {
  if (own(test, obj, key) || literalList(test, key)?.every(safe)) return true
  const excluded = new Set()
  function collect(n) {
    if (ts.isParenthesizedExpression(n)) return collect(n.expression)
    if (n.operatorToken?.kind === K.AmpersandAmpersandToken) { collect(n.left); collect(n.right) }
    if (n.operatorToken?.kind === K.ExclamationEqualsEqualsToken && text(n.left) === key && ts.isStringLiteral(n.right))
      excluded.add(n.right.text)
    if (n.operator === K.ExclamationToken)
      for (const item of literalList(n.operand, key) || []) if (ts.isStringLiteral(item)) excluded.add(item.text)
  }
  collect(test)
  return dangerous.every(k => excluded.has(k))
}
function protectedWrite({ expression, argumentExpression: index }) {
  const init = constant(expression)
  if (safe(index) || init && /^Object\.create\(\s*null\s*\)$/.test(text(init))) return true
  if (!ts.isIdentifier(index)) return false
  const obj = text(expression), key = index.text, rejected = new Set()
  function reject(n) {
    for (const item of literalList(n, key) || []) if (ts.isStringLiteral(item)) rejected.add(item.text)
    if (n.operatorToken?.kind === K.BarBarToken) { reject(n.left); reject(n.right) }
    if (n.operatorToken?.kind === K.EqualsEqualsEqualsToken && text(n.left) === key && ts.isStringLiteral(n.right))
      rejected.add(n.right.text)
  }
  for (let child = index.parent, p = child.parent; p && !ts.isFunctionLike(p); child = p, p = p.parent) {
    if (ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p)) break
    const before = p.statements?.filter(s => s.end <= child.pos)
    if (before?.some(s => !ts.isIfStatement(s) && text(s).includes(key))) break
    if (ts.isIfStatement(p) && p.thenStatement === child && allowed(p.expression, obj, key)) return true
    for (const s of [...(p.statements ?? [])].reverse()) {
      if (s.end > child.pos) continue
      if (!ts.isIfStatement(s) || !exits(s.thenStatement)) break
      const test = s.expression
      if (test.operator === K.ExclamationToken && allowed(test.operand, obj, key)) return true
      reject(test)
      if (dangerous.every(k => rejected.has(k))) return true
    }
  }
  return false
}

export function scanSyntax(files, boundaries = []) {
  const boundaryIssues = [], permanentIssues = []
  for (const file of new Set([...Object.keys(files), ...boundaries])) {
    const boundary = boundaries.includes(file)
    if (!Object.hasOwn(files, file)) {
      boundaryIssues.push({ file, line: 1, message: 'Missing boundary file' })
      continue
    }
    const source = files[file], test = /\.test\.[cm]?[jt]sx?$/i.test(file)
    const prod = !test && /\.[cm]?[jt]sx?$/i.test(file)
    const report = (code, message, line = 1) => permanentIssues.push({ file, line, code, message })
    if (FORBIDDEN_BASENAMES.has(file.split('/').pop().toLowerCase())) report('HOLT001', 'Forbidden file')
    const secret = secrets.exec(source)
    if (secret) report('HOLT005', 'Possible secret', source.slice(0, secret.index).split('\n').length)
    if (/(^|\/)package\.json$/.test(file)) {
      try {
        const manifest = JSON.parse(source)
        for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
          'bundledDependencies', 'bundleDependencies']) {
          const deps = manifest[group] ?? {}, names = Array.isArray(deps) ? deps : Object.keys(deps)
          const rootDev = file === 'package.json' && group === 'devDependencies'
          if (names.some(k => !/^@holt\/[^/]+$/.test(k) && !(rootDev && ['typescript', '@types/node'].includes(k))))
            report('HOLT002', group)
        }
      } catch { report('HOLT002', 'Invalid manifest') }
    }
    if (!boundary && !test && !prod) continue
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const line = pos => sf.getLineAndCharacterOfPosition(pos).line + 1
    const issue = (message, pos) => boundaryIssues.push({ file, line: line(pos), message })
    if (boundary) for (const d of sf.parseDiagnostics) issue('Syntax error', d.start)
    const moduleName = n => /^(node:)?child_process$/.test(n?.text)
    const processNames = new Set(['child_process', 'childProcess'])
    const loadsProcess = n => n && (ts.isAwaitExpression(n) || ts.isParenthesizedExpression(n)
      ? loadsProcess(n.expression) : ts.isCallExpression(n) && ['require', 'import'].includes(text(n.expression)) && moduleName(n.arguments[0]))
    for (const s of sf.statements) {
      if (ts.isImportDeclaration(s) && moduleName(s.moduleSpecifier)) {
        processNames.add(s.importClause?.name?.text)
        processNames.add(s.importClause?.namedBindings?.name?.text)
      }
      for (const d of s.declarationList?.declarations ?? [])
        if (loadsProcess(d.initializer)) processNames.add(text(d.name))
    }
    function processAccess(n) {
      if (ts.isImportSpecifier(n)) return moduleName(n.parent.parent.parent.moduleSpecifier)
      if (ts.isBindingElement(n)) return loadsProcess(n.parent.parent.initializer) ||
        processNames.has(text(n.parent.parent.initializer) ?? '')
      return !!n.expression && (processNames.has(text(n.expression)) || loadsProcess(n.expression))
    }
    function processObject(obj) {
      if (!obj || loadsProcess(obj)) return !!obj
      const d = declaration(obj)
      if (!d) return processNames.has(text(obj))
      if (ts.isNamespaceImport(d)) return moduleName(d.parent.parent.moduleSpecifier)
      if (ts.isImportClause(d)) return moduleName(d.parent.moduleSpecifier)
      return ts.isVariableDeclaration(d) && loadsProcess(d.initializer)
    }
    function unsafeShell(call) {
      const callee = ts.skipParentheses(call.expression)
      let method = ts.isIdentifier(callee) ? declaration(callee) ?? callee : callee
      if (ts.isVariableDeclaration(method) && method.initializer) method = ts.skipParentheses(method.initializer)
      const name = (method.propertyName ?? method.name ?? method.argumentExpression ?? method).text
      if (!/^(spawn(Sync)?|execFile(Sync)?|fork)$/.test(name)) return false
      if (ts.isBindingElement(method)) {
        if (!processObject(method.parent.parent.initializer)) return false
      } else if (ts.isImportSpecifier(method)) {
        if (!processAccess(method)) return false
      } else if (!ts.isIdentifier(method) && !processObject(method.expression)) return false
      return call.arguments.slice(1, 3).some(arg => {
        const options = constant(arg) ?? arg
        return ts.isObjectLiteralExpression(options) && options.properties.some(p =>
          (p.name?.text ?? p.name?.expression?.text) === 'shell' && p.initializer?.kind !== K.FalseKeyword)
      })
    }
    function visit(n) {
      if (boundary && ts.isForInStatement(n) && !guardedLoop(n)) issue('Unsafe for-in', n.getStart())
      if (boundary && ts.isBinaryExpression(n) && ts.isAssignmentOperator(n.operatorToken.kind)) {
        const left = ts.skipParentheses(n.left)
        if (ts.isElementAccessExpression(left) && !protectedWrite(left)) issue('Unsafe write', n.getStart())
      }
      const property = n.propertyName ?? n.name ?? n.argumentExpression
      const name = property?.text ?? property?.expression?.text
      const access = ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isBindingElement(n)
      if (test && name === 'mock' && (access || ts.isShorthandPropertyAssignment(n)))
        report('HOLT003', 'Forbidden test double', line(n.getStart()))
      if (prod && ((access || ts.isImportSpecifier(n)) && /^exec(Sync)?$/.test(name) && processAccess(n) ||
          ts.isCallExpression(n) && (unsafeShell(n) || /git.*worktree.*remove.*-(?:f\b|-force)/s.test(text(n)))))
        report('HOLT005', 'Unsafe command', line(n.getStart()))
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return { boundaryIssues, permanentIssues }
}
