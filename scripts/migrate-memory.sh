#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ ${1:-} == --activate ]] || { echo '用法：bash scripts/migrate-memory.sh --activate'; exit 2; }
stamp=$(date +%Y%m%d-%H%M%S)
out="backups/memory-$stamp"
mkdir -m 700 "$out"
old=$(docker compose ps -q extras)
bridge=$(docker compose ps -q bridge)
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$old")
test -n "$bridge"
test -n "$volume"
image=$(docker inspect -f '{{.Image}}' "$old")
docker tag "$image" "qqbot-extras:before-$stamp"
docker compose exec -T extras /opt/extras/venv/bin/python - <<'PY'
import digest, os, store, time
assert not os.path.exists('/data/memory-core') and not os.path.exists('/data/.memory-sqlite-v1')
assert time.localtime().tm_hour != int(store.extras_config()['memory']['consolidate']['hour'])
assert not any(digest.due(item, digest._cfg(), time.time()) for item in store.load_json(digest.PATH, {})['pending'].values())
PY
docker run --rm --network none -v "$volume:/source:ro" --entrypoint python3 qqbot-extras:local \
  migrate_core.py import --root /source --out /tmp --require-all
git rev-parse HEAD >"$out/commit"
printf '%s\n' "$image" >"$out/previous-image"
activated=0
resume() {
  if [[ $activated == 0 ]]; then
    docker start "$old" >/dev/null || true
  fi
  docker unpause "$bridge" >/dev/null || true
}
docker pause "$bridge" >/dev/null
trap resume EXIT
docker stop --time 15 "$old" >/dev/null
sh scripts/backup-extras.sh "$volume" >"$out/extras-state.tar.gz"
gzip -t "$out/extras-state.tar.gz"
sha256sum "$out/extras-state.tar.gz" >"$out/checksum"
docker run --rm --network none -v "$volume:/data" --entrypoint python3 qqbot-extras:local \
  migrate_core.py import --require-all
activated=1
docker compose up -d --no-deps --no-build extras
docker compose exec -T extras /opt/extras/venv/bin/python - <<'PY'
import httpx, time
import store, migrate_core, selfprofile
assert store.LOCK.enabled
with store.LOCK.transaction() as conn:
    migrate_core.compare(conn, store.LOCK.root)
    print(migrate_core.audit(conn))
with httpx.Client(base_url='http://127.0.0.1:8940', trust_env=False, timeout=3) as client:
    for attempt in range(40):
        try:
            card = client.get('/self/card').raise_for_status().json()
            break
        except httpx.ConnectError:
            time.sleep(.25)
    else:
        raise RuntimeError('extras did not start')
    assert card['regions'] == selfprofile.render()['regions']
    result = client.post('/recall', json={'subjects': [], 'query': '', 'proactive': True}).raise_for_status().json()
    assert result['ok']
    print('Verified growth regions and recall')
PY
echo "完成，冻结备份：$out"
