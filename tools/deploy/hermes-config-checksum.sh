#!/bin/sh
set -eu
values=${1:?Usage: sh tools/deploy/hermes-config-checksum.sh values.yaml}
config=$(mktemp)
trap 'rm -f "$config"' EXIT
awk '
  /^hermesConfig: \|-$/ { if (found++) exit 1; reading=1; next }
  reading && /^  / { if (lines++) printf "\n"; printf "%s", substr($0, 3); next }
  reading { reading=0 }
  END { if (found != 1 || !lines) exit 1 }
' "$values" > "$config"
sha256sum "$config" | cut -d ' ' -f 1
