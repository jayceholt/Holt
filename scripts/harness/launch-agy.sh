#!/usr/bin/env bash
set -euo pipefail
cwd= prompt= run_id= status_file= log_file= agy_cmd=
memory_max=900M limit=2 fallback=0
while (($#)); do
  case $1 in
    --allow-pgid-fallback) fallback=1; shift; continue ;;
    --cwd|--prompt|--run-id|--status-file|--log-file|--memory-max|--agy-cmd|--max-consecutive-timeouts)
      (($# >= 2)) || exit 2
      key=${1#--}
      if [[ $key == max-consecutive-timeouts ]]; then limit=$2
      else printf -v "${key//-/_}" '%s' "$2"; fi ;;
    *) exit 2 ;;
  esac
  shift 2
done
[[ -d $cwd && -f $prompt && $run_id =~ ^[a-zA-Z0-9_.-]+$ && -n $status_file && $limit =~ ^[1-9][0-9]*$ ]] || exit 2
log_file=${log_file:-$status_file.log}
rm -f -- "$status_file"
unit="holt-agy-${run_id}"
cmd=(agy --dangerously-skip-permissions --output-format stream-json)
if [[ -n $agy_cmd ]]; then cmd=("$agy_cmd"); fi
if command -v systemd-run >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
  mode=service
  launch=(systemd-run --user --unit="$unit" -p MemoryMax="${memory_max}" -p KillMode=control-group
          -p TimeoutStopSec=5s --wait --pipe --collect --working-directory="$(cd "$cwd" && pwd)")
elif ((fallback)) && command -v setsid >/dev/null && ps -eo pid=,ppid= >/dev/null; then
  mode=group
  launch=(setsid)
else
  echo "User systemd unavailable, refusing unattended launch" >&2
  exit 2
fi
: >"$log_file"
exec 3<"$log_file"
(cd "$cwd" && exec "${launch[@]}" "${cmd[@]}") <"$prompt" >>"$log_file" 2>&1 3<&- &
pid=$!
stop() {
  trap - EXIT INT TERM
  if [[ $mode == service ]]; then
    cg=$(systemctl --user show -p ControlGroup --value "$unit" 2>/dev/null || true)
    systemctl --user stop "$unit" || ! kill -0 "$pid" 2>/dev/null || exit 1
    if systemctl --user is-active --quiet "$unit"; then exit 1; fi
    current=$(systemctl --user show -p ControlGroup --value "$unit" 2>/dev/null || true)
    [[ -n $cg || -n $current ]] || exit 1
    for group in "$cg" "$current"; do
      file=/sys/fs/cgroup$group/cgroup.procs
      if [[ -n $group && -e $file ]]; then
        [[ -r $file ]] || exit 1
        if read -r _ <"$file"; then exit 1; fi
      fi
    done
  else
    snapshot=$(ps -eo pid=,ppid=)
    declare -A children=()
    while read -r child parent; do
      children[$parent]+=" $child"
    done <<<"$snapshot"
    targets=("-$pid" "$pid")
    for ((i=1; i<${#targets[@]}; i++)); do
      for child in ${children[${targets[i]}]:-}; do targets+=("$child"); done
    done
    kill -TERM -- "${targets[@]}" 2>/dev/null || true
    for ((i=0; i<100; i++)); do
      kill -0 -- "${targets[@]}" 2>/dev/null || break
      if ((i == 5)); then kill -KILL -- "${targets[@]}" 2>/dev/null || true; fi
      sleep .05
    done
    if kill -0 -- "${targets[@]}" 2>/dev/null; then exit 1; fi
  fi
  wait "$pid" || true
  echo "$1" >"$status_file"
  exit 1
}
trap 'stop INTERRUPTED' EXIT INT TERM
count=0
success='"state"[[:space:]]*:[[:space:]]*"DONE"|"type"[[:space:]]*:[[:space:]]*"(message|item\.completed|turn\.completed)"|"step_ok"'
while :; do
  if IFS= read -r line <&3 || [[ -n $line ]]; then
    if [[ ${line,,} == *"usage limit"* ]]; then stop STOPPED_QUOTA; fi
    if [[ $line == *DEADLINE_EXCEEDED* ]]; then
      ((++count < limit)) || stop STOPPED_TIMEOUT
    elif [[ $line =~ $success ]]; then count=0; fi
  elif kill -0 "$pid" 2>/dev/null; then sleep .05
  elif [[ -z ${drained:-} ]]; then drained=1
  else break; fi
done
rc=0
wait "$pid" || rc=$?
if [[ $mode == group ]] && kill -0 -- "-$pid" 2>/dev/null; then stop STOPPED_ORPHANS; fi
trap - EXIT INT TERM
if ((rc)); then echo FAILED >"$status_file"; else echo DONE >"$status_file"; fi
exit "$rc"
