#!/usr/bin/env bash
# Captures the connected UI tests' screenshots in one display configuration.
# capture-all.sh runs this for named configurations and test groups; sheets.py turns frames into contact sheets.
#
#   tools/screens/capture.sh <out-dir> <name> [size|-] [density|-] [font-scale] [night yes|no] [test classes]
#
# Examples (emulator only; never a real phone):
#   tools/screens/capture.sh ../design-rounds/round-1 tablet-light
#   tools/screens/capture.sh ../design-rounds/round-1 phone-dark 1080x2400 420 1.0 yes
#   tools/screens/capture.sh ../design-rounds/round-1 phone-font2 1080x2400 420 2.0 no
#
# Installs nothing: build and install the app and test APKs first (assembleDebug, assembleDebugAndroidTest).
# Writes <out-dir>/<name>/companion-*.png and <out-dir>/run-<name>.txt, then resets size, density, font
# scale and night mode. The notification permission is revoked first so the pairing step is captured too.
set -u
serial=${ANDROID_SERIAL:-emulator-5554}
case "$serial" in emulator-*) ;; *) echo "refusing to run on $serial: emulator only" >&2; exit 2 ;; esac
out=${1:?out dir}; name=${2:?name}; size=${3:--}; density=${4:--}; font=${5:-1.0}; night=${6:-no}
classes=${7:-io.uggs.orchestrator.PairingUiTest,io.uggs.orchestrator.SettingsUiTest,io.uggs.orchestrator.ShellUiTest}
adb=(adb -s "$serial")

reset() {
  "${adb[@]}" shell wm size reset
  "${adb[@]}" shell wm density reset
  "${adb[@]}" shell settings put system font_scale 1.0
  "${adb[@]}" shell cmd uimode night no >/dev/null
}
trap reset EXIT

"${adb[@]}" shell rm -f '/data/local/tmp/companion-*.png' '/data/local/tmp/companion-*.targets.txt'
[ "$size" != "-" ] && "${adb[@]}" shell wm size "$size"
[ "$density" != "-" ] && "${adb[@]}" shell wm density "$density"
"${adb[@]}" shell settings put system font_scale "$font"
"${adb[@]}" shell cmd uimode night "$night" >/dev/null
"${adb[@]}" shell pm revoke io.uggs.orchestrator android.permission.POST_NOTIFICATIONS 2>/dev/null || true
sleep 2

mkdir -p "$out/$name"
# TOUCH_TARGETS=report measures the touch targets without failing the tests (default: a frame with one under 48 dp fails).
extra=(); [ "${TOUCH_TARGETS:-}" = report ] && extra=(-e touchTargets report)
"${adb[@]}" shell am instrument -w "${extra[@]}" -e class "$classes" io.uggs.orchestrator.test/androidx.test.runner.AndroidJUnitRunner > "$out/run-$name.txt" 2>&1
tail -n 3 "$out/run-$name.txt"
for f in $("${adb[@]}" shell ls /data/local/tmp/ | tr -d '\r' | grep -E '^companion-.*\.(png|targets\.txt)$'); do
  "${adb[@]}" pull "/data/local/tmp/$f" "$out/$name/" >/dev/null 2>&1
done
echo "$(ls "$out/$name" | grep -c "\.png$") screenshots in $out/$name"
# Must-fix 9: each frame's touch-target measurement (<frame>.targets.txt, first line "<n> below 48.0 dp").
echo "$(cat "$out/$name"/*.targets.txt 2>/dev/null | grep -c "^[1-9][0-9]* below") frames with touch targets below 48 dp"
