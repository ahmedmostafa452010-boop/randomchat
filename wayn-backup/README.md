# WAYN backup (before the chat takes over waynapp.vercel.app)

Captured 2026-12-29 12:56 EET from the live site, before any change to the Vercel project.

## What is here
- `site/waynapp.vercel.app/` - the whole live site as served: `index.html` (homepage, CSS and JS inline),
  `track.html`, `metro.html`, `train.html`, `download.html`, `/js/*`, `/img/*`, `manifest.json`, icons,
  `sitemap.xml`, `robots.txt`, and `_response-headers.txt` (the live response headers).
- `SHA256SUMS.txt` - checksums of every captured file.
- `manifest.json` - capture metadata, live ETag, last-modified, request id.
- `restore.sh` - one-command restore.

## Deployment identity
- Live URL: https://waynapp.vercel.app
- Server: Vercel, `x-vercel-cache: HIT`, ETag `"b40ad7a7222ac5011575480703a4f95e"`
- Last modified upstream: Mon, 28 Dec 2026 20:15:42 GMT
- `x-vercel-id` on capture: `pdx1::gnxkr-1798541804075-bcc0d714dc94`
- Vercel deployment id (`dpl_...`): **to be filled from the dashboard** - see "Still to record" below.

## Restore
```
VERCEL_TOKEN=xxxx ./wayn-backup/restore.sh
```
The domain stays on the same Vercel project, so a production deploy of these files puts the WAYN
site back at waynapp.vercel.app.

## Still to record (needs the Vercel dashboard)
- the current production deployment id (`dpl_...`) and its git commit / upload source
- project settings: build command, output dir, env vars, custom domains, redirects/headers

## Not in this backup
The original source repo, if the deployment was built from git. The files here are the built output,
which is what visitors get and what a restore redeploys.

## WAYN.apk
`site/waynapp.vercel.app/WAYN.apk` - 6,882,573 bytes, valid APK (312 zip entries, AndroidManifest.xml present),
sha256 `31686b9faeb8ffd031dc19b3dac830072494ce5a63076a167c9335793b9d5077`.
The public download link `https://waynapp.vercel.app/WAYN.apk` dies when the waynapp project is deleted;
this copy is the file to re-host (new Vercel project, GitHub release, or Drive).
