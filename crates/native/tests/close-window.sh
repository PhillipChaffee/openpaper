#!/usr/bin/env bash
# Start the real desktop executable, then close only its process or X11 window.
set -euo pipefail
platform=$(uname -s)
if [[ "$platform" == Linux ]]; then
	if [[ "$1" != --private-display ]]; then
		exec xvfb-run -a dbus-run-session -- bash "$0" --private-display "$1"
	fi
	shift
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
		wmctrl -m >&2 || true
		wmctrl -lp >&2 || true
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
echo "Reader PID $reader did not exit after its normal close request" >&2
exit 1
