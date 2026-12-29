#!/usr/bin/env bash
# Point the chat client at a backend that is not on the same origin.
#   BACKEND_URL=https://someone-randomchat.hf.space ./frontend/scripts/prepare-vercel.sh
# With no BACKEND_URL it resets to same-origin (backend serving the page itself).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cfg="$here/../public/config.js"
url="${BACKEND_URL:-}"
if [ -n "$url" ]; then
  case "$url" in
    https://*|http://*) ;;
    *) echo "BACKEND_URL must start with https:// or http://" >&2; exit 1 ;;
  esac
  url="${url%/}"
fi
cat > "$cfg" <<EOF
/* Backend location for the chat client.
 * Empty string = same origin (the backend serves this page, the default).
 * On a static host (Vercel) set it to the backend URL, e.g. https://user-space.hf.space
 * frontend/scripts/prepare-vercel.sh writes this file at deploy time.
 */
window.__CHAT_BACKEND__ = '$url';
EOF
echo "config.js -> backend '${url:-same origin}'"
