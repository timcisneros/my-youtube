#!/bin/sh
# Fetch the published PNGs without redrawing, recoloring or resampling them.
# The app serves the checked-in files locally. This is a maintainer-only refresh.
set -eu
cd "$(dirname "$0")/../public"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Apple lookup ID 544007664, bundle com.google.ios.youtube (Google LLC).
apple='https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/cf/ba/d3/cfbad38b-4063-8c53-7905-955799cb51fa/logo_youtube_2024_q4_color-0-0-1x_U007emarketing-0-0-0-7-0-0-0-85-220.png'
# Additional icon purposes from https://www.youtube.com/manifest.webmanifest.
google='https://www.gstatic.com/youtube/img'
fetch_icon() {
  curl --fail --silent --show-error --location --proto '=https' --max-time 30 "$2" -o "$tmp/$1"
  # Apple CDN responses can have different metadata with identical pixels.
  # Check decoded RGBA but keep the downloaded bytes intact.
  magick "$tmp/$1" -depth 8 "rgba:$tmp/pixels"
  printf '%s  %s\n' "$3" "$tmp/pixels" | sha256sum -c -
  if [ -f "$1" ]; then
    magick "$1" -depth 8 "rgba:$tmp/current"
    if cmp -s "$tmp/current" "$tmp/pixels"; then cp "$1" "$tmp/$1"; fi
  fi
}

fetch_icon apple-touch-icon.png "$apple/180x180bb.png" ce5458e2a67a93e8c703e73f5f328759471b32bc3e203ea78d9f7c14c7d08177
fetch_icon icon-192.png "$apple/192x192bb.png" 809ffded3747fc0df082b31e9b2981640d39575a769ec8e592ebe3bcca341cf4
fetch_icon icon-512.png "$apple/512x512bb.png" 9d1503ddcd4f7b92ff01dc27c53454e473cd4a9395acc7613ca9e15d868a6037
fetch_icon favicon-192.png "$google/branding/favicon/favicon_192x192_v2.png" 305ef2aa059ca8f5575f4368c3d995959768fb162fbd0e7059bf765b087a4e1e
fetch_icon icon-maskable-512.png "$google/web/maskable/logo_512x512.png" f22537966b3b22db0ea872df12e5df3f54e994cf9821d21219dcc541def03549
fetch_icon icon-monochrome-512.png "$google/web/monochrome/logo_512x512.png" 77886538ed83f66a7f78d8c5e01d1f92b1935b7093d2f7a79f7b50b97a1a811f
cp "$tmp/apple-touch-icon.png" "$tmp/apple-touch-icon-precomposed.png"
cp "$tmp"/*.png .
