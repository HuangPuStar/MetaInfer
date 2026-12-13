#!/usr/bin/env bash
# Use DSH itself as the test runner. Do not start a Web server or a model task.
set -euo pipefail
root=$(realpath -- "$(dirname -- "${BASH_SOURCE[0]}")/../..")
[[ -f "$root/cordis.patch.yml" && -f "$root/tests/dsh/check.patch.yml" ]]
scratch=$(mktemp -d /tmp/metainfer-dsh-check.XXXXXXXX)
readonly scratch
[[ "$(realpath -- "$scratch")" == "$scratch" && "$scratch" =~ ^/tmp/metainfer-dsh-check\.[A-Za-z0-9]{8}$ ]]
identity=$(stat -c '%d:%i:%u' -- "$scratch")
cleanup() {
  if [[ -d "$scratch" && ! -L "$scratch" && "$(realpath -- "$scratch")" == "$scratch" && "$(stat -c '%d:%i:%u' -- "$scratch")" == "$identity" ]]; then
    rm -rf --one-file-system -- "${scratch:?}"
  fi
}
trap cleanup EXIT
printf 'Isolated DSH Host test: %s\n' "$scratch"
export TMPDIR="$scratch"
env -u METAINFER_LOCAL_BRIDGE_PROFILE -u METAINFER_PCLAB27_DEVICE_POLICY -u DSH_PROFILE -u DSH_PROFILE_DIR \
  DSH_HOME="$scratch" METAINFER_CHECK_ROOT="$scratch" METAINFER_DEFAULT_SANDBOX=pclab27 \
  DSH_TELEMETRY_DISABLED=1 CUDA_VISIBLE_DEVICES='' ROCR_VISIBLE_DEVICES='' HIP_VISIBLE_DEVICES='' \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
  timeout --kill-after=5s 45s dsh --profile headless --patch "$root/presets.patch.yml" \
    --patch "$root/tests/dsh/check.patch.yml" metainfer-check | {
      passed=false
      while IFS= read -r line; do
        printf '%s\n' "$line"
        if [[ "$line" == 'DSH_CHECK PASS' ]]; then passed=true; fi
      done
      [[ "$passed" == true ]]
    }
