#!/bin/bash
# Encode synthetic frames with the native worker. No desktop or network.
set -euo pipefail
cd "$(dirname "$0")/.."
make -s -C native/desktop build/video-size
fixture=native/desktop/build/video-size
unset SDN_VIDEO_CAP
frame=$(mktemp)
trap 'rm -f "$frame"' EXIT
check() {
    local actual
    "$fixture" "$1" "$2" > "$frame"
    actual=$(ffprobe -v error -f h264 -show_entries stream=width,height,level -of csv=p=0 "$frame")
    echo "${SDN_VIDEO_CAP:-default} $1 x $2 -> $actual ($(stat -c %s "$frame") bytes)"
    [[ $actual == "$3" ]]
}
check 5297 1490 1280,360,31
SDN_VIDEO_CAP=1280 check 5297 1490 1280,360,31
SDN_VIDEO_CAP=1920 check 5297 1490 1920,540,32
SDN_VIDEO_CAP=2560 check 5297 1490 2560,720,40
SDN_VIDEO_CAP=2560 check 1490 5297 720,2560,40
SDN_VIDEO_CAP=2560 check 1920 1080 2560,1440,50
SDN_VIDEO_CAP=3072 check 5297 1490 3072,864,50
SDN_VIDEO_CAP=3072 check 1920 1080 3072,1728,50
SDN_VIDEO_CAP=3840 check 5297 1490 3840,1080,50
if SDN_VIDEO_CAP=4096 "$fixture" >/dev/null; then exit 1; fi
