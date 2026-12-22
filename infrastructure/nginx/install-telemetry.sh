#!/usr/bin/env bash
# Install or remove the HelloDeploy traffic telemetry log feed for nginx.
# Opt-in and owner-run (needs root): it reloads nginx. Usage:
#   sudo infrastructure/nginx/install-telemetry.sh [ENV_FILE]     # install
#   sudo infrastructure/nginx/install-telemetry.sh --remove        # roll back
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$SCRIPT_DIR/hellodeploy-telemetry.conf.template"
OUTPUT="${HELLODEPLOY_TELEMETRY_CONF:-/etc/nginx/conf.d/hellodeploy-telemetry.conf}"
NGINX="${NGINX_BINARY:-nginx}"
SYSTEMCTL="${SYSTEMCTL_BINARY:-systemctl}"

if [[ "${1:-}" == "--remove" ]]; then
  rm -f "$OUTPUT"
  "$NGINX" -t
  "$SYSTEMCTL" reload nginx
  echo "Removed $OUTPUT and reloaded nginx."
  exit 0
fi

ENV_FILE="${1:-.env}"
PORT="5514"
if [[ -f "$ENV_FILE" ]]; then
  VALUE="$(awk -F= '$1 == "OBSERVABILITY_TRAFFIC_PORT" { print substr($0, index($0, "=") + 1); exit }' "$ENV_FILE")"
  PORT="${VALUE:-$PORT}"
fi
if [[ ! "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1024 || PORT > 65535 )); then
  echo "Invalid OBSERVABILITY_TRAFFIC_PORT: $PORT" >&2
  exit 1
fi

PREVIOUS=""
if [[ -f "$OUTPUT" ]]; then
  PREVIOUS="$(mktemp)"
  cp "$OUTPUT" "$PREVIOUS"
fi
sed -e "s/{{PORT}}/$PORT/g" "$TEMPLATE" > "$OUTPUT"
chmod 0644 "$OUTPUT"

if ! "$NGINX" -t; then
  # Never leave nginx with a config that fails validation.
  if [[ -n "$PREVIOUS" ]]; then
    cp "$PREVIOUS" "$OUTPUT"
  else
    rm -f "$OUTPUT"
  fi
  echo "nginx -t failed; telemetry config not applied." >&2
  exit 1
fi
"$SYSTEMCTL" reload nginx
echo "Installed $OUTPUT (port $PORT) and reloaded nginx."
