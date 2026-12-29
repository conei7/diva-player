#!/bin/sh
set -eu

LOG_FILE="${DIVA_CLOUDFLARED_LOG:-$HOME/cloudflared-8080.log}"
WEB_PORT="${DIVA_WEB_PORT:-8080}"
# Repeated QUIC idle timeouts on this SBC's UDP path caused public 530s.
# Keep a tested TCP transport by default; retain an explicit rollback override.
TRANSPORT="${DIVA_TUNNEL_TRANSPORT:-http2}"
case "$TRANSPORT" in
  http2|quic|auto) ;;
  *) echo "DIVA_TUNNEL_TRANSPORT must be http2, quic, or auto" >&2; exit 64 ;;
esac
# Cloudflare deletes a Quick Tunnel that stays disconnected, and cloudflared then retries
# the deleted tunnel forever. After this many "Tunnel not found" registrations since the
# last registered connection, exit so systemd starts a new tunnel and syncs its URL.
NOT_FOUND_LIMIT="${DIVA_TUNNEL_NOT_FOUND_LIMIT:-2}"
CHECK_SECONDS="${DIVA_TUNNEL_CHECK_SECONDS:-30}"
for value in "$NOT_FOUND_LIMIT" "$CHECK_SECONDS"; do
  case "$value" in
    ''|*[!0-9]*|0*) echo "DIVA_TUNNEL_NOT_FOUND_LIMIT and DIVA_TUNNEL_CHECK_SECONDS must be positive integers" >&2; exit 64 ;;
  esac
done

# Keep the previous run's log so an automatic restart does not erase why it happened.
if [ -s "$LOG_FILE" ]; then
  mv -f "$LOG_FILE" "$LOG_FILE.previous"
fi
: > "$LOG_FILE"
cloudflared tunnel --protocol "$TRANSPORT" --url "http://127.0.0.1:$WEB_PORT" >> "$LOG_FILE" 2>&1 &
cloudflared_pid=$!

cleanup() {
  kill "$cloudflared_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

exit_with_cloudflared_if_stopped() {
  if ! kill -0 "$cloudflared_pid" 2>/dev/null; then
    wait "$cloudflared_pid"
    exit $?
  fi
}

exit_if_tunnel_was_deleted() {
  failures=$(awk '
    /Registered tunnel connection/ { failures = 0 }
    /Register tunnel error/ && /Tunnel not found/ { failures++ }
    END { print failures + 0 }
  ' "$LOG_FILE")
  if [ "$failures" -ge "$NOT_FOUND_LIMIT" ]; then
    echo "Cloudflare deleted this Quick Tunnel ($failures registrations returned Tunnel not found); exiting so systemd starts a new one" >&2
    exit 75
  fi
}

while ! "$(dirname "$0")/sync-quick-tunnel-to-cloudflare.sh"; do
  exit_with_cloudflared_if_stopped
  exit_if_tunnel_was_deleted
  echo "Tunnel URL sync failed; retrying in 30 seconds" >&2
  sleep 30
done
while :; do
  exit_with_cloudflared_if_stopped
  exit_if_tunnel_was_deleted
  sleep "$CHECK_SECONDS"
done
