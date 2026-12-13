#!/bin/sh
set -eu
umask 077
volume=${1:?extras-state volume required}
docker volume inspect "$volume" >/dev/null
docker run --rm --network none -v "$volume:/src" -v "$PWD/extras:/code:ro" \
  --entrypoint sh qqbot-extras:local -ec '
    if test -e /src/.memory-sqlite-v1 || test -d /src/memory-core; then
      python3 -B /code/migrate_core.py snapshot --root /src --out /tmp/memory-core >&2
      set -- -C /tmp memory-core
    else
      test -s /src/memory.json
      set --
    fi
    status=0
    tar --numeric-owner --warning=no-file-changed --exclude=./memory-core --exclude=./.import-\* \
      -czf - -C /src . "$@" || status=$?
    test "$status" -le 1
  '
