#!/usr/bin/env bash
# The history is outside the repo; sessions here run in worktrees, and a
# history file in one would be deleted with it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE="${ASHTWIN_BENCH_DIR:-$HOME/.local/state/ashtwin/bench}"
TARGET="${CARGO_TARGET_DIR:-$ROOT/target}"

# With ASHTWIN_BENCH_PATH_ONLY, stdout must be only the report path.
if [[ -n "${ASHTWIN_BENCH_PATH_ONLY:-}" ]]; then
  exec 3>&1 1>&2
fi

rust=1 web=1 report_only=0 quick=""
for arg in "$@"; do
  case "$arg" in
    --rust-only) web=0 ;;
    --web-only) rust=0 ;;
    --report-only) report_only=1 ;;
    --quick) quick="--quick" ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done
if [[ "$rust" -eq 0 && "$web" -eq 0 ]]; then
  echo "--rust-only and --web-only are mutually exclusive" >&2
  exit 2
fi

mkdir -p "$STATE"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [[ "$report_only" -eq 0 ]]; then
  if [[ "$rust" -eq 1 ]]; then
    # Criterion keeps the output of renamed and removed benches.
    rm -rf "$TARGET/criterion"
    (cd "$ROOT" && cargo bench -p ashtwin-core --bench engine -- $quick)
  fi
  if [[ "$web" -eq 1 ]]; then
    # vitest's "BENCH Summary" compares the benchmarks of a group with each other
    # and looks like a report of slowdowns. vitest 4.1 has no option to turn it off.
    (cd "$ROOT/web" && npx vitest bench --run --project server --outputJson "$tmp/web.json" \
      | sed '/BENCH.*Summary/,$d')
  fi
  if [[ -n "$quick" ]]; then
    echo
    echo "quick mode: results NOT recorded (not comparable to full runs)"
    exit 0
  fi
  harvest=(--history "$STATE/history.jsonl")
  [[ "$rust" -eq 1 ]] && harvest+=(--criterion "$TARGET/criterion")
  [[ "$web" -eq 1 ]] && harvest+=(--web "$tmp/web.json")
  node "$ROOT/scripts/bench/harvest.mjs" "${harvest[@]}"
fi

report="$(node "$ROOT/scripts/bench/report.mjs" --history "$STATE/history.jsonl" --out "$STATE/report.html")"
echo
echo "bench report: $report"
if [[ -n "${ASHTWIN_BENCH_PATH_ONLY:-}" ]]; then
  echo "$report" >&3
fi
