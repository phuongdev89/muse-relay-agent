#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CLI="${REPO_ROOT}/dist/cli.js"

if [[ ! -f "${CLI}" ]]; then
  echo "Building muse-relay-agent first..."
  (cd "${REPO_ROOT}" && npm run build)
fi

OUT_DIR="${1:-/tmp/muse-desk-acceptance-40s}"
rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}"

WORKSPACE="${OUT_DIR}/workspace"
CONFIG_PATH="${OUT_DIR}/config.json"
MOCK_STATE="${OUT_DIR}/mock-state.json"
REF_IMAGE="${OUT_DIR}/fox-ref.png"

# Synthesize a small 128x128 reference PNG locally via FFmpeg
ffmpeg -y -hide_banner -loglevel error \
  -f lavfi -i "color=c=#E67E22:s=128x128:d=1" \
  -frames:v 1 "${REF_IMAGE}"

echo "=== 1. Configure Mock Gateway ==="
node "${CLI}" config set \
  --config "${CONFIG_PATH}" \
  --gateway mock \
  --mock-state "${MOCK_STATE}" \
  --workspace-dir "${WORKSPACE}"

echo "=== 2. Check Capabilities ==="
node "${CLI}" capabilities --config "${CONFIG_PATH}"

echo "=== 3. Initialize 40s Workspace + Group ==="
node "${CLI}" init \
  --config "${CONFIG_PATH}" \
  --workspace "${WORKSPACE}" \
  --title "Lantern Valley" \
  --topic "A small paper lantern spirit guides a lost young red fox home through misty bamboo hills" \
  --brief "40s animated short across 5 x 8s scenes with warm amber lantern glow" \
  --duration 40 \
  --aspect-ratio 16:9 \
  --style "stylized 3D animation" \
  --ref "${REF_IMAGE}" \
  --group "Lantern Valley Production Room"

echo "=== 4. Plan & Sync Storyboard (5 x 8s) ==="
node "${CLI}" plan \
  --config "${CONFIG_PATH}" \
  --workspace "${WORKSPACE}" \
  --scenes-file "${SCRIPT_DIR}/scenes-40s.json"

echo "=== 5. Execute Scene Jobs & Download Verified Assets ==="
node "${CLI}" resume \
  --config "${CONFIG_PATH}" \
  --workspace "${WORKSPACE}" \
  --poll-interval-ms 50

echo "=== 6. Group Collaboration (Mention vs History-Only) ==="
node "${CLI}" group send \
  --config "${CONFIG_PATH}" \
  --workspace "${WORKSPACE}" \
  --mention "Visual Agent" \
  --text "Verify warm amber lantern glow and emerald scarf consistency across scene-1 through scene-5."

node "${CLI}" group send \
  --config "${CONFIG_PATH}" \
  --workspace "${WORKSPACE}" \
  --text "Production note: all 5 scenes verified locally; proceeding to FFmpeg export."

node "${CLI}" group messages \
  --config "${CONFIG_PATH}" \
  --workspace "${WORKSPACE}" \
  --limit 10

echo "=== 7. Sync Status Snapshot ==="
node "${CLI}" status \
  --config "${CONFIG_PATH}" \
  --workspace "${WORKSPACE}" \
  --sync

echo "=== 8. Assemble, Verify (ffprobe), and Upload Final 40s Export ==="
node "${CLI}" export \
  --config "${CONFIG_PATH}" \
  --workspace "${WORKSPACE}" \
  --fps 24

echo "=== Acceptance Demo Complete ==="
echo "Workspace:  ${WORKSPACE}"
echo "Final MP4:  ${WORKSPACE}/exports/final.mp4"
echo "QA Report:  ${WORKSPACE}/exports/qa-report.json"
