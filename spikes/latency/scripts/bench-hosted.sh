#!/usr/bin/env bash
# Hosted variant of the latency bench. NOT RUN YET.
#
# It deploys a Worker named `neander-latency-bench` (two SQLite Durable Object classes) to whatever Cloudflare account
# `wrangler` is logged into, sets a random BENCH_TOKEN secret, and runs bench/bench.mjs against the workers.dev URL from
# this machine. Deploying needs the user's explicit approval, hence the CONFIRM_HOSTED_DEPLOY guard.
#
# Usage, after approval:
#   CONFIRM_HOSTED_DEPLOY=yes ./scripts/bench-hosted.sh
#   CONFIRM_HOSTED_DEPLOY=yes TEARDOWN=yes N=50 ./scripts/bench-hosted.sh     # delete the Worker afterwards
#   CONFIRM_HOSTED_DEPLOY=yes SKIP_DEPLOY=yes HOSTED_URL=https://... BENCH_TOKEN=... ./scripts/bench-hosted.sh  # rerun
#
# Run it from at least two places: a laptop on home Wi-Fi (the real device case) and a cloud VM, and record both.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "${CONFIRM_HOSTED_DEPLOY:-}" != "yes" ]]; then
  echo "Refusing to deploy: set CONFIRM_HOSTED_DEPLOY=yes once the user has approved a hosted run." >&2
  exit 1
fi

WORKER=neander-latency-bench
export WRANGLER_SEND_METRICS=false
TOKEN="${BENCH_TOKEN:-$(openssl rand -hex 24)}"

pnpm install --frozen-lockfile
pnpm exec tsc -p tsconfig.json
pnpm exec wrangler whoami

if [[ "${SKIP_DEPLOY:-}" != "yes" ]]; then
  DEPLOY_LOG="$(mktemp)"
  pnpm exec wrangler deploy --name "$WORKER" | tee "$DEPLOY_LOG"
  URL="${HOSTED_URL:-$(grep -Eo 'https://[a-zA-Z0-9.-]+\.workers\.dev' "$DEPLOY_LOG" | head -1)}"
  printf '%s' "$TOKEN" | pnpm exec wrangler secret put BENCH_TOKEN --name "$WORKER"
else
  URL="${HOSTED_URL:?set HOSTED_URL when SKIP_DEPLOY=yes}"
fi
[[ -n "${URL:-}" ]] || { echo "Could not find the workers.dev URL; set HOSTED_URL." >&2; exit 1; }

# Wait for the secret to propagate (401 until then).
for _ in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $TOKEN" "$URL/executor/warmup/stats" || true)"
  [[ "$code" == "200" ]] && break
  sleep 2
done

echo "--- client and edge"
curl -s "$URL/cdn-cgi/trace" | grep -E '^(colo|loc|http|tls)=' || true
node --version
# Idle RTT to the edge, as the floor under every client-measured number.
for _ in 1 2 3 4 5; do curl -s -o /dev/null -w '%{time_connect} %{time_starttransfer}\n' "$URL/ping"; done

# Note: the hosted T1 "first request after start" sample is the first request after this deploy, so it includes a real
# isolate cold start. Later T1 samples hit a warm isolate (the bench cannot force isolate eviction).
node bench/bench.mjs --url "$URL" --token "$TOKEN" \
  --n "${N:-30}" --t6-n "${T6N:-10}" --t7-idle "${T7_IDLE:-5,9,11,30,70}" --t7-n "${T7N:-3}" \
  --label "hosted-$(hostname -s)"

if [[ "${TEARDOWN:-}" == "yes" ]]; then
  pnpm exec wrangler delete "$WORKER"
fi
