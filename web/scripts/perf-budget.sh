#!/usr/bin/env bash
# The initial budget covers the JS that first paint waits on, which SvelteKit
# lists as modulepreload links in the built index.html. The editor chunk loads
# after paint and is outside it. The wasm budget covers the markdown parser; no
# modulepreload lists it, but the first parsed paint waits on it.
set -euo pipefail

initial_kb="${1:-${INITIAL_BUDGET_KB:-75}}"
lazy_kb="${2:-${LAZY_CHUNK_BUDGET_KB:-250}}"
wasm_kb="${3:-${WASM_BUDGET_KB:-80}}"

echo "building..."
npm run -s build > /dev/null

# adapter-static's output, not .svelte-kit/output, because ashtwin-server serves
# this one. deploy.sh asserts the same path.
build_dir="build"
html="$build_dir/index.html"
imm="$build_dir/_app/immutable"
if [ ! -f "$html" ] || [ ! -d "$imm" ]; then
  echo "error: $html / $imm not found — did the SvelteKit build complete?" >&2
  exit 1
fi

gz_kb() { gzip -c "$1" | wc -c | awk '{print int($1/1024)}'; }

# Every _app/immutable/*.js that index.html references loads before routing.
# `|| true` because grep exits 1 on no match, and `set -e` would then exit
# before the error below.
initial_set="$(grep -oE '_app/immutable/[A-Za-z0-9/_.-]+\.js' "$html" | sort -u || true)"
if [ -z "$initial_set" ]; then
  echo "error: no _app/immutable/*.js references in $html — cannot size the shell" >&2
  exit 1
fi

initial_total=0
while IFS= read -r rel; do
  f="$build_dir/$rel"
  [ -f "$f" ] || { echo "error: $html references missing $rel" >&2; exit 1; }
  initial_total=$((initial_total + $(gzip -c "$f" | wc -c)))
done <<< "$initial_set"
initial_total_kb=$((initial_total / 1024))

# A per-chunk cap, not a sum, because lazy chunks load independently.
worst_kb=0 worst_name=""
while IFS= read -r -d '' f; do
  rel="${f#"$build_dir/"}"
  grep -qxF "$rel" <<< "$initial_set" && continue
  k=$(gz_kb "$f")
  if [ "$k" -gt "$worst_kb" ]; then worst_kb=$k; worst_name="$rel"; fi
done < <(find "$imm" -name '*.js' -print0)

wasm_total=0 wasm_count=0
while IFS= read -r -d '' f; do
  wasm_total=$((wasm_total + $(gzip -c "$f" | wc -c)))
  wasm_count=$((wasm_count + 1))
done < <(find "$imm" -name '*.wasm' -print0)
wasm_total_kb=$((wasm_total / 1024))

echo "initial load (gzipped): ${initial_total_kb} KB  /  budget: ${initial_kb} KB   [$(wc -l <<< "$initial_set") files]"
echo "largest lazy chunk:     ${worst_kb} KB  /  ceiling: ${lazy_kb} KB   [${worst_name:-none}]"
echo "WebAssembly (gzipped):  ${wasm_total_kb} KB  /  budget: ${wasm_kb} KB   [${wasm_count} files]"

over=0
if [ "$initial_total_kb" -gt "$initial_kb" ]; then
  echo "OVER INITIAL BUDGET — something heavy landed on the first-paint path; cut it or move it behind import()" >&2
  over=1
fi
if [ "$worst_kb" -gt "$lazy_kb" ]; then
  echo "LAZY CHUNK OVER CEILING — $worst_name has outgrown its budget; split it" >&2
  over=1
fi
if [ "$wasm_total_kb" -gt "$wasm_kb" ]; then
  echo "WEBASSEMBLY OVER BUDGET — the parser's .wasm delays the first parsed paint; shrink it" >&2
  over=1
fi
[ "$over" -eq 0 ] || exit 1
echo "within budget"
