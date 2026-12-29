#!/usr/bin/env bash
# Restore the WAYN site to waynapp.vercel.app in one command.
#
#   VERCEL_TOKEN=xxxx ./wayn-backup/restore.sh
#
# Needs a Vercel token with access to the "waynapp" project
# (Vercel dashboard -> Account Settings -> Tokens).
# The domain waynapp.vercel.app stays on the same Vercel project, so a
# production deploy from here brings the old site back at the same URL.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src="$here/site/waynapp.vercel.app"
: "${VERCEL_TOKEN:?set VERCEL_TOKEN (Vercel account token with access to the waynapp project)}"
echo "restoring WAYN from $src"
tmp="$(mktemp -d)"
cp -a "$src/." "$tmp/"
rm -f "$tmp/_response-headers.txt" "$tmp/sitemap.xml" "$tmp/robots.txt"
cp "$src/sitemap.xml" "$src/robots.txt" "$tmp/"
cd "$tmp"
npx --yes vercel@latest deploy --prod --yes --token "$VERCEL_TOKEN" --name waynapp .
echo "done. check https://waynapp.vercel.app"
