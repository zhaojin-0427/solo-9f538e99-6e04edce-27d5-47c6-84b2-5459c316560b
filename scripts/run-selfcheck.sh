#!/usr/bin/env bash
# Reproduction entry point for the heap-snapshot service self-check.
#
# Usage:
#   scripts/run-selfcheck.sh                # private temp dir under /tmp, cleaned on success
#   scripts/run-selfcheck.sh --out DIR      # keep all temp artifacts in DIR
#   scripts/run-selfcheck.sh --keep         # keep the auto-created temp dir even on success
#
# The machine-readable report and console log are always copied into
# verification/ in the project (the required verification results).

set -u -o pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

OUT=""
KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --out)
      [ $# -ge 2 ] || { echo "error: --out requires a directory argument" >&2; exit 2; }
      OUT="$2"; shift 2 ;;
    --keep)
      KEEP=1; shift ;;
    -h|--help)
      grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)
      echo "error: unknown argument: $1" >&2; exit 2 ;;
  esac
done

CREATED=0
if [ -z "${OUT}" ]; then
  OUT="$(mktemp -d /tmp/solo-check.XXXXXXXX)"
  CREATED=1
fi
mkdir -p "${OUT}" "${ROOT}/verification"

echo "self-check output directory: ${OUT}"
echo "project root: ${ROOT}"

RC=0
node "${ROOT}/scripts/selfcheck.mjs" --out "${OUT}" 2>&1 | tee "${ROOT}/verification/selfcheck.log"
RC="${PIPESTATUS[0]}"

if [ -f "${OUT}/report.json" ]; then
  cp "${OUT}/report.json" "${ROOT}/verification/selfcheck-report.json"
fi

if [ "${RC}" -eq 0 ] && [ "${CREATED}" -eq 1 ] && [ "${KEEP}" -eq 0 ]; then
  rm -rf -- "${OUT}"
  echo "private temp directory cleaned: ${OUT}"
else
  echo "artifacts retained at: ${OUT}"
fi

exit "${RC}"
