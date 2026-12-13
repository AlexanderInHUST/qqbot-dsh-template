#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/../../.." && pwd)
operation=${1:-status}
first=${2:?usage: run.sh start|status|stop|finalize|score YYYYMMDD}
[[ $first =~ ^[0-9]{8}$ ]]
export TZ=Asia/Shanghai
START=$(date -d "$first 06:00:00" -Is)
END=$(date -d "@$(( $(date -d "$START" +%s) + 604800 ))" -Is)
export START END LAB_DATA="$root/tools/replay-eval/private/week-$first"
lab() {
  docker compose -p "fish-week-$first" -f "$root/tools/replay-eval/week/compose.yaml" --env-file "$root/.env" "$@"
}
case "$operation" in
  start)
    [[ $(date +%s) -lt $(date -d "$START" +%s) && $(id -u) == 1000 ]] || { echo '需要在首日 06:00 前由 uid 1000 启动'; exit 1; }
    lab config -q
    mkdir -p "$(dirname "$LAB_DATA")"
    mkdir "$LAB_DATA"
    mkdir "$LAB_DATA"/{alpha,beta,gamma,delta,inbox,shelf,report}
    lab up -d --no-build
    ;;
  status)
    lab ps --format '{{.Name}} {{.State}}'
    cat "$LAB_DATA/report/status.json"
    echo
    ;;
  stop) lab down ;;
  finalize)
    [[ -d $LAB_DATA/report && $(date +%s) -ge $(date -d "$END" +%s) ]]
    lab down
    lab run --rm -T --no-deps --entrypoint node report --input-type=module -e 'import {report} from "./report.mjs"; report(Date.parse(process.env.START),Date.parse(process.env.END),Date.now())'
    ;;
  score)
    docker run --rm --network none --read-only -v "$LAB_DATA/report:/out:ro" --entrypoint node fish-week:local score.mjs
    ;;
  *) exit 2 ;;
esac
