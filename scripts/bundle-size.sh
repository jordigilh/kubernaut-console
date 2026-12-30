#!/usr/bin/env bash
set -euo pipefail

echo "=== Bundle Size Report ==="
echo ""

# Core-library gzip budget. History: born in PR #15 (PF6 migration) to keep
# ui-core lean for the plugin wrappers' own budgets (OCM plugin-entry 50 KB);
# the plugins were descoped in PR #103 (ADR-007 Superseded) and this line was
# re-anchored for #397 (146.2 KB on main + the follow-up session surface),
# then for #466: the backward-paging resync walk plus the marker/checkpoint
# machinery its review loop demanded measured 160.2 KB gzip — legitimate
# feature growth, re-anchored to 161 with this delta receipt. #494: the
# approval-round wire identity (rarUid keying, the order-scoped clear with
# its snapshot/epoch/boundary-capture machinery, the adopt rule, the
# denial-proven invalidation with its proven-uid guard) measured 161.2 KB
# gzip on CI — legitimate feature growth the CodeRabbit Majors on #502
# demanded, re-anchored to 162 with this delta receipt.
#
# PURPOSE: an awareness trigger, not a performance limit. Crossing this line
# must force a CONSCIOUS decision — "is this growth a legitimate feature, or
# an unaware dependency/import?" — with the answer recorded in the commit
# that moves the number (as #397's re-anchor does). Every bump needs its
# measured delta and rationale in the commit message; never move the line to
# silence a failing build without that record.
# #503: the untrusted-wire abstain gates (parseDuration's crash-class guard,
# toWorkflowOption/toRcaData/textPartsToString shared normalizers, the
# verification-step membership gates, the WorkflowCards latch guards)
# measured 162.2 KB gzip on CI — legitimate validation growth the slice's
# review loop demanded, re-anchored to 163 with this delta receipt.
BUDGET_KB=163
PASS=0
FAIL=0

check_size() {
  local label="$1"
  local file="$2"
  local budget="$3"

  if [ ! -f "$file" ]; then
    echo "  SKIP: $label (not built)"
    return
  fi

  local raw_kb
  raw_kb=$(du -k "$file" | cut -f1)
  local gzip_bytes
  gzip_bytes=$(gzip -c "$file" | wc -c | tr -d ' ')
  local gzip_kb
  gzip_kb=$(echo "scale=1; $gzip_bytes / 1024" | bc)

  local status="✓"
  local result
  result=$(echo "$gzip_kb < $budget" | bc)
  if [ "$result" -eq 0 ]; then
    status="✗"
    FAIL=$((FAIL + 1))
  else
    PASS=$((PASS + 1))
  fi

  printf "  %s %-35s %6s KB raw → %6s KB gzip (budget: %s KB)\n" \
    "$status" "$label" "$raw_kb" "$gzip_kb" "$budget"
}

echo "Core library (ui-core):"
check_size "@kubernaut/ui-core" "packages/ui-core/dist/index.js" "$BUDGET_KB"
echo ""

echo "Applications:"
STANDALONE_JS=$(find packages/standalone/dist/assets -name "*.js" 2>/dev/null | head -1)
if [ -n "$STANDALONE_JS" ]; then
  check_size "standalone (full app)" "$STANDALONE_JS" "500"
fi
echo ""

echo "---"
echo "Results: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  echo "⚠️  Some bundles exceed their size budget!"
  exit 1
fi
echo "✓ All bundles within budget"
