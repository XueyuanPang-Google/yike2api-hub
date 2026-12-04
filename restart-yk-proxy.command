#!/bin/bash
# ===========================================================
#  Double-clickable macOS wrapper for restart-yk-proxy.sh
#
#  Stops every yk_proxy.py instance on this machine, then
#  starts the proxy in LAN mode (reachable from phones and
#  other computers on the same network).
#
#  Right-click > Open the first time if Gatekeeper asks.
#  If double-clicking does nothing:
#      chmod +x restart-yk-proxy.command restart-yk-proxy.sh
# ===========================================================

set -u

cd "$(dirname "$0")" || exit 1
exec ./restart-yk-proxy.sh "$@"
