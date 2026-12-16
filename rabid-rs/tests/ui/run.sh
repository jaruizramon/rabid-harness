#!/usr/bin/env bash
# Run every UI test script offscreen against a throwaway session.
#   tests/ui/run.sh [script.txt…]      (default: all tests/ui/*.txt)
# Screenshots land in $OUT (default: a temp dir). Exits non-zero if a check fails.
set -u
cd "$(dirname "$0")/../.."
OUT=${OUT:-$(mktemp -d)}
HOME_DIR=$(mktemp -d)
CWD=${CWD:-$(mktemp -d)}
cargo build -q -p rabid-cli || exit 2
status=0
[ $# -gt 0 ] || set -- tests/ui/*.txt
for script in "$@"; do
	[ -f "$script" ] || continue
	name=$(basename "$script" .txt)
	mkdir -p "$OUT/$name"
	resolved="$OUT/$name/steps.txt"
	sed -e "s#{out}#$OUT/$name#g" -e "s#{root}#$PWD#g" "$script" > "$resolved"
	echo "== $name"
	RABID_HOME="$HOME_DIR" timeout 300 ./target/debug/rabid-rs "$CWD" --script "$resolved" -- --no-session 2>&1 \
		| sed 's/\x1b\[[0-9;]*m//g' | grep -E "script: " | sed 's/.*script: /  /'
	code=${PIPESTATUS[0]}
	[ "$code" -eq 0 ] || { echo "  -> exit $code"; status=1; }
done
echo "screenshots: $OUT"
exit $status
