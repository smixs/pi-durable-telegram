#!/usr/bin/env bash
# ORA-TLC-LOCK self-test for docs/formal/history/check.sh. Runs on ora in seconds and never starts TLC:
# JAVA is replaced by a stub that only records its start, so a bug cannot launch a real model run.
# (a) both slots busy, TLC_LOCK_WAIT=3 -> rc=75, java not started;
# (b) not ora (hostname shim / missing lock dir) -> rc=2, java not started;
# (c) a free slot -> "lock: взят" printed, java starts only after it, SIGTERM stops the run and frees the slot.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
LOCK_DIR=${TLC_LOCK_DIR:-$HOME/ci/locks}
T=$(mktemp -d)
holders=()
cleanup() {
	for p in "${holders[@]}"; do pkill -P "$p" 2>/dev/null; kill "$p" 2>/dev/null; done
	[ -n "${cpid:-}" ] && kill "$cpid" 2>/dev/null
	rm -rf "$T"
}
trap cleanup EXIT
mkdir -p "$T/bin" "$T/mark"
cat >"$T/java-stub" <<EOF
#!/usr/bin/env bash
echo "\$\$" >"$T/mark/started.\$\$"
exec sleep \${STUB_SLEEP:-0}
EOF
chmod +x "$T/java-stub"
pass=0; failn=0
ok() { echo "PASS $1"; pass=$((pass + 1)); }
bad() { echo "FAIL $1"; failn=$((failn + 1)); }
started() { ls "$T/mark" | grep -c started; }
ours_tla() { pgrep -f "tla2tools.*$T" | grep -v "^$$\$" || true; }

# (a) both slots busy -> rc=75, no java
for n in 1 2; do
	flock -o -n "$LOCK_DIR/tlc-$n.lock" sleep 20 &
	holders+=($!)
done
sleep 0.5
busy=0
for n in 1 2; do flock -n "$LOCK_DIR/tlc-$n.lock" true || busy=$((busy + 1)); done
if [ "$busy" -ne 2 ]; then
	bad "(a) не удалось занять оба слота (занято $busy из 2)"
else
	t0=$(date +%s)
	out=$(TLC_LOCK_WAIT=3 JAVA="$T/java-stub" TLA_JAR="$T/tla2tools.jar" OUT="$T/out-a" bash "$here/check.sh" 2>&1); rc=$?
	dt=$(( $(date +%s) - t0 ))
	echo "  (a) rc=$rc за ${dt}s: $out"
	if [ $rc -eq 75 ] && [ "$(started)" -eq 0 ] && [ -z "$(ours_tla)" ]; then ok "(a) оба слота заняты -> rc=75, java не стартовал"; else bad "(a) rc=$rc started=$(started) pgrep=[$(ours_tla)]"; fi
fi
for p in "${holders[@]}"; do pkill -P "$p" 2>/dev/null; kill "$p" 2>/dev/null; done
wait 2>/dev/null; holders=()

# (b) not ora -> rc=2, no java
printf '#!/bin/sh\necho majmini.lan\n' >"$T/bin/hostname"; chmod +x "$T/bin/hostname"
out=$(PATH="$T/bin:$PATH" JAVA="$T/java-stub" TLA_JAR="$T/tla2tools.jar" OUT="$T/out-b" bash "$here/check.sh" 2>&1); rc1=$?
echo "  (b1) hostname=majmini rc=$rc1: $out"
out=$(TLC_LOCK_DIR="$T/no-locks" JAVA="$T/java-stub" TLA_JAR="$T/tla2tools.jar" OUT="$T/out-b" bash "$here/check.sh" 2>&1); rc2=$?
echo "  (b2) нет ~/ci/locks rc=$rc2: $out"
if [ $rc1 -eq 2 ] && [ $rc2 -eq 2 ] && [ "$(started)" -eq 0 ]; then ok "(b) не ora -> rc=2, java не стартовал"; else bad "(b) rc1=$rc1 rc2=$rc2 started=$(started)"; fi

# (c) free slot -> lock taken, then java; SIGTERM frees the slot
STUB_SLEEP=30 TLC_LOCK_WAIT=120 JAVA="$T/java-stub" TLA_JAR="$T/tla2tools.jar" OUT="$T/out-c" bash "$here/check.sh" >"$T/c.log" 2>&1 &
cpid=$!
for _ in $(seq 1 250); do grep -q '^lock: взят' "$T/c.log" && [ "$(started)" -ge 1 ] && break; kill -0 "$cpid" 2>/dev/null || break; sleep 0.5; done
line=$(grep '^lock: взят' "$T/c.log")
slotf=$(echo "$line" | grep -Eo '[^ ]+/tlc-[12]\.lock')
first=$(head -1 "$T/c.log")
held=no; [ -n "$slotf" ] && ! flock -n "$slotf" true && held=yes
kill -TERM "$cpid"; t0=$(date +%s); wait "$cpid"; rc=$?; dt=$(( $(date +%s) - t0 )); cpid=
sleep 0.3
stub_alive=0; for f in "$T"/mark/started.*; do [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null && stub_alive=1; done
freed=no; [ -n "$slotf" ] && flock -n "$slotf" true && freed=yes
echo "  (c) $line; первая строка вывода: [$first]; java-заглушек стартовало: $(started); слот держался во время прогона: $held"
echo "  (c) SIGTERM -> rc=$rc за ${dt}s; заглушка жива: $stub_alive; слот свободен после: $freed; $(tail -1 "$T/c.log")"
if [ -n "$line" ] && [ "$first" = "$line" ] && [ "$(started)" -eq 1 ] && [ "$held" = yes ] && [ $rc -eq 143 ] && [ "$dt" -le 3 ] && [ $stub_alive -eq 0 ] && [ "$freed" = yes ]; then
	ok "(c) свободный слот -> замок взят до java, прерывание отпускает замок"
else
	bad "(c) см. строки выше"
fi

echo "итог: PASS=$pass FAIL=$failn"
[ $failn -eq 0 ] && [ $pass -eq 3 ]
