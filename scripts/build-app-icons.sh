#!/bin/sh
# Regenerate the checked-in install icons from the original vector with librsvg.
set -eu
cd "$(dirname "$0")/../public"

render() {
  size=$1
  mark=$2
  inset=$(( (size - mark) / 2 ))
  rsvg-convert --background-color white --page-width "$size" --page-height "$size" \
    --width "$mark" --height "$mark" --left "$inset" --top "$inset" \
    --output "$3" favicon.svg
}

# Leave about 12% on each side. The OS supplies the tile's corner mask.
render 180 138 apple-touch-icon.png
render 192 146 icon-192.png
render 512 392 icon-512.png
# Keep the whole mark inside the central 80% diameter on adaptive launchers.
render 512 340 icon-maskable-512.png
