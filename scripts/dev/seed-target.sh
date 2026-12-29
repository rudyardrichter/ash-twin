#!/bin/bash
set -u

root="$(cd "$(dirname "$0")/../.." && pwd)"
[ "$(uname)" = Darwin ] || exit 0
[ ! -e "$root/target" ] || exit 0

dev="$root/.dev"
lock="$dev/seed.lock"
mkdir -p "$dev"
if [ -n "$(find "$lock" -maxdepth 0 -mmin +3 2>/dev/null)" ]; then
	rmdir "$lock"
fi
if ! mkdir "$lock" 2>/dev/null; then
	# Delay the caller's cargo command until the other seed finishes or the wait times out.
	i=0
	while [ -d "$lock" ] && [ "$i" -lt 110 ]; do
		sleep 1
		i=$((i + 1))
	done
	exit 0
fi
tmp="$dev/seed.$$"
trap 'rm -rf "$tmp"; rmdir "$lock"' EXIT
find "$dev" -maxdepth 1 -name 'seed.[0-9]*' -mmin +5 -exec rm -rf {} +
[ ! -e "$root/target" ] || exit 0

meta=$(cd "$root" && cargo metadata --no-deps --frozen --format-version 1 2>/dev/null) || exit 0
crates=$(printf '%s' "$meta" | jq -r '.packages[].name')
bins=$(printf '%s' "$meta" | jq -r '.packages[].targets[] | select(.kind | index("bin")) | .name')
[ -n "$crates" ] || exit 0

candidates=$(git -C "$root" worktree list --porcelain | while read -r key path; do
	t="$path/target"
	[ "$key" = worktree ] && [ "$t" != "$root/target" ] && [ ! -L "$t" ] && [ -d "$t/debug/deps" ] || continue
	printf '%s\t%s\n' "$(du -sk "$t/debug" | cut -f1)" "$t"
done | sort -rn | cut -f2-)

# Clones a profile dir under Cargo's locks, so a build there can't change it
# mid-copy.
clone() {
	perl -e 'use Fcntl ":flock"; $^F = 1023; my $d = shift;
		for (".cargo-lock", ".cargo-build-lock") {
			open my $f, "<", "$d/$_" or next; flock($f, LOCK_EX | LOCK_NB) or exit 1; push @h, $f;
		}
		exec @ARGV or exit 1' "$1" cp -cRp "$1" "$2" 2>/dev/null
}

src=""
while IFS= read -r t; do
	[ -n "$t" ] || continue
	rm -rf "$tmp"
	mkdir "$tmp"
	[ ! -L "$t/debug" ] && clone "$t/debug" "$tmp/debug" || continue
	if [ -d "$t/release" ] && [ ! -L "$t/release" ] && ! clone "$t/release" "$tmp/release"; then
		rm -rf "$tmp/release"
	fi
	src=$t
	break
done <<EOF
$candidates
EOF
if [ -z "$src" ]; then
	[ -z "$candidates" ] || echo "every sibling target/ is busy: building from scratch" >&2
	exit 0
fi

rm -rf "$tmp"/*/incremental
# With a kept fingerprint, Cargo reuses the sibling's build of a path crate.
for c in $crates; do
	rm -rf "$tmp"/*/.fingerprint/"$c"-*
done
for b in $bins; do
	rm -f "$tmp"/*/"$b" "$tmp"/*/"$b".d
done
# Cargo only excludes a target/ from backups when it creates it.
tmutil addexclusion "$tmp" >/dev/null 2>&1
cp -p "$src/CACHEDIR.TAG" "$tmp/" 2>/dev/null
if perl -e 'rename $ARGV[0], $ARGV[1] or exit 1' "$tmp" "$root/target"; then
	echo "seeded target/ from $src" >&2
fi
exit 0
