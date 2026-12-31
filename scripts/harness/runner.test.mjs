import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, statSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const runner = 'scripts/harness/run-codex-step.py'
const launcher = 'scripts/harness/launch-agy.sh'
const rules = 'scripts/harness/holt.rules'
const python = process.platform === 'win32' ? 'python' : 'python3'
const read = path => readFileSync(path, 'utf8')
function run(cmd, args, status = 0, input) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000, input })
  assert.ifError(result.error)
  assert.equal(result.status, status, result.stdout + result.stderr.replaceAll('\0', ''))
  return result.stdout
}
const exe = run(python, ['-c', 'import sys; print(sys.executable)']).trim()
const loadRunner = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("runner", sys.argv.pop(1))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
`
const dir = mkdtempSync(join(tmpdir(), 'holt-cli-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const cli = join(dir, 'cli.py')
function step(status, args = []) {
  return run(python, ['-B', '-c', loadRunner + `
script = sys.argv.pop(1)
runner.executable = lambda a: [sys.executable, script]
sys.exit(runner.main())
`, runner, cli, ...args], status)
}
const dry = ['--prompt', 'hello', '--dry-run']
writeFileSync(cli, `
import sys, time, json
if sys.argv[1:] == ["--version"]:
    print("codex-cli 0.180.0")
    sys.exit()
assert sys.argv.pop(1) == "exec"
assert sys.argv[1] == "--json" and sys.argv[-1] == "-"
if sys.stdin.read() == "wait":
    time.sleep(10)
print(json.dumps({"type":"item.started","item":{"type":"command_execution"}}))
print(json.dumps({"type":"item.completed","item":{"type":"command_execution"}}))
print(json.dumps({"type":"item.completed","item":{"type":"mcp_tool_call"}}))
print(json.dumps({"type":"turn.completed","usage":{"input_tokens":7}}))
`)
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'holt test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const log = join(cwd, 'runs.jsonl')
  const budget = join(cwd, 'budget.json')
  return { cwd, log, budget, args: ['--cwd', cwd, '--log-file', log, '--budget-file', budget] }
}

test('strict version gate with one prerelease exception', () => {
  run(python, ['-B', '-c', loadRunner + `
for version in ["0.118.0", "0.180.0-alpha.5.2", "1.0.0-beta", "0.180.0 junk", "unknown", "0.0180.0"]:
    try:
        runner.parse_and_check_version(version)
    except ValueError:
        continue
    raise AssertionError(version)
for version in ["0.180.0-alpha.5.1", "0.180.0", "1.0.0"]:
    assert runner.parse_and_check_version(version)
`, runner])
  run(python, [runner, '--codex-exe', exe, ...dry], 2)
  step(2, [...dry, '--override-version', '0.180.0'])
})

test('model, effort and tier gates', () => {
  for (const model of ['gpt-6.1-terra', 'unknown'])
    step(2, [...dry, '--model', model, '--tier', 'priority'])
  step(2, [...dry, '--model', 'gpt-6.1-terra', '--tier', 'default', '--effort', 'max'])
  step(0, [...dry, '--model', 'gpt-6.1-terra', '--tier', 'default'])
  step(0, [...dry, '--model', 'gpt-6-luna', '--effort', 'max'])
  const plan = JSON.parse(step(0, dry))
  assert.equal(plan.model, 'gpt-6.3-astra')
  assert.equal(plan.tier, 'priority')
})

test('real child JSONL preserves usage, lineage and unknown review cost', t => {
  const { cwd, args, log, budget } = fixture(t)
  const prompt = join(cwd, 'prompt')
  writeFileSync(prompt, 'hello && world')
  step(0, [...args, '--prompt-file', prompt, '--parent-run-id', 'parent'])
  const row = JSON.parse(read(log))
  assert.equal(row.parent_run_id, 'parent')
  assert.ok(row.run_id && row.run_id !== 'parent')
  assert.ok(Number.isInteger(row.elapsed_ms) && row.elapsed_ms >= 0)
  assert.equal(row.auto_review_usage, 'UNKNOWN')
  assert.deepEqual(row.usage, { input_tokens: 7 })
  assert.match(row.tier_speed_note, /priority/)
  assert.equal(JSON.parse(read(budget)).tool_turns, 2)
})

test('timeout, batch ceiling, persistent tool budget and read-only planning', t => {
  const { args, log, budget } = fixture(t)
  step(2, [...args, ...dry, '--max-items', '6'])
  writeFileSync(budget + '.lock', 'busy')
  step(3, [...args, '--prompt', 'ok'])
  assert.equal(read(budget + '.lock'), 'busy')
  rmSync(budget + '.lock')
  run(python, [runner, '--codex-exe', exe, ...args, ...dry], 2)
  assert.ok(!existsSync(budget + '.lock'))
  step(3, [...args, ...dry, '--item-count', '6'])
  step(0, [...args, ...dry])
  assert.ok(!existsSync(log) && !existsSync(budget))
  step(124, [...args, '--prompt', 'wait', '--timeout', '0.2'])
  assert.ok(JSON.parse(read(log)).elapsed_ms < 5000)
  const batch = [...args, '--prompt', 'ok', '--max-turns', '3']
  step(0, batch)
  step(3, [...batch, '--max-turns', '2'])
  step(3, batch)
  assert.equal(JSON.parse(read(budget)).tool_turns, 3)
  assert.ok(!existsSync(budget + '.lock'))
  step(3, batch)
  step(3, [...batch, '--dry-run'])
  assert.equal(JSON.parse(read(budget)).tool_turns, 3)
  assert.equal(read(log).trim().split('\n').length, 3)
})

test('argv guard rejects shells, chains and drive-qualified commands', () => {
  run(python, ['-B', '-c', String.raw`
import runpy, sys
valid = runpy.run_path(sys.argv[1])["validate_argv_policy"]
assert valid(["git", "status"])
for shell in "cmd cmd.exe powershell powershell.exe pwsh sh bash zsh dash ksh fish csh tcsh".split():
    for prefix in ([], ["env", "A=b"], ["xargs"], ["nohup"], ["env", "nohup"]):
        for flag in ("-c", "/c", "-Command"):
            assert not valid(prefix + ["/bin/" + shell, flag, "git status"])
for op in ("&&", "||", ";"):
    assert not valid(["tool", "-c", "git status " + op + " git push"])
assert not valid([r"C:\bin\git.exe", "status"])
assert not valid(["git status && git push"])
`, runner])
})

test('installed Codex evaluates actual Starlark rules', t => {
  const base = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin')
  const codex = base && existsSync(base) && readdirSync(base)
    .map(dir => join(base, dir, 'codex.exe')).filter(path => existsSync(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
  if (!codex) return t.skip('No LOCALAPPDATA/OpenAI/Codex/bin/*/codex.exe')
  run(python, [runner, "--codex-exe", codex, ...dry])
  for (const [command, decision] of [
    ['git push --force', 'forbidden'], ['gh pr merge', 'forbidden'],
    ['npm install', 'prompt'], ['git status', 'allow']
  ]) {
    const json = run(codex, ['execpolicy', 'check', '--rules', rules, '--', ...command.split(' ')])
    assert.equal(JSON.parse(json).decision, decision, command)
  }
})

const bash = spawnSync('bash', ['-c', 'exit 0']).status === 0
function shell(script) {
  run('bash', ['-s'], 0, String.raw`
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/bin"
for tool in bash rm sleep setsid ps; do ln -s "$(command -v "$tool")" "$tmp/bin/$tool"; done
args=(--cwd "$tmp" --run-id test --status-file "$tmp/status" --prompt "$tmp/input")
launch() {
  PATH="$tmp/bin" bash scripts/harness/launch-agy.sh "$@"
}
` + script)
}

test('watchdog resets on success and stops on quota', { skip: !bash && 'bash unavailable' }, () => {
  shell(String.raw`
args+=(--allow-pgid-fallback --agy-cmd bash)
for ok in '{"type":"message"}' '{"type":"item.completed"}' '{"state":"DONE"}' '{"type": "turn.completed"}' '"step_ok"'; do
  printf "echo DEADLINE_EXCEEDED\necho '%s'\necho DEADLINE_EXCEEDED\nsleep .2\n" "$ok" >"$tmp/input"
  launch "${'${args[@]}'}"
  [[ $(<"$tmp/status") == DONE ]]
done
printf 'echo "usage limit"\nsleep 12\n' >"$tmp/input"
launch "${'${args[@]}'}" && exit 1
[[ $(<"$tmp/status") == STOPPED_QUOTA ]]
`)
})

test('fail closed, then stop a live process group including grandchildren', { skip: !bash && 'bash unavailable' }, () => {
  shell(String.raw`
cat >"$tmp/input" <<'TASK'
echo $$ >parent
bash -c 'echo $$ >child; setsid sleep 30 & echo $! >grandchild; wait' &
while [[ ! -s grandchild ]]; do sleep .01; done
sleep .1
echo DEADLINE_EXCEEDED
sleep .15
echo DEADLINE_EXCEEDED
wait
TASK
echo stale >"$tmp/status"
args+=(--agy-cmd bash)
rc=0
launch "${'${args[@]}'}" || rc=$?
[[ $rc == 2 && ! -e $tmp/status && ! -e $tmp/parent ]]
start=$SECONDS
rc=0
launch "${'${args[@]}'}" --allow-pgid-fallback || rc=$?
[[ $rc == 1 && $(<"$tmp/status") == STOPPED_TIMEOUT && $((SECONDS-start)) -lt 9 ]]
for file in parent child grandchild; do
  pid=$(<"$tmp/$file")
  [[ $pid =~ ^[0-9]+$ ]]
  if kill -0 "$pid" 2>/dev/null; then exit 1; fi
done
`)
})

test('inactive unit must also have an empty control group', { skip: !bash }, () => {
  shell(String.raw`
cat >"$tmp/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
echo "$@" >>"$TRACE"
case "$2" in
  is-active) exit 3 ;;
  show) echo "$GROUP_PATH" ;;
esac
STUB
printf '#!/usr/bin/env bash\necho "usage limit"\n' >"$tmp/bin/systemd-run"
chmod +x "$tmp/bin/"system*
: >"$tmp/input"
export TRACE="$tmp/trace" GROUP_PATH=/holt-absent-$$
rc=0
launch "${'${args[@]}'}" || rc=$?
[[ $rc == 1 && $(<"$tmp/status") == STOPPED_QUOTA ]]
grep -q -- '--user is-active' "$TRACE"
grep -q -- '--user show -p ControlGroup --value holt-agy-test' "$TRACE"
if read -r _ </sys/fs/cgroup/cgroup.procs; then
  GROUP_PATH=/
  rc=0
  launch "${'${args[@]}'}" || rc=$?
  [[ $rc == 1 && ! -e $tmp/status ]]
fi
`)
})

test('LF launcher assembles service properties and headless flags', () => {
  const source = read(launcher)
  assert.ok(!source.includes('\r'))
  assert.match(source, /memory_max=900M/)
  assert.ok(source.includes('-p MemoryMax="\${memory_max}"'.replace('\\', '')))
  for (const value of ['-p KillMode=control-group', '-p TimeoutStopSec=5s',
    '--dangerously-skip-permissions --output-format stream-json'])
    assert.ok(source.includes(value))
  if (bash) shell(String.raw`
printf '#!/usr/bin/env bash\nexit 0\n' >"$tmp/bin/systemctl"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@"\n' >"$tmp/bin/systemd-run"
chmod +x "$tmp/bin/"system*
: >"$tmp/input"
launch "${'${args[@]}'}"
for arg in --user --unit=holt-agy-test MemoryMax=900M KillMode=control-group TimeoutStopSec=5s \
           agy --dangerously-skip-permissions --output-format stream-json; do
  grep -Fxq -- "$arg" "$tmp/status.log"
done
`)
})
