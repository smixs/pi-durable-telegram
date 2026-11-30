#!/usr/bin/env bash
# TLC on the main model and every mutant. Each .cfg starts with "\* EXPECT: pass" or "\* EXPECT: <invariant>":
# the main model must find no error, a mutant must break exactly the named invariant or property.
# Exit 0 only when every run ends as expected. Run on the ora stand only (law of 08.11).
# ORA-TLC-LOCK (pi 09.11): java starts only on ora and only while this script holds one of the shared
# slots ~/ci/locks/tlc-1.lock or tlc-2.lock (flock). Not ora -> rc=2; no slot within TLC_LOCK_WAIT s -> rc=75.
# The slot is held for all runs (main model and mutants, one after another) and is released on exit or signal.
set -uo pipefail
cd "$(dirname "$0")"
JAVA=${JAVA:-$HOME/jdk-25/bin/java}
JAR=${TLA_JAR:-$HOME/.local/share/tla/tla2tools.jar}
WORKERS=${WORKERS:-2}
LOCK_DIR=${TLC_LOCK_DIR:-$HOME/ci/locks}
LOCK_WAIT=${TLC_LOCK_WAIT:-1800}
case "$WORKERS" in ''|*[!0-9]*|0) WORKERS=2 ;; esac
[ "$WORKERS" -gt 2 ] && WORKERS=2
case "$LOCK_WAIT" in ''|*[!0-9]*) LOCK_WAIT=1800 ;; esac

host=$(hostname 2>/dev/null); host=${host%%.*}
if [ "$host" != ora ] || [ ! -f "$LOCK_DIR/tlc-1.lock" ] || [ ! -f "$LOCK_DIR/tlc-2.lock" ]; then
	echo "TLC только на ora под замком (ORA-TLC-LOCK): host=${host:-?}, $LOCK_DIR/tlc-{1,2}.lock не найдены или не ora; java не запускалась" >&2
	exit 2
fi

# Open the slot files read-only: never create, truncate or replace them.
exec 8<"$LOCK_DIR/tlc-1.lock" 9<"$LOCK_DIR/tlc-2.lock" || { echo "ORA-TLC-LOCK: слоты в $LOCK_DIR не открываются; java не запускалась" >&2; exit 2; }
slot=
deadline=$(( $(date +%s) + LOCK_WAIT ))
while :; do
	if flock -n 8; then slot=1; exec 9<&-; break; fi
	if flock -n 9; then slot=2; exec 8<&-; break; fi
	[ "$(date +%s)" -ge "$deadline" ] && break
	sleep 1
done
if [ -z "$slot" ]; then
	echo "ORA-TLC-LOCK: оба слота $LOCK_DIR/tlc-{1,2}.lock заняты дольше ${LOCK_WAIT} с; отказ, java не запускалась" >&2
	exit 75
fi
echo "lock: взят $LOCK_DIR/tlc-$slot.lock (pid $$)"

child=
on_signal() {
	[ -n "$child" ] && kill -TERM "$child" 2>/dev/null && wait "$child" 2>/dev/null
	echo "прервано сигналом $1; замок $LOCK_DIR/tlc-$slot.lock отпущен" >&2
	exit "$2"
}
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM
trap 'on_signal HUP 129' HUP

OUT=${OUT:-$(mktemp -d)}
mkdir -p "$OUT"
fail=0
for cfg in HistoryIndex.cfg mutants/*.cfg; do
	expect=$(sed -n 's/^\\\* EXPECT: *//p' "$cfg" | head -1)
	name=$(basename "$cfg" .cfg)
	log="$OUT/$name.log"
	start=$(date +%s)
	# java runs in the background so a signal reaches the trap at once; it inherits the slot fd,
	# so the slot stays taken for as long as any java of ours is alive.
	nice -n 10 "$JAVA" -XX:+UseParallelGC -Xmx2g -cp "$JAR" tlc2.TLC -workers "$WORKERS" \
		-metadir "$OUT/meta-$name" -config "$cfg" HistoryIndex.tla >"$log" 2>&1 &
	child=$!
	wait "$child"
	rc=$?
	child=
	secs=$(( $(date +%s) - start ))
	rm -rf "$OUT/meta-$name"
	states=$(grep -Eo '[0-9,]+ distinct states found' "$log" | tail -1)
	violated=$(grep -Eo '(Invariant|Action property|Temporal properties?) [A-Za-z]+ (is|was) violated' "$log" | head -1 | awk '{print $(NF-2)}')
	if [ "$expect" = "pass" ]; then
		if [ $rc -eq 0 ] && grep -q "No error has been found" "$log"; then verdict=OK; else verdict=UNEXPECTED; fi
		echo "$name: expect pass -> rc=$rc ${violated:+violated=$violated }states=[$states] ${secs}s $verdict"
	else
		if [ "$violated" = "$expect" ]; then verdict="OK (RED)"; else verdict=UNEXPECTED; fi
		echo "$name: expect $expect -> rc=$rc violated=${violated:-none} states=[$states] ${secs}s $verdict"
	fi
	[ "$verdict" = UNEXPECTED ] && fail=1
done
echo "logs: $OUT"
exit $fail
