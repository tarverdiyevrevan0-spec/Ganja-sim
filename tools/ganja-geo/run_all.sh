#!/usr/bin/env bash
# Full offline rebuild. Set GANJA_CHUNK and ORIGIN (common.py) to the game's values first.
#   ./run_all.sh [game_export.ndjson]
set -euo pipefail
cd "$(dirname "$0")"
export GANJA_OUT="${GANJA_OUT:-out}"
[ -f "${GANJA_DATA:-data}/buildings.json" ] || python3 01_fetch.py --gba
python3 test_reconcile.py
python3 03_build_dtm.py > /dev/null
python3 04_build_road_graph.py > /dev/null
python3 test_outputs.py
npx --yes esbuild runtime/soak.ts --bundle --platform=node --format=esm --outfile="$GANJA_OUT/soak.mjs" --log-level=warning
for seed in 7 11 42; do node "$GANJA_OUT/soak.mjs" "$GANJA_OUT/road_graph.bin" $seed; done
# Last, because a non-zero exit here means the GAME data needs fixing, not the pipeline.
python3 02_reconcile_buildings.py ${1:+--game "$1"}
