#!/usr/bin/env bash
# Hosted tunnel-transport bench. Creates, in the Cloudflare account wrangler is logged into:
#   - ONE tunnel named neander-latency-bench-tunnel                 (wrangler tunnel create)
#   - ONE Workers VPC service pointing at it -> 127.0.0.1:7777       (wrangler vpc service create)
#   - the Worker neander-latency-bench, with that VPC binding        (wrangler deploy, generated config)
# then runs cloudflared LOCALLY with the tunnel token (from a 0600 file, never echoed), runs bench/tunnel-bench.mjs
# for BOTH transports (ws + tunnel) in the same session, and ALWAYS tears everything down via an EXIT trap, verifying
# each deletion with a list command.
#
# Needs the user's explicit approval. Usage:
#   CONFIRM_HOSTED_DEPLOY=yes ./scripts/tunnel-hosted.sh
#   CONFIRM_HOSTED_DEPLOY=yes CLOUDFLARE_ACCOUNT_ID=<id> N=30 ./scripts/tunnel-hosted.sh   # if several accounts
# Exit status: the bench's status, or 3 if any teardown verification failed.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "${CONFIRM_HOSTED_DEPLOY:-}" != "yes" ]]; then
  echo "Refusing: set CONFIRM_HOSTED_DEPLOY=yes once the user has approved a hosted tunnel run." >&2
  exit 1
fi
for bin in cloudflared curl openssl node pnpm; do
  command -v "$bin" >/dev/null || { echo "missing $bin" >&2; exit 1; }
done

export WRANGLER_SEND_METRICS=false
WRANGLER=(pnpm exec wrangler)
WORKER=neander-latency-bench
TUNNEL_NAME=neander-latency-bench-tunnel
VPC_NAME=neander-latency-bench-vpc
HTTP_PORT=7777
CONFIG=wrangler.tunnel.generated.json   # no secrets in it; removed on exit
umask 077
SECRETS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/neander-tunnel-bench.XXXXXX")"
TOKEN_FILE="$SECRETS_DIR/tunnel-token"
SECRET_FILE="$SECRETS_DIR/tunnel-secret"
SECRETS_JSON="$SECRETS_DIR/worker-secrets.json"
AUTH_HEADER="$SECRETS_DIR/auth-header"
LOG_DIR=".state/tunnel-hosted-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$LOG_DIR"

TUNNEL_CREATED=0
TUNNEL_ID=""
SERVICE_ID=""
DEPLOY_ATTEMPTED=0
BENCH_STATUS=0

teardown() {
  local status=$?
  set +e
  trap - EXIT INT TERM
  echo
  echo "=== teardown"
  pkill -f "cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:20241" 2>/dev/null
  pkill -f "daemon/http-daemon.mjs --port ${HTTP_PORT}" 2>/dev/null
  if [[ "$DEPLOY_ATTEMPTED" == 1 ]]; then
    if "${WRANGLER[@]}" delete "$WORKER" --force >"$LOG_DIR/delete-worker.log" 2>&1; then
      echo "deleted Worker $WORKER (wrangler delete)"
    # `wrangler delete` also probes containers and KV; with an OAuth login lacking those scopes it fails
    # (seen in the hosted run: "containers:write" missing, then "Authentication error [code: 10000]"). Fall back to
    # the scripts API, which only needs workers_scripts:write.
    elif [[ -s "$AUTH_HEADER" ]] && curl -sf -X DELETE -H @"$AUTH_HEADER" \
        "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/${WORKER}?force=true" >"$LOG_DIR/delete-worker-api.log" 2>&1; then
      echo "deleted Worker $WORKER (API fallback; wrangler delete failed, see $LOG_DIR/delete-worker.log)"
    else
      echo "Worker delete reported an error (see $LOG_DIR/delete-worker*.log); verification below decides"
    fi
  fi
  if [[ -n "$SERVICE_ID" ]]; then
    "${WRANGLER[@]}" vpc service delete "$SERVICE_ID" >"$LOG_DIR/delete-vpc.log" 2>&1 \
      && echo "deleted VPC service $SERVICE_ID" || echo "VPC service delete reported an error (see $LOG_DIR/delete-vpc.log); verification below decides"
  fi
  if [[ "$TUNNEL_CREATED" == 1 ]]; then
    # A tunnel with live connections cannot be deleted; cloudflared is stopped above, connections drain in seconds.
    local target="${TUNNEL_ID:-$TUNNEL_NAME}" ok=0
    for _ in $(seq 1 12); do
      if "${WRANGLER[@]}" tunnel delete "$target" --force >"$LOG_DIR/delete-tunnel.log" 2>&1; then ok=1; break; fi
      sleep 5
    done
    [[ "$ok" == 1 ]] && echo "deleted tunnel $target" || echo "tunnel delete reported an error (see $LOG_DIR/delete-tunnel.log); verification below decides"
  fi
  rm -f "$CONFIG"

  echo "=== verification (list commands)"
  local failed=0
  # A list command that itself fails proves nothing: report UNKNOWN (and fail), never OK.
  if [[ "$DEPLOY_ATTEMPTED" == 1 ]]; then
    if [[ -s "$AUTH_HEADER" ]] && curl -sf -H @"$AUTH_HEADER" \
        "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/scripts" >"$LOG_DIR/verify-worker.json" 2>/dev/null; then
      if node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(j.success&&!j.result.some(s=>s.id===process.argv[2])?0:1)' \
          "$LOG_DIR/verify-worker.json" "$WORKER"; then
        echo "VERIFY OK: workers scripts list (API) -> $WORKER absent"
      else
        echo "VERIFY FAIL: workers scripts list (API) still lists $WORKER"; failed=1
      fi
    else
      echo "VERIFY UNKNOWN: could not list Workers scripts"; failed=1
    fi
  fi
  if [[ -n "$SERVICE_ID" ]]; then
    if "${WRANGLER[@]}" vpc service list >"$LOG_DIR/verify-vpc.log" 2>&1; then
      if grep -q -- "$SERVICE_ID" "$LOG_DIR/verify-vpc.log" || grep -q -- "$VPC_NAME" "$LOG_DIR/verify-vpc.log"; then
        echo "VERIFY FAIL: 'wrangler vpc service list' still lists $VPC_NAME"; failed=1
      else
        echo "VERIFY OK: 'wrangler vpc service list' -> $VPC_NAME absent"
      fi
    else
      echo "VERIFY UNKNOWN: 'wrangler vpc service list' failed (see $LOG_DIR/verify-vpc.log)"; failed=1
    fi
  fi
  if [[ "$TUNNEL_CREATED" == 1 ]]; then
    if "${WRANGLER[@]}" tunnel list >"$LOG_DIR/verify-tunnel.log" 2>&1; then
      if grep -q -- "$TUNNEL_NAME" "$LOG_DIR/verify-tunnel.log"; then
        echo "VERIFY FAIL: 'wrangler tunnel list' still lists $TUNNEL_NAME"; failed=1
      else
        echo "VERIFY OK: 'wrangler tunnel list' -> $TUNNEL_NAME absent"
      fi
    else
      echo "VERIFY UNKNOWN: 'wrangler tunnel list' failed (see $LOG_DIR/verify-tunnel.log)"; failed=1
    fi
  fi
  rm -rf "$SECRETS_DIR"   # after verification: the auth header lives here
  if [[ -e "$SECRETS_DIR" || -e "$CONFIG" ]]; then
    echo "VERIFY FAIL: local credentials dir or generated config still present"; failed=1
  else
    echo "VERIFY OK: local token/secret dir and generated config removed (ls: $(ls -d "$SECRETS_DIR" 2>&1 | head -1))"
  fi
  [[ "$failed" == 1 ]] && exit 3
  [[ "$status" != 0 ]] && exit "$status"
  exit "$BENCH_STATUS"
}
trap teardown EXIT
trap 'exit 130' INT TERM

echo "=== preflight"
pnpm install --frozen-lockfile >/dev/null
pnpm exec tsc -p tsconfig.json
"${WRANGLER[@]}" whoami --json > "$SECRETS_DIR/whoami.json"
ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-$(node -e '
  const w = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if ((w.accounts ?? []).length !== 1) { console.error("Several accounts: set CLOUDFLARE_ACCOUNT_ID."); process.exit(1); }
  console.log(w.accounts[0].id);' "$SECRETS_DIR/whoami.json")}"
export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID"

# wrangler's OAuth token, in a 0600 header file (never in argv or output); used for the tunnel token, the scope
# probes, and the Worker-delete fallback in teardown. Removed with $SECRETS_DIR after verification.
"${WRANGLER[@]}" auth token --json 2>/dev/null | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const j = JSON.parse(s.slice(s.indexOf("{")));
    if (!j.token) { console.error("wrangler auth token returned no token (API-key auth is not supported here)"); process.exit(1); }
    require("fs").writeFileSync(process.argv[1], `Authorization: Bearer ${j.token}\n`, { mode: 0o600 });
  });' "$AUTH_HEADER"

# Scope probe BEFORE creating anything. `wrangler whoami` lists the scopes wrangler *requests*, not those granted; the
# hosted run's login had only user:read, account:read, workers_scripts:write, ai:write. Probe with read-only lists.
scope_missing() {
  cat >&2 <<MSG
Missing permission: $1.
The wrangler login cannot $2. Ask the user to re-run 'pnpm exec wrangler login' interactively and grant the
Cloudflare Tunnel / Workers VPC (connectivity) permissions, or export CLOUDFLARE_API_TOKEN with:
Account > Cloudflare Tunnel: Edit, Account > Connectivity Directory (Workers VPC): Edit, Account > Workers Scripts: Edit.
Nothing was created.
MSG
  exit 2
}
TUNNEL_LIST="$(curl -s -H @"$AUTH_HEADER" "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/cfd_tunnel?is_deleted=false&per_page=1000")"
node -e 'process.exit(JSON.parse(process.argv[1] || "{}").success ? 0 : 1)' "$TUNNEL_LIST" 2>/dev/null \
  || scope_missing "Cloudflare Tunnel (cfd_tunnel read/edit)" "list or create tunnels"
"${WRANGLER[@]}" vpc service list >"$LOG_DIR/preflight-vpc.log" 2>&1 \
  || scope_missing "Workers VPC / connectivity" "list or create VPC services (see $LOG_DIR/preflight-vpc.log)"
"${WRANGLER[@]}" tunnel list >"$LOG_DIR/preflight-tunnel.log" 2>&1 \
  || scope_missing "Cloudflare Tunnel via wrangler" "run 'wrangler tunnel list' (see $LOG_DIR/preflight-tunnel.log)"
# Never touch pre-existing resources: refuse if our names are already taken.
if grep -q -- "$TUNNEL_NAME" "$LOG_DIR/preflight-tunnel.log"; then
  echo "A tunnel named $TUNNEL_NAME already exists; refusing (delete it deliberately first)." >&2; exit 1
fi
if grep -q -- "$VPC_NAME" "$LOG_DIR/preflight-vpc.log"; then
  echo "A VPC service named $VPC_NAME already exists; refusing." >&2; exit 1
fi

echo "=== create tunnel $TUNNEL_NAME"
TUNNEL_CREATED=1   # set before the call so teardown deletes by name even if parsing below fails
"${WRANGLER[@]}" tunnel create "$TUNNEL_NAME" | tee "$LOG_DIR/tunnel-create.log"
TUNNEL_ID="$(grep -Eo 'ID: [0-9a-f-]{36}' "$LOG_DIR/tunnel-create.log" | head -1 | cut -d' ' -f2)"
[[ -n "$TUNNEL_ID" ]] || { echo "could not parse tunnel ID" >&2; exit 1; }

echo "=== fetch tunnel token -> $TOKEN_FILE (0600, not printed)"
# wrangler has no 'tunnel token' command; same endpoint wrangler's own 'tunnel run' uses.
curl -sf -H @"$AUTH_HEADER" \
  "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}/token" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);if(!j.success||!j.result){console.error("token fetch failed");process.exit(1)}require("fs").writeFileSync(process.argv[1],String(j.result),{mode:0o600})})' "$TOKEN_FILE"

echo "=== create VPC service $VPC_NAME -> tunnel $TUNNEL_ID, 127.0.0.1:$HTTP_PORT"
"${WRANGLER[@]}" vpc service create "$VPC_NAME" --type http --tunnel-id "$TUNNEL_ID" \
  --ipv4 127.0.0.1 --http-port "$HTTP_PORT" | tee "$LOG_DIR/vpc-create.log"
SERVICE_ID="$(sed -n 's/.*Created VPC service: *\([^ ]*\).*/\1/p' "$LOG_DIR/vpc-create.log" | head -1)"
[[ -n "$SERVICE_ID" ]] || { echo "could not parse VPC service ID" >&2; exit 1; }

echo "=== deploy $WORKER with the VPC binding"
openssl rand -hex 24 > "$SECRET_FILE"
BENCH_TOKEN="$(openssl rand -hex 24)"
node -e '
  const fs = require("fs");
  const [secretFile, out, benchToken] = process.argv.slice(1);
  fs.writeFileSync(out, JSON.stringify({ BENCH_TOKEN: benchToken, TUNNEL_SECRET: fs.readFileSync(secretFile, "utf8").trim() }), { mode: 0o600 });
' "$SECRET_FILE" "$SECRETS_JSON" "$BENCH_TOKEN"
node -e '
  const fs = require("fs");
  const [serviceId, port, out] = process.argv.slice(1);
  const text = fs.readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "");
  const config = JSON.parse(text);
  delete config.$schema;
  config.vpc_services = [{ binding: "TUNNEL", service_id: serviceId }];
  config.vars = { ...(config.vars ?? {}), TUNNEL_TARGET: `http://127.0.0.1:${port}` };
  fs.writeFileSync(out, JSON.stringify(config, null, 2));
' "$SERVICE_ID" "$HTTP_PORT" "$CONFIG"
DEPLOY_ATTEMPTED=1
"${WRANGLER[@]}" deploy --config "$CONFIG" --secrets-file "$SECRETS_JSON" | tee "$LOG_DIR/deploy.log"
URL="${HOSTED_URL:-$(grep -Eo 'https://[a-zA-Z0-9.-]+\.workers\.dev' "$LOG_DIR/deploy.log" | head -1)}"
[[ -n "$URL" ]] || { echo "Could not find the workers.dev URL; set HOSTED_URL." >&2; exit 1; }
for _ in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -H @<(printf 'authorization: Bearer %s\n' "$BENCH_TOKEN") "$URL/executor/warmup/stats" || true)"
  [[ "$code" == "200" ]] && break
  sleep 2
done

echo "=== client and edge"
curl -s "$URL/cdn-cgi/trace" | grep -E '^(colo|loc|http|tls)=' || true

echo "=== bench: ws vs tunnel, same session (cloudflared is started/killed by the bench)"
set +e
BENCH_TOKEN="$BENCH_TOKEN" node bench/tunnel-bench.mjs --url "$URL" \
  --tunnel-secret-file "$SECRET_FILE" --cloudflared-token-file "$TOKEN_FILE" --http-port "$HTTP_PORT" \
  --n "${N:-30}" --direct-n "${DIRECT_N:-100}" --restart-n "${RESTART_N:-10}" --outage-ms "${OUTAGE_MS:-5000}" \
  --x6-n "${X6_N:-5}" --label "hosted-$(hostname -s)" 2>&1 | tee "$LOG_DIR/tunnel-bench.log"
BENCH_STATUS=${PIPESTATUS[0]}
set -e
# EXIT trap tears down and verifies.
