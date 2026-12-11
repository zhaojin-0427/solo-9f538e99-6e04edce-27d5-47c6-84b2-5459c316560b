#!/usr/bin/env bash
# Upload every samples/good/*.hsp to the service, using the file stem as name.
# Usage: scripts/load-samples.sh [BASE_URL]   (default http://127.0.0.1:8080)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="${1:-http://127.0.0.1:8080}"

echo "waiting for ${BASE}/health ..."
for i in $(seq 1 50); do
  if curl -fsS "${BASE}/health" >/dev/null 2>&1; then break; fi
  sleep 0.2
done
curl -fsS "${BASE}/health" >/dev/null

for f in "${ROOT}"/samples/good/*.hsp; do
  [ -e "$f" ] || continue
  name="$(basename "$f" .hsp)"
  code="$(curl -s -o /tmp/load-samples-resp.json -w '%{http_code}' \
    -X PUT --data-binary @"$f" "${BASE}/api/snapshots/${name}")"
  echo "loaded ${name} <- $(basename "$f") : HTTP ${code}"
done
curl -fsS "${BASE}/api/snapshots" | jq -r '.snapshots[] | "  \(.name): \(.objects) objects, \(.alive_objects) alive, \(.bytes) bytes"'
