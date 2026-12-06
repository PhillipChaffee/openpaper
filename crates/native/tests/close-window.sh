#!/usr/bin/env bash
# Start the real desktop executable, then close only its process or X11 window.
set -euo pipefail

report_manager_state() {
	local status=0
	if kill -0 "$manager" 2>/dev/null; then
		echo "Openbox PID $manager is still running on display $DISPLAY" >&2
	else
		wait "$manager" || status=$?
		echo "Openbox PID $manager exited with status $status on display $DISPLAY" >&2
	fi
	printf 'Openbox output lines, stdout %s and stderr %s\n' "$(wc -l <"$manager_log/stdout")" "$(wc -l <"$manager_log/stderr")" >&2
	awk '
		/Failed to open the display/ { print "Openbox could not open the X11 display." }
		/[Aa] (window manager|WM) is already running/ { print "Another window manager was already running." }
		/X connection .* broken/ { print "Openbox lost its X11 connection." }
	' "$manager_log/stdout" "$manager_log/stderr" >&2
}

window_manager_is_ready() {
	local support
	support=$(LC_ALL=C xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null |
		awk '/^_NET_SUPPORTING_WM_CHECK\(WINDOW\): window id # 0x[[:xdigit:]]+$/ && $NF != "0x0" { print $NF }') || return 1
	[[ -n "$support" ]] &&
		LC_ALL=C xprop -id "$support" _NET_SUPPORTING_WM_CHECK 2>/dev/null |
		awk -v support="$support" '$NF == support { found = 1 } END { exit !found }' &&
		wmctrl -lp >/dev/null 2>&1
}

report_linux_state() {
	echo "Private X11 display $DISPLAY after ${SECONDS}s; reader PID $reader, Openbox PID $manager" >&2
	report_manager_state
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
reader=''
manager=''
manager_log=''
trap '
	if [[ -n ${reader:-} ]]; then kill "$reader" 2>/dev/null || true; fi
	if [[ -n ${manager:-} ]]; then kill "$manager" 2>/dev/null || true; fi
	if [[ -n ${manager_log:-} ]]; then
		rm -f -- "$manager_log/stdout" "$manager_log/stderr"
		rmdir -- "$manager_log"
	fi
' EXIT
if [[ "$platform" == Linux ]]; then
	if [[ "$1" != --private-display ]]; then
		export GDK_BACKEND=x11
		# The test and coverage gates can choose the same display before
		# Xvfb starts. Share a lock on this script until the display is ready.
		exec {display_lock}<"$0"
		if ! flock -x -w 10 "$display_lock"; then
			echo "Could not obtain the private X11 display startup lock" >&2
			exit 1
		fi
		# Keep the server active between the geometry check and Openbox's connection.
		exec xvfb-run -a --server-args='-screen 0 1280x1024x24 -noreset' \
			dbus-run-session -- bash "$0" --private-display "$display_lock" "$1"
	fi
	display_lock=$2
	shift 2
	xdotool getdisplaygeometry >/dev/null
	flock -u "$display_lock"
	exec {display_lock}<&-

	manager_log=$(mktemp -d)
	openbox >"$manager_log/stdout" 2>"$manager_log/stderr" &
	manager=$!
	for ((attempt = 0; attempt < 100; attempt++)); do
		if ! kill -0 "$manager" 2>/dev/null; then break; fi
		if window_manager_is_ready; then break; fi
		sleep 0.1
	done
	if ((attempt == 100)) || ! kill -0 "$manager" 2>/dev/null; then
		echo "No ready Openbox window manager on display $DISPLAY" >&2
		report_manager_state
		exit 1
	fi
fi
"$1" &
reader=$!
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
	# Window manager readiness and mapping share the startup wait budget.
	for (( ; attempt < 100; attempt++)); do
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
