#!/bin/sh
# Reruns the workspace-protocol check. It passes only if: the directed runs pass, the protocol
# breaks no law, every planted break is caught by its law, and every witness state is reached.
# Usage: QUINT=/path/to/quint ./check.sh     (quint 0.35.0; default: npx @informalsystems/quint@0.35.0)
set -u
cd "$(dirname "$0")"
QUINT=${QUINT:-"npx --yes @informalsystems/quint@0.35.0"}
SAMPLES=${SAMPLES:-20000}
STEPS=${STEPS:-50}
fail=0
mkdir -p traces/breaks traces/corpus

if $QUINT test workspace.qnt --main=protocol >/dev/null 2>&1; then
  echo "PASS directed runs (starvation without fairness, fair schedule, ambiguous call reaches the user)"
else
  echo "FAIL directed runs"; fail=1
fi

if $QUINT run workspace.qnt --main=protocol --invariant=safety --max-samples=$SAMPLES --max-steps=$STEPS --verbosity=0 >/dev/null 2>&1; then
  echo "PASS protocol: no law broken in $SAMPLES random runs of $STEPS steps (not exhaustive)"
else
  echo "FAIL protocol breaks a law"; fail=1
fi

# shortest of a few violating traces, or nothing
find_violation() { # module invariant outfile
  best=""; bestlen=9999
  for seed in 1 2 3 4; do
    tmp="traces/.tmp.$seed.itf.json"; rm -f "$tmp"
    $QUINT run workspace.qnt --main="$1" --invariant="$2" --max-samples=$SAMPLES --max-steps=$STEPS --mbt \
      --seed=0x$seed --verbosity=0 --out-itf="$tmp" >/dev/null 2>&1 && continue
    [ -f "$tmp" ] || continue
    len=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).states.length)' "$tmp")
    if [ "$len" -lt "$bestlen" ]; then bestlen=$len; best=$tmp; fi
  done
  [ -n "$best" ] && mv "$best" "$3"
  rm -f traces/.tmp.*.itf.json
  [ -n "$best" ]
}

while read -r module law; do
  [ -z "$module" ] && continue
  out="traces/breaks/$module.$law.itf.json"
  if find_violation "$module" "$law" "$out"; then
    echo "PASS $module is caught by $law ($((bestlen - 1)) steps)"
    [ "${VERBOSE:-0}" = 1 ] && node explain.mjs "$out" | sed 's/^/    /'
  else
    echo "FAIL $module was NOT caught by $law: the check has lost its ability to fail"; fail=1
  fi
done <<LIST
break_fresh_id_retry law2_noIntentAppliedTwice
break_racing_admission law2_unknownFreezesWorkspace
break_changed_arguments law1_launchOnceWithAdmittedArguments
break_claim_after_effect law1_launchOnceWithAdmittedArguments
break_no_quiescence law3_oneProcessTree
break_parent_exit_is_quiescence law3_oneProcessTree
break_unregistered_child_invisible law4_boundImmutableTruthful
break_reconcile_assumes_not_run law4_boundImmutableTruthful
break_reconcile_assumes_not_run law5_ambiguousGoesToUser
break_unbound_results law4_boundImmutableTruthful
break_conflated_epochs law4_boundImmutableTruthful
LIST

# Witnesses double as the replay corpus: each trace reaches the state its name says.
for w in unknown reconciledNotRun reconciledRan userDecided childOutlivesRunner secondCrash changedResendRefused admissionRefused; do
  if find_violation protocol "witness_$w" "traces/corpus/$w.itf.json"; then
    echo "PASS protocol reaches: $w ($((bestlen - 1)) steps)"
  else
    echo "FAIL protocol never reached: $w"; fail=1
  fi
done
echo "UNRUN law5 liveness (temporal, needs TLC or Apalache with Java) and exhaustive checking"
exit $fail
