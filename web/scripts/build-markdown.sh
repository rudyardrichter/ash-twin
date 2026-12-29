#!/usr/bin/env bash
# Run this after any change under markdown/, then commit what it writes;
# `cargo test -p ashtwin-markdown-wasm` fails until then.
#
# This script sets every profile value and flag, so no manifest or Cargo config
# can change the build. This file is in the source hash.
set -euo pipefail

BINARYEN_VERSION=133

cd "$(dirname "$0")/../.."
out=web/src/lib/markdown/build

for tool in wasm-opt wasm2js; do
  if ! "$tool" --version | grep -qE "version $BINARYEN_VERSION( |$)"; then
    echo "error: $tool must be binaryen $BINARYEN_VERSION, found: $("$tool" --version)" >&2
    exit 1
  fi
done

hash="$(cargo run -q -j 4 -p ashtwin-markdown-wasm --example source_hash)"

# Panic locations contain source paths, so without the remap the bytes depend
# on who built them. Keep the sysroot remap last.
remap="--remap-path-prefix=$HOME=~"$'\x1f'"--remap-path-prefix=$(rustc --print sysroot)=/sysroot"

# --config overrides the manifests, config files and environment. A package's
# profile table overrides the base one, so both crates get every value too.
config=(--config 'profile.release.lto="fat"' --config 'profile.release.panic="abort"')
for profile in profile.release profile.release.package.ashtwin-markdown \
  profile.release.package.ashtwin-markdown-wasm; do
  for value in opt-level=3 codegen-units=1 debug=false debug-assertions=false \
    overflow-checks=false incremental=false strip=false; do
    config+=(--config "$profile.$value")
  done
done

ASHTWIN_MARKDOWN_SOURCE_HASH="$hash" CARGO_ENCODED_RUSTFLAGS="$remap" \
  cargo build "${config[@]}" -q -j 4 --release --target wasm32-unknown-unknown \
  -p ashtwin-markdown-wasm

mkdir -p "$out"
wasm-opt -O3 --strip-debug --strip-producers \
  target/wasm32-unknown-unknown/release/markdown_wasm.wasm -o "$out/markdown.wasm"
wasm2js -O3 "$out/markdown.wasm" -o "$out/markdown.raw.js"
# wasm2js instantiates once at import, and the binding requires a fresh instance
# after a trap.
grep -q '^function asmFunc(imports) {$' "$out/markdown.raw.js"
grep -q '^var retasmFunc = asmFunc({$' "$out/markdown.raw.js"
{
  echo '// @ts-nocheck'
  awk '/^var retasmFunc = asmFunc\(\{$/ { exit } { print }' "$out/markdown.raw.js"
  echo 'export { asmFunc as instantiate };'
} > "$out/markdown.js"
rm "$out/markdown.raw.js"
echo "$hash" > "$out/source-hash"

# Writes the native tree hashes that the web tests compare both builds with.
ASHTWIN_MARKDOWN_BLESS=1 cargo test -q -j 4 -p ashtwin-markdown-wasm --test artifacts \
  the_committed_tree_hashes > /dev/null

gz() { gzip -9c "$1" | wc -c | awk '{printf "%.1f KB", $1 / 1024}'; }
echo "markdown.wasm: $(gz "$out/markdown.wasm") gzipped"
echo "markdown.js:   $(gz "$out/markdown.js") gzipped"
