#!/usr/bin/env bash
# Captures every screen and state of the UI tests for one or more display configurations.
#
#   tools/screens/capture-all.sh [--install] [--groups a,b,c] [--classes C1,C2] <out-dir> <config>...
#
# Configurations (lm-tablet AVD; the phone ones use a 411x914 dp window):
#   phone          1080x2400 @420, light, font 1.0     tablet        native size, light, font 1.0
#   phone-dark     1080x2400 @420, dark,  font 1.0     tablet-dark   native size, dark,  font 1.0
#   phone-font2    1080x2400 @420, light, font 2.0     tablet-font2  native size, light, font 2.0
#   phone-dark-font2  dark, font 2.0                   tablet-dark-font2  native size, dark, font 2.0
#   phone-font13   1080x2400 @420, light, font 1.3     tablet-font13 native size, light, font 1.3
#   phone-small    1080x2400 @480 (360 dp wide)        tablet-upright 1600x2560 @320 (800 dp wide: rail, one pane)
# The review standard (docs/android-design.md › Review) needs the eight phone|tablet × light|dark × 1.0|2.0
# sets from one build: phone phone-dark phone-font2 phone-dark-font2 tablet tablet-dark tablet-font2
# tablet-dark-font2.
#
# Groups split the suites, because one instrumentation run over every suite kills the emulator:
#   a  Overview, Shell, Pairing, Inbox, Search, Settings, Upgrade, RemoteLive, DictationLive, Components
#   b  Conversation, Room conversation, Composer, Quotas, Push, Reply notification
#   c  Hosts, Approvals, Start
#   d  Iris Chat: conversations, voice, files, projects and tasks
# --classes runs only the named test classes (short names, e.g. InboxUiTest or InboxUiTest#emptyInbox) as
# group "x", to re-capture the screens a fix touched.
#
# --install installs app/build/outputs/apk/{debug,androidTest/debug}/*.apk first (build them with
# assembleDebug assembleDebugAndroidTest); a fresh read-only emulator needs it.
#
# Writes <out-dir>/<config>-<group>/companion-*.png and <out-dir>/run-<config>-<group>.txt via capture.sh,
# which refuses anything but an emulator ($ANDROID_SERIAL, default emulator-5554). Exits non-zero when a run
# did not end in "OK (n tests)"; the frames of the other runs are kept.
#
# Example (one emulator per configuration; up to four in parallel):
#   ANDROID_SERIAL=emulator-5556 tools/screens/capture-all.sh --install ../shots/round-2 phone phone-dark
#   tools/screens/sheets.py ../shots/round-2/phone ../shots/round-2/sheets phone 4 2 0.5
set -u
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
install=no; groups=a,b,c,d; classes=
while [ $# -gt 0 ]; do
  case "$1" in
    --install) install=yes; shift ;;
    --groups) groups=${2:?groups}; shift 2 ;;
    --classes) classes=${2:?classes}; groups=x; shift 2 ;;
    -h|--help) sed -n '2,34p' "$0"; exit 0 ;;
    --*) echo "unknown option $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
out=${1:?out dir}; shift
[ $# -gt 0 ] || { echo "name at least one configuration" >&2; exit 2; }
serial=${ANDROID_SERIAL:-emulator-5554}
case "$serial" in emulator-*) ;; *) echo "refusing to run on $serial: emulator only" >&2; exit 2 ;; esac
export ANDROID_SERIAL=$serial

pkg=io.uggs.orchestrator
group_classes() {
  local list
  case "$1" in
    a) list=OverviewUiTest,ShellUiTest,PairingUiTest,InboxUiTest,SearchUiTest,SettingsUiTest,UpgradeUiTest,RemoteLiveTest,DictationLiveTest,ComponentsUiTest ;;
    b) list=ConversationUiTest,RoomConversationUiTest,ComposerUiTest,QuotasUiTest,PushUiTest,ReplyNotificationTest ;;
    c) list=HostsUiTest,ApprovalsUiTest,StartUiTest ;;
    d) list=ChatUiTest,ChatVoiceUiTest,ChatFilesUiTest,ChatPlacesUiTest ;;
    x) list=$classes ;;
    *) echo "unknown group $1" >&2; return 1 ;;
  esac
  local IFS=, c result=
  for c in $list; do result="${result:+$result,}$pkg.$c"; done
  echo "$result"
}

display_for() {
  case "$1" in
    phone) echo "1080x2400 420 1.0 no" ;;
    phone-dark) echo "1080x2400 420 1.0 yes" ;;
    phone-font2) echo "1080x2400 420 2.0 no" ;;
    phone-font13) echo "1080x2400 420 1.3 no" ;;
    phone-dark-font2) echo "1080x2400 420 2.0 yes" ;;
    phone-small) echo "1080x2400 480 1.0 no" ;;
    tablet) echo "- - 1.0 no" ;;
    tablet-dark) echo "- - 1.0 yes" ;;
    tablet-font2) echo "- - 2.0 no" ;;
    tablet-font13) echo "- - 1.3 no" ;;
    tablet-dark-font2) echo "- - 2.0 yes" ;;
    tablet-upright) echo "1600x2560 320 1.0 no" ;;
    *) echo "unknown configuration $1" >&2; return 1 ;;
  esac
}

if [ "$install" = yes ]; then
  for apk in "$root"/app/build/outputs/apk/debug/app-debug.apk "$root"/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk; do
    [ -f "$apk" ] || { echo "missing $apk: run assembleDebug assembleDebugAndroidTest" >&2; exit 2; }
    adb -s "$serial" install -r -t "$apk" >/dev/null || { echo "install of $apk failed" >&2; exit 1; }
  done
fi

status=0
for config in "$@"; do
  display=$(display_for "$config") || exit 2
  read -r size density font night <<<"$display"
  IFS=, read -r -a glist <<<"$groups"
  for g in "${glist[@]}"; do
    cls=$(group_classes "$g") || exit 2
    echo "== $config-$g on $serial"
    "$here/capture.sh" "$out" "$config-$g" "$size" "$density" "$font" "$night" "$cls"
    grep -q '^OK (' "$out/run-$config-$g.txt" || { echo "run $config-$g did not pass: $out/run-$config-$g.txt" >&2; status=1; }
  done
done
exit $status
