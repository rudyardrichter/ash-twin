#!/usr/bin/env bash
# Junicode isn't on npm, so the cut is checked in under src/lib/fonts/junicode.
#
# The input is webfiles/JunicodeVF-Roman.woff2 in a checkout of
# github.com/psb1558/Junicode-font; pass its OFL.txt's directory as $2 to
# refresh the license copy.
set -euo pipefail

src=${1:?path to JunicodeVF-Roman.woff2}
out=$(cd "$(dirname "$0")/.." && pwd)/src/lib/fonts/junicode
ft=(uvx --from 'fonttools[woff]' fonttools)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# No cyrillic subset; Junicode has no Cyrillic letters.
subsets=(
	'greek|U+0370-0377,U+037A-037F,U+0384-038A,U+038C,U+038E-03A1,U+03A3-03FF'
	'vietnamese|U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB'
	'latin-ext|U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF'
	'latin|U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD'
)

mkdir -p "$out/files"
rm -f "$out/files"/*.woff2
for weight in 400 600; do
	# `ENLA` is Junicode's Enlarge axis; its taller minuscules look like a defect in prose.
	"${ft[@]}" varLib.instancer -q --no-recalc-timestamp "$src" "wght=$weight" wdth=100 ENLA=0 \
		-o "$tmp/$weight.woff2"
	css="$out/$weight.css"
	: >"$css"
	for entry in "${subsets[@]}"; do
		name=${entry%%|*}
		range=${entry#*|}
		file="junicode-$name-$weight-normal.woff2"
		# Name IDs 13 and 14 are the OFL notice, which the default --name-IDs drops.
		"${ft[@]}" subset "$tmp/$weight.woff2" "--unicodes=$range" \
			--flavor=woff2 --no-hinting --no-recalc-timestamp --name-IDs=0,1,2,3,4,5,6,13,14 \
			"--output-file=$out/files/$file"
		cat >>"$css" <<CSS
@font-face {
  font-family: 'Junicode';
  font-style: normal;
  font-display: swap;
  font-weight: $weight;
  src: url(./files/$file) format('woff2');
  unicode-range: $range;
}

CSS
	done
done
[ $# -ge 2 ] && cp "$2/OFL.txt" "$out/OFL.txt"
ls -l "$out/files"
