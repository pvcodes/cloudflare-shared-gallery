#!/usr/bin/env bash
set -euo pipefail

# Create a web-playback rendition for large videos.
# Output: <input>.playback.mp4 (H.264/AAC, faststart) suitable for browser streaming.
#
# Usage:
#   scripts/make-playback.sh input.mp4 [output.mp4]
#
# For direct-to-R2 workflows, upload BOTH files and keep the naming convention:
#   original:  videos/<name>.mp4
#   playback:  videos/<name>.playback.mp4
# The storage scan links *.playback.mp4 to the matching original row.

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "ffmpeg is required" >&2
  exit 1
fi

in="${1:?Usage: scripts/make-playback.sh input.mp4 [output.mp4]}"
if [[ ! -f "$in" ]]; then
  echo "Input not found: $in" >&2
  exit 1
fi

if [[ "${2:-}" != "" ]]; then
  out="$2"
else
  if [[ "$in" == *.* ]]; then
    out="${in%.*}.playback.mp4"
  else
    out="${in}.playback.mp4"
  fi
fi

# 1080p cap, preserve aspect ratio, web-friendly H.264/AAC, faststart for streaming.
ffmpeg -y -i "$in" \
  -vf "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease" \
  -c:v libx264 -preset slow -crf 23 -profile:v high -level 4.1 \
  -c:a aac -b:a 128k -ac 2 \
  -movflags +faststart \
  "$out"

echo "Wrote playback rendition: $out"
