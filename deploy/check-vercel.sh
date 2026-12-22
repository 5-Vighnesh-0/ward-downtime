#!/bin/sh
# SEC-T-HDR and SEC-33 (design.md §9.3, §9.11) against the live recruiter demo on Vercel: the same security headers
# as deploy/Caddyfile, HTTP redirected, demo mode on, the API and the scheduled jobs refusing strangers.
# For the production address only: previews have no scheduled jobs (404) and may need a Vercel login.
# TLS versions are Vercel's and are not checked. Usage: deploy/check-vercel.sh https://<demo host>
set -u # no -e: a failed check must not stop the others
case "${1:-}" in
  https://?*) url="${1%/}" ;;
  *) echo "Usage: deploy/check-vercel.sh https://<demo host>" >&2; exit 2 ;;
esac
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }
curl_() { curl -sS --max-time 20 "$@"; } # the first request may have to start the function
headers_of() { curl_ -D - -o /dev/null "$url$1" | tr -d '\r' | tr '[:upper:]' '[:lower:]'; }
has() { if printf '%s\n' "$headers" | grep -q "$1"; then ok "$2"; else bad "$2"; fi; }

headers=$(headers_of /)
has '^http/[0-9.]* 200' 'app shell answers 200'
# At least the ward's one year: Vercel's own default for *.vercel.app is longer and may win over vercel.json.
hsts=$(printf '%s\n' "$headers" | sed -n 's/^strict-transport-security:.*max-age=\([0-9][0-9]*\).*/\1/p')
if [ "${hsts:-0}" -ge 31536000 ]; then ok "HSTS (max-age=$hsts)"; else bad 'HSTS of at least one year'; fi
has "^content-security-policy: default-src 'self'; script-src 'self';" 'CSP default-src and script-src self'
has "^content-security-policy: .*frame-ancestors 'none'" 'CSP frame-ancestors none'
has "^content-security-policy: .*object-src 'none'" 'CSP object-src none'
has '^x-content-type-options: nosniff' 'X-Content-Type-Options'
has '^referrer-policy: no-referrer' 'Referrer-Policy'
has '^permissions-policy: camera=(), microphone=(), geolocation=()' 'Permissions-Policy'
has '^cross-origin-opener-policy: same-origin' 'COOP'
has '^cache-control: no-cache' 'app shell / revalidated (Cache-Control no-cache)'
# Needs a CSP to look at: a missing header must not pass.
csp=$(printf '%s\n' "$headers" | grep '^content-security-policy:')
case "$csp" in
  ''|*unsafe-*) bad 'CSP has no unsafe-*' ;;
  *) ok 'CSP has no unsafe-*' ;;
esac

headers=$(headers_of /sw.js)
has '^http/[0-9.]* 200' 'service worker answers 200'
has '^cache-control: no-cache' 'service worker /sw.js revalidated'

redirect=$(curl_ -o /dev/null -w '%{http_code} %{redirect_url}' "http://${url#https://}/")
case "$redirect" in
  "301 $url/"|"308 $url/") ok "HTTP redirected to HTTPS ($redirect)" ;;
  *) bad "HTTP not redirected to HTTPS ($redirect)" ;;
esac

if curl_ "$url/api/v1/branding" | grep -q '"demo":true'; then ok 'demo mode is on (branding says demo: true)'; else bad 'demo mode is on (branding says demo: true)'; fi

refuses() {
  code=$(curl_ -o /dev/null -w '%{http_code}' "$url$1")
  if [ "$code" = 401 ]; then ok "$2 (401)"; else bad "$2: answered $code, not 401"; fi
}
refuses /api/v1/stream 'API refuses a request without a session'
refuses /api/v1/cron/reset 'nightly reset refuses a request without the secret'
refuses /api/v1/cron/verify-chain 'chain check refuses a request without the secret'

exit "$fail"
