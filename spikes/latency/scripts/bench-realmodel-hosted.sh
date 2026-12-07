#!/usr/bin/env bash
# Hosted REAL-MODEL latency run (RESULTS.md, "Hosted real-model run"). Needs the user's explicit approval.
#
# Deploys the Worker `neander-latency-bench` (two SQLite DO classes), sets BENCH_TOKEN (random) and ANTHROPIC_API_KEY
# (piped from the env file, never printed, never an argument), runs bench/realmodel-bench.mjs from this machine, and
# ALWAYS deletes the Worker on exit (EXIT trap), then verifies with `wrangler deployments list`.
#
#   CONFIRM_HOSTED_DEPLOY=yes ./scripts/bench-realmodel-hosted.sh [extra bench args]
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "${CONFIRM_HOSTED_DEPLOY:-}" != "yes" ]]; then
  echo "Refusing to deploy: set CONFIRM_HOSTED_DEPLOY=yes once the user has approved a hosted run." >&2
  exit 1
fi

WORKER=neander-latency-bench
ENV_FILE="${NEANDER_ENV_FILE:-$HOME/.config/neander/backend.env}"
export WRANGLER_SEND_METRICS=false
BENCH_TOKEN="$(openssl rand -hex 24)"
export BENCH_TOKEN
TS="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
OPS_LOG="results/hosted-realmodel-ops-$TS.log"
mkdir -p results

# One variable, one line, value only. Output goes to a pipe, never to a terminal, file or argument.
key_of() {
  grep -E "^(export[[:space:]]+)?$1=" "$ENV_FILE" | head -n1 \
    | sed -E "s/^(export[[:space:]]+)?$1=//; s/^\"(.*)\"\$/\\1/; s/^'(.*)'\$/\\1/" | tr -d '\r\n'
}

teardown() {
  local status=$?
  set +e
  echo "--- teardown (exit status $status)" | tee -a "$OPS_LOG"
  pnpm exec wrangler delete --name "$WORKER" 2>&1 | grep -vE 'sk-ant-|Bearer' | tail -20 | tee -a "$OPS_LOG"
  echo "--- verify: wrangler deployments list --name $WORKER" | tee -a "$OPS_LOG"
  pnpm exec wrangler deployments list --name "$WORKER" 2>&1 | tail -8 | tee -a "$OPS_LOG"
  exit "$status"
}
trap teardown EXIT

pnpm exec tsc -p tsconfig.json
pnpm exec wrangler whoami 2>&1 | grep -E "logged in|Account Name|account" | head -5 | tee -a "$OPS_LOG" || true

DEPLOY_LOG="$(mktemp)"
pnpm exec wrangler deploy --name "$WORKER" 2>&1 | tee "$DEPLOY_LOG" | tail -15 | tee -a "$OPS_LOG"
URL="$(grep -Eo 'https://[a-zA-Z0-9.-]+\.workers\.dev' "$DEPLOY_LOG" | head -1)"
[[ -n "$URL" ]] || { echo "Could not find the workers.dev URL" >&2; exit 1; }
echo "url: $URL" | tee -a "$OPS_LOG"

printf '%s' "$BENCH_TOKEN" | pnpm exec wrangler secret put BENCH_TOKEN --name "$WORKER" 2>&1 | tail -2 | tee -a "$OPS_LOG"
# T3_ONLY=yes: tool RTT per hint with the scripted model only; no model key is uploaded or read.
if [[ "${T3_ONLY:-}" != "yes" ]]; then
  key_of ANTHROPIC_API_KEY | pnpm exec wrangler secret put ANTHROPIC_API_KEY --name "$WORKER" 2>&1 | tail -2 | tee -a "$OPS_LOG"
fi

for _ in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $BENCH_TOKEN" "$URL/executor/warmup/stats" || true)"
  [[ "$code" == "200" ]] && break
  sleep 2
done
echo "auth check: $code" | tee -a "$OPS_LOG"
for _ in 1 2 3; do curl -s -o /dev/null -w 'ping connect=%{time_connect} ttfb=%{time_starttransfer}\n' "$URL/ping" | tee -a "$OPS_LOG"; done

if [[ "${T3_ONLY:-}" == "yes" ]]; then
  node bench/realmodel-bench.mjs --url "$URL" --only t3 --label hosted-realmodel-t3 "$@"
else
  key_of ANTHROPIC_API_KEY | node bench/realmodel-bench.mjs --url "$URL" --key-stdin "$@"
fi
