#!/bin/sh
# Backwards-compatible package-script entry point for a real-agent A/B run.
#
# The old implementation sharded cases across parallel processes. That shortens
# wall-clock time but reintroduces machine-load and provider-cache differences
# between the two variants, so it is no longer an acceptance path. This wrapper
# now delegates to the sequential, frozen paired runner. Use
# run-paired-matrix.js directly for acceptance; this entry point is a screening
# convenience and therefore passes --screening.
#
# Usage:
#   run-matrix.sh <out-dir> <old-skill-dir> <model> <effort> <condition> [repeats]
set -eu

if [ "$#" -lt 5 ]; then
  echo "usage: run-matrix.sh <out-dir> <old-skill-dir> <model> <effort> <condition> [repeats]" >&2
  exit 2
fi

OUT_DIR=$1
OLD_SKILL=$2
MODEL=$3
EFFORT=$4
CONDITION=$5
REPEATS=${6:-3}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)

exec node "$ROOT/scripts/agent-eval/run-paired-matrix.js" \
  --out-dir "$OUT_DIR" \
  --old-skill "$OLD_SKILL/SKILL.md" \
  --model "$MODEL" \
  --effort "$EFFORT" \
  --condition "$CONDITION" \
  --repeats "$REPEATS" \
  --screening
