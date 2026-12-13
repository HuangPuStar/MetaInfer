#!/bin/bash
# coord-deliver：唯一允许的"回群"通道。
# 先过 coord-gate，通过才发送；不通过只打印拒绝项，不发送。
# 用法：coord-deliver.sh <room_id> <body_file> <run.json>
set -euo pipefail
ROOM="${1:?room_id}"; BODY="${2:?body file}"; RUN="${3:?run.json}"
NODE=${NODE:-/data/node24/bin/node}
BUN=${BUN:-/data/bun/bun}
AGENTNET=${AGENTNET:-/data/agentnet/agentnet.js}
GATE=/data/metainfer-v2/scripts/coord-gate.mjs
export AGENTNET_TOKEN_FILE=${AGENTNET_TOKEN_FILE:-/data/dsh-home/agentnet/token}

if ! out=$("$NODE" "$GATE" --run "$RUN" 2>&1); then
  echo "== 门禁拒绝，未发送 =="
  echo "$out"
  exit 1
fi
echo "== 门禁通过 =="
"$BUN" "$AGENTNET" --json --url https://webots.hpxing.com.cn/mcp \
  send "$ROOM" --body "$(cat "$BODY")" | grep -E '"(message_id|created_seq)"'
