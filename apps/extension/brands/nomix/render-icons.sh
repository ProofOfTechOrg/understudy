#!/usr/bin/env bash
# Draws public/icon-*.png from logo.svg with ImageMagick 6 or 7.
set -euo pipefail

brand="$(dirname "$(realpath "$0")")"
magick="$(command -v magick || command -v convert)"

# The tile is rasterized at 1024px (96 dpi x 32, for the 32-unit viewBox) and
# scaled down, which keeps its corners smooth at 16px.
render() {
  local tile="$1" canvas="$2"
  "$magick" -background none -density 3072 "$brand/logo.svg" \
    -filter Lanczos -resize "${tile}x${tile}" \
    -gravity center -extent "${canvas}x${canvas}" \
    -strip -depth 8 "PNG32:$brand/public/icon-${canvas}.png"
}

render 16 16
render 32 32
render 48 48
# Chrome Web Store icons carry 16px of transparent space around a 96px tile.
render 96 128
