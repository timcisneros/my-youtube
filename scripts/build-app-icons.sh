#!/bin/sh
# Regenerate the checked-in install icons from the original vector with librsvg.
set -eu
cd "$(dirname "$0")/../public"

render() {
  size=$1
  mark=$2
  output=$3
  shift 3
  inset=$(( (size - mark) / 2 ))
  rsvg-convert --page-width "$size" --page-height "$size" \
    --width "$mark" --height "$mark" --left "$inset" --top "$inset" \
    --output "$output" "$@" favicon.svg
}

# Leave about 12% on each side. The OS supplies the tile's corner mask.
# Use the same geometry for the alternative high-contrast installation.
render_pair() {
  render "$1" "$2" "$3" --background-color white
  render "$1" "$2" "install/tinted/$3" --background-color black --stylesheet /dev/stdin <<'CSS'
path:first-of-type { fill: white !important; }
path:last-of-type { fill: black !important; }
CSS
}

render_pair 180 138 apple-touch-icon.png
render_pair 192 146 icon-192.png
render_pair 512 392 icon-512.png

# Keep the whole mark inside the central 80% diameter on adaptive launchers.
render 512 340 icon-maskable-512.png --background-color white
