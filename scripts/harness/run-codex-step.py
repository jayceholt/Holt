#!/usr/bin/env python3
import argparse, json, math, os, re, subprocess, sys, tempfile, threading, time, tomllib, uuid
from pathlib import Path, PureWindowsPath

EFFORTS = ("low", "medium", "high", "xhigh", "max")
MODELS = {"gpt-6.3-astra": EFFORTS, "gpt-6-luna": EFFORTS, "gpt-6.1-terra": EFFORTS[:3]}

def validate_argv_policy(argv, *, resolved=False):
    if resolved and argv[:3] == ["powershell.exe", "-NoProfile", "-File"]:
        argv = argv[3:]
    if not argv or (not resolved and PureWindowsPath(argv[0]).drive):
        return False
    shells = "cmd powershell pwsh sh bash zsh dash ksh fish csh tcsh".split()
    return all(PureWindowsPath(arg).stem.lower() not in shells and
               not re.search(r"[;&|\r\n\x60]|\$\(", arg) for arg in argv)

def executable(a):
    source = a.codex_exe or os.getenv("CODEX_CLI_PATH")
    config = Path.home() / ".codex/config.toml"
    if not source and config.is_file():
        data = tomllib.loads(config.read_text(encoding="utf-8-sig"))
        source = data.get("codex_cli_path") or data.get("codex_exe") or data.get("cli_path")
    if not source and os.getenv("LOCALAPPDATA"):
        root = Path(os.environ["LOCALAPPDATA"]) / "OpenAI/Codex/bin"
        source = max(root.glob("*/codex.exe"), key=lambda p: p.stat().st_mtime, default=None)
    if not source:
        raise ValueError("Set an absolute CODEX_CLI_PATH")
    path = Path(source).expanduser().resolve(strict=True)
    if not path.is_file() or not os.access(path, os.X_OK):
        raise ValueError("Invalid executable")
    if path.suffix.lower() == ".ps1" and not a.codex_exe:
        raise ValueError("Shim requires --codex-exe")
    return [str(path)]

def parse_and_check_version(ver_str):
    if ver_str == "0.180.0-alpha.5.1":
        return True
    n = r"(0|[1-9][0-9]*)"
    match = re.fullmatch(r"\.".join([n] * 3) + r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?", ver_str)
    if not match or tuple(map(int, match.groups())) < (0, 180, 0):
        raise ValueError(f"Unsupported Codex version {ver_str!r}")
    return True

def budget(path):
    data = json.loads(path.read_text(encoding="utf8")) if path and path.exists() else {}
    if not isinstance(data, dict) or type(data.get("tool_turns", 0)) != int or data.get("tool_turns", 0) < 0:
        raise ValueError("Invalid budget")
    return data

def update(path, data, total):
    data["tool_turns"] = total
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w") as f:
        json.dump(data, f)
    os.replace(f.name, path)

def main():
    p = argparse.ArgumentParser()
    prompt = p.add_mutually_exclusive_group(required=True)
    prompt.add_argument("--prompt")
    prompt.add_argument("--prompt-file", type=Path)
    p.add_argument("--cwd", type=Path, default=Path.cwd())
    p.add_argument("--model", default="gpt-6.3-astra")
    p.add_argument("--effort", default="low")
    p.add_argument("--tier", default="priority")
    p.add_argument("--sandbox", default="workspace-write")
    p.add_argument("--codex-exe")
    p.add_argument("--timeout", type=float, default=300)
    p.add_argument("--item-count", type=int, default=1)
    p.add_argument("--max-items", type=int, choices=range(1, 6), default=5)
    p.add_argument("--max-turns", type=int, default=30)
    p.add_argument("--budget-file", type=Path)
    p.add_argument("--log-file", type=Path)
    p.add_argument("--parent-run-id")
    p.add_argument("--dry-run", action="store_true")
    a = p.parse_args()
    tiers = ("default",) if a.model == "gpt-6.1-terra" else ("default", "priority")
    if a.effort not in MODELS.get(a.model, ()) or a.tier not in tiers:
        p.error("Unsupported model/effort/tier")
    if a.item_count > a.max_items:
        p.exit(3, "Too many items, split the batch\n")
    if not a.cwd.is_dir() or not math.isfinite(a.timeout) or a.timeout <= 0 or a.item_count < 1:
        p.error("Invalid cwd, timeout or item count")
    for path in (a.budget_file, a.log_file):
        if path and (not path.parent.is_dir() or path.is_dir()):
            p.error(f"Invalid output path {path}")
    body = a.prompt_file.read_text(encoding="utf8") if a.prompt_file else a.prompt
    cmd = executable(a)
    args = ["exec", "--json", "--model", a.model, "--sandbox", a.sandbox,
            "-c", f'model_reasoning_effort="{a.effort}"', "-c", f'service_tier="{a.tier}"', "-"]
    if cmd[0].lower().endswith(".ps1"):
        cmd = ["powershell.exe", "-NoProfile", "-File", *cmd]
    if not validate_argv_policy(cmd + args, resolved=True):
        p.error("Unsafe command")
    if not a.budget_file:
        return execute(a, cmd, args, body, {})
    lock = Path(str(a.budget_file) + ".lock")
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        p.exit(3, "Budget locked\n")
    try:
        os.close(fd)
        return execute(a, cmd, args, body, budget(a.budget_file))
    finally:
        lock.unlink()

def execute(a, cmd, args, body, data):
    used = data.get("tool_turns", 0)
    if used + 1 > a.max_turns:
        return 3
    version = subprocess.check_output(cmd + ["--version"], text=True, timeout=10).strip()
    if not version.startswith("codex-cli "):
        raise ValueError("Invalid Codex version output")
    parse_and_check_version(version[10:])
    record = dict(run_id=str(uuid.uuid4()), parent_run_id=a.parent_run_id, model=a.model, tier=a.tier,
                  tier_speed_note="priority (~1.5x-2x est)" if a.tier == "priority" else "default",
                  auto_review_usage="UNKNOWN", usage=None)
    if a.dry_run:
        print(json.dumps(dict(record, argv=cmd + args, cwd=str(a.cwd.resolve()), timeout=a.timeout)))
        return 0
    start, turns, chunks, exceeded, timed_out = time.monotonic(), 0, [], False, []
    proc = subprocess.Popen(cmd + args, cwd=a.cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    timer = threading.Timer(a.timeout, lambda: (timed_out.append(True), proc.kill()))
    timer.start()
    try:
        proc.stdin.write(body.encode()); proc.stdin.close()
        for raw in proc.stdout:
            chunks.append(raw)
            try: event = json.loads(raw.decode(errors="replace"))
            except ValueError: continue
            if not isinstance(event, dict): continue
            kind, item = event.get("type"), event.get("item") or {}
            if event.get("usage") is not None: record["usage"] = event["usage"]
            if kind in ("tool_call", "function_call") or (kind == "item.completed" and item.get("type") in
                    ("command_execution", "mcp_tool_call", "web_search", "file_change", "tool_call", "collab_tool_call")):
                if used + turns >= a.max_turns:
                    proc.kill(); exceeded = True; break
                turns += 1
        code = 124 if timed_out else proc.wait(timeout=max(0.1, a.timeout - (time.monotonic() - start)))
    except subprocess.TimeoutExpired:
        proc.kill(); code = 124
    finally:
        timer.cancel()
        if proc.poll() is None: proc.wait(timeout=5)
    output = b"".join(chunks)
    if exceeded or used + turns > a.max_turns:
        code = 3
    record.update(elapsed_ms=int((time.monotonic() - start) * 1000), tool_turns=turns, exit_code=code)
    if a.budget_file:
        update(a.budget_file, data, used + turns)
    if a.log_file:
        with a.log_file.open("a", encoding="utf8") as log:
            print(json.dumps(record), file=log)
        sys.stdout.buffer.write(output)
    else:
        print(json.dumps(record))
    return code

if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit((print(error, file=sys.stderr) or 2))
