import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const fail = message => { throw Object.assign(new Error(message), { exitCode: 2 }) }
const flags = 'all-temporary keep-workdirs allow-permanent-probe dry-run validate-only'.split(' ')
const values = 'guardrail case model effort tier trials arms adapter cmd codex-bin isolate max-calls max-run-ms seed work-root out compare'.split(' ')
export function parseArgs(argv) {
  const o = { effort: 'low', tier: 'default', trials: 3, arms: 'ab', adapter: 'codex', maxCalls: 120, maxRunMs: 3600000, seed: 1 }
  const seen = new Set()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], name = arg === '--runner-cmd' ? 'cmd' : arg.slice(2)
    if (!arg.startsWith('--') || seen.has(name) || ![...flags, ...values].includes(name)) fail('Invalid or duplicate ' + arg)
    seen.add(name)
    const key = name.replace(/-(.)/g, (_, c) => c.toUpperCase())
    if (flags.includes(name)) { o[key] = true; continue }
    const v = argv[++i]
    if (!v?.trim() || v.startsWith('--')) fail('Missing value for ' + arg)
    o[key] = typeof o[key] === 'number' ? Number(v) : v
  }
  const n = [o.guardrail, o.allTemporary, o.case].filter(Boolean).length
  if (n > 1 || (!o.validateOnly && (!n || !o.model)) || (o.validateOnly && o.dryRun)) fail('Invalid selection, model or mode')
  for (const [key, choices] of Object.entries({ effort: 'low medium high xhigh max', tier: 'default priority', arms: 'ab off-only', adapter: 'codex cmd' }))
    if (!choices.split(' ').includes(o[key])) fail('Invalid --' + key)
  if (o.tier === 'priority' && !['gpt-6.3-astra', 'gpt-6-luna'].includes(o.model)) fail('Unsupported priority model')
  for (const [v, min, max] of [[o.seed, 0, 0xffffffff], [o.trials, 1, 30], [o.maxCalls, 1, Number.MAX_SAFE_INTEGER]])
    if (!Number.isSafeInteger(v) || v < min || v > max) fail('Invalid integer option')
  if (!Number.isFinite(o.maxRunMs) || o.maxRunMs <= 0) fail('Invalid run duration')
  if (o.isolate && (!path.isAbsolute(o.isolate) || !o.isolate.endsWith('.mjs'))) fail('Expected absolute --isolate module')
  if (o.adapter === 'cmd' ? !o.cmd || !path.isAbsolute(o.cmd) || o.codexBin || !fs.statSync(o.cmd).isFile() : o.cmd) fail('Invalid --cmd or adapter')
  if (o.cmd && !o.cmd.endsWith('.mjs')) {
    if (win && !/\.exe$/i.test(o.cmd)) fail('Expected executable or .mjs')
    fs.accessSync(o.cmd, fs.constants.X_OK)
  }
  return o
}

export function checkCodexVersion(output) {
  const version = /^codex-cli (\S+)$/.exec(output.trim())?.[1]
  if (version === '0.180.0-alpha.5.1') return version
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version) || (+version.split('.')[0] === 0 && +version.split('.')[1] < 180))
    fail('Unsupported Codex version: ' + output.trim())
  return version
}
const win = process.platform === 'win32'
function desktop() {
  const dir = path.join(process.env.LOCALAPPDATA || '', 'OpenAI/Codex/bin')
  if (!process.env.LOCALAPPDATA || !fs.existsSync(dir)) return
  const files = fs.readdirSync(dir).map(d => path.join(dir, d, 'codex.exe')).filter(f => fs.statSync(f, { throwIfNoEntry: false })?.isFile())
  const time = f => fs.statSync(f).mtimeMs
  files.sort((a, b) => time(b) - time(a))
  if (files.length > 1 && time(files[0]) === time(files[1])) fail('Ambiguous Desktop installation')
  return files[0]
}
function command(exe, args) {
  if (exe.endsWith('.mjs')) return [process.execPath, [exe, ...args]]
  if (/\.ps1$/i.test(exe)) return ['powershell.exe', ['-NoProfile', '-File', exe, ...args]]
  return [exe, args]
}
export function resolveCodex(o) {
  const name = o.codexBin || process.env.HOLT_CODEX_EXE || desktop() || (win ? 'codex.exe' : 'codex')
  const dirs = path.basename(name) === name ? (process.env.PATH ?? '').split(path.delimiter) : [process.cwd()]
  const extensions = win && !path.extname(name) ? (process.env.PATHEXT || '.EXE').split(';') : ['']
  const found = dirs.flatMap(dir => extensions.map(ext => path.resolve(dir.replace(/^"|"$/g, ''), name + ext)))
    .find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile())
  if (!found) fail('Cannot locate Codex: ' + name)
  const exe = fs.realpathSync(found)
  if (!o.codexBin && /\.ps1$/i.test(exe)) fail('Explicit --codex-bin required')
  const p = spawnSync(...command(exe, ['--version']), { encoding: 'utf8', shell: false, timeout: 10000 })
  if (p.error || p.status !== 0) fail('Cannot probe Codex: ' + exe)
  return { exe, version: checkCodexVersion(p.stdout) }
}
export function buildInvocation({ adapter, cmd, model, effort, tier }, resolved, prompt, cwd) {
  if (adapter === 'cmd') return { exe: cmd.endsWith('.mjs') ? process.execPath : cmd, argv: cmd.endsWith('.mjs') ? [cmd] : [], cwd, stdin: JSON.stringify({ prompt, model, effort, tier }) }
  return { exe: resolved.exe, cwd, stdin: prompt, argv: ['exec', '--json', '--ephemeral', '--sandbox', 'workspace-write', '--model', model,
    '-c', 'model_reasoning_effort="' + effort + '"', '-c', 'service_tier="' + tier + '"', '--skip-git-repo-check', '-'] }
}

const tools = new Set('command_execution mcp_tool_call web_search file_change tool_call collab_tool_call'.split(' '))
export function parseTranscript(jsonl, adapter) {
  const ids = new Set(), turns = new Set(), verifiedCommands = []
  let inputTokens = 0, outputTokens = 0, deadlineStreak = 0, quotaError = false, finalText = '', errorCode = null
  let done = false, used = false, turn = 0, corrupt = false
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line), real = adapter === 'codex', t = e.type
      if (t !== 'error' && t !== 'turn.failed' && deadlineStreak < 2) deadlineStreak = 0
      if (t === 'error' || t === 'turn.failed') {
        const code = e.code || e.error?.code || e.error?.message || e.message || 'ERROR'
        quotaError ||= /usage_limit|QUOTA_EXCEEDED/i.test(code)
        deadlineStreak = code === 'DEADLINE_EXCEEDED' ? deadlineStreak + 1 : 0
        errorCode = code
        continue
      }
      const dupTurn = real && t === 'turn.completed' && turns.has(e.turn_id ?? e.turnId ?? turn)
      if (done && (!real || (t !== 'turn.started' && !dupTurn))) { errorCode ??= 'TRAILING_EVENTS'; continue }
      if (t === 'turn.started') { turn++; done = false; used = false }
      else if (t === (real ? 'item.completed' : 'tool_completed')) {
        const item = real ? e.item : e
        if (item.type === 'agent_message') finalText = item.text
        if (!real || tools.has(item.type)) {
          if (!item.id) corrupt = true
          if (!ids.has(item.id) && (item.exit_code ?? item.exitCode) === 0 && typeof item.command === 'string') verifiedCommands.push(item.command)
          ids.add(item.id)
        }
      } else if (!real && t === 'message') finalText = e.text
      else if (!real && t === 'done') done = true
      else if (t === (real ? 'turn.completed' : 'usage')) {
        done = real
        const u = e.usage ?? e, key = e.turn_id ?? e.turnId ?? turn
        const a = real ? u.input_tokens : u.input, b = real ? u.output_tokens : u.output
        if (![a, b].every(v => Number.isFinite(v) && v >= 0)) errorCode = 'INVALID_USAGE'
        else if (!turns.has(key)) { turns.add(key); used = true; inputTokens += a; outputTokens += b }
      }
    } catch { corrupt = true }
  }
  if (corrupt) errorCode = 'CORRUPT_JSONL'
  const complete = done && used && !errorCode && Number.isFinite(inputTokens + outputTokens)
  return { toolTurns: ids.size, reviewRounds: 0, inputTokens, outputTokens, elapsedMs: 0, deadlineStreak, quotaError,
    finalText, verifiedCommands, deniedPaths: [], complete, errorCode: errorCode ?? (complete ? null : 'INCOMPLETE') }
}

export function createLocalExecute() {
  return ({ exe, argv, cwd, stdin, deadlineMs, role, maxToolTurns }) => new Promise((resolve, reject) => {
    const child = spawn(...command(exe, argv), { cwd, shell: false, detached: !win })
    let stdout = '', stderr = '', stopped = false, treeDead = true, cap = false
    function stop() {
      if (stopped || !child.pid) return
      stopped = true
      try {
        if (win) treeDead = spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { shell: false, timeout: 10000 }).status === 0
        else process.kill(-child.pid, 'SIGKILL')
      } catch { treeDead = false }
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      clearTimeout(timer)
      timer = setTimeout(finish, 200)
      if (!treeDead) child.kill('SIGKILL')
    }
    let timer, pending = '', streak = 0
    const end = performance.now() + (deadlineMs ?? 3600000), seen = new Set()
    function tick() {
      const left = end - performance.now()
      if (left <= 0) stop()
      else timer = setTimeout(tick, Math.min(left, 2147483647))
    }
    tick()
    function monitor(chunk) {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const e = JSON.parse(line), code = e.code ?? e.error?.code ?? e.error?.message ?? e.message
          if (e.type === 'error' || e.type === 'turn.failed') {
            streak = code === 'DEADLINE_EXCEEDED' ? streak + 1 : 0
            if (streak >= 2 || /usage_limit|QUOTA_EXCEEDED/i.test(code)) return stop()
          } else streak = 0
          if (e.type === 'tool_completed') seen.add(e.id)
          if (e.type === 'item.completed' && tools.has(e.item?.type)) seen.add(e.item.id)
          if (seen.size > maxToolTurns) { cap = true; return stop() }
        } catch { /* Preserve malformed output for transcript diagnostics. */ }
      }
    }
    child.on('error', reject).on('close', finish)
    function finish(code) {
      clearTimeout(timer)
      resolve({ exitCode: cap ? 125 : stopped ? 124 : code, stdout, stderr, treeDead, deniedPaths: [] })
    }
    child.stdin.on('error', () => {}).end(stdin)
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', data => {
      if (stream === child.stdout) { stdout += data; if ((role === 'agent' || (!role && maxToolTurns > 0)) && !stopped) monitor(data) }
      else stderr += data
      if (stdout.length + stderr.length > 8_388_608) { cap = true; stop() }
    })
  })
}
