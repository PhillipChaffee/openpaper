#!/usr/bin/env bash
# Start the real desktop executable, then close only its process or X11 window.
set -euo pipefail
report_linux_state() {
	echo "Private X11 display $DISPLAY after ${SECONDS}s; reader PID $reader, Openbox PID $manager" >&2
	ps -o pid,ppid,stat,etime,time,wchan:24,comm -p "$reader,$manager" --ppid "$reader" >&2 || true
	echo "Desktop portal session-bus ownership:" >&2
	gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
		--method org.freedesktop.DBus.NameHasOwner org.freedesktop.portal.Desktop >&2 || true
	wmctrl -m | awk '/^Name:/ { print "Window manager:", $2 }' >&2 || true
	wmctrl -lp | awk '{ print "Managed window:", $1, "PID:", $3 }' >&2 || true
	# Search the private display for reader-owned windows, including unmapped ones.
	xdotool search --pid "$reader" | awk '{ print "Reader X window:", $1 }' >&2 || true
	# A window without PID metadata cannot be attributed to the reader.
	echo "Private X11 tree (window ownership undetermined):" >&2
	xwininfo -root -tree 2>/dev/null | awk '$1 ~ /^0x[[:xdigit:]]+$/ { print $1 }' |
		while read -r window; do
			xwininfo -id "$window" -stats 2>/dev/null |
				awk -v id="$window" '$1 == "Map" && $2 == "State:" && $3 ~ /^(IsViewable|IsUnviewable|IsUnMapped)$/ { print id, $3 }' || true
		done >&2 || true
}

platform=$(uname -s)
if [[ "$platform" == Linux ]]; then
	if [[ "$1" != --private-display ]]; then
		export GDK_BACKEND=x11
		exec xvfb-run -a dbus-run-session -- bash "$0" --private-display "$1"
	fi
	shift
	xdotool getdisplaygeometry >/dev/null
	openbox >/dev/null 2>&1 &
	manager=$!
fi
"$1" &
reader=$!
trap '
	kill "$reader" 2>/dev/null || true
	if [[ -n ${manager:-} ]]; then kill "$manager" 2>/dev/null || true; fi
' EXIT
if [[ "$platform" == Darwin ]]; then
	osascript -l JavaScript - "$reader" <<'JXA'
ObjC.import('AppKit');
function run(args) {
    const pid = Number(args[0]);
    for (let attempt = 0; attempt < 100; attempt++) {
        const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
        if (app && app.isFinishedLaunching && app.terminate) return;
        delay(0.1);
    }
    throw Error('Reader did not accept normal termination');
}
JXA
else
	id=''
	for _ in {1..100}; do
		if ! kill -0 "$reader" 2>/dev/null; then
			status=0
			wait "$reader" || status=$?
			echo "Reader PID $reader exited with status $status before mapping a window" >&2
			report_linux_state
			exit 1
		fi
		windows=$(wmctrl -lp 2>/dev/null || true)
		id=$(awk -v reader="$reader" '$3 == reader { print $1; exit }' <<<"$windows")
		if [[ -n "$id" ]]; then
			wmctrl -ic "$id"
			break
		fi
		sleep 0.1
	done
	if [[ -z "$id" ]]; then
		echo "No reader window for PID $reader on display $DISPLAY" >&2
		report_linux_state
		exit 1
	fi
fi
for _ in {1..100}; do
	if ! kill -0 "$reader" 2>/dev/null; then
		wait "$reader"
		exit $?
	fi
	sleep 0.1
done
if [[ "$platform" == Linux ]]; then report_linux_state; fi
echo "Reader PID $reader did not exit after its normal close request" >&2
exit 1
