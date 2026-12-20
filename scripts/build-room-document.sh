#!/usr/bin/env bash
# Compile the Ready Room document helper to .ready-room/read-document.
# macOS only, via /usr/bin/swiftc. Linux and machines without a usable
# swiftc warn and skip. A skip or a failed compile removes any previous
# binary so a stale helper cannot be used. This is not a Tauri build.

set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/.ready-room/read-document"
src="$root/src/ready-room/native/read-document.swift"

mkdir -p "$root/.ready-room"

skip() {
  echo "warning: $1" >&2
  rm -f "$out"
  exit 0
}

if [[ "$(uname -s)" != "Darwin" ]]; then
  skip "skipping Ready Room document helper (macOS only). Removed any previous binary."
fi

if [[ ! -x /usr/bin/swiftc ]] || ! /usr/bin/swiftc -version >/dev/null 2>&1; then
  skip "skipping Ready Room document helper (/usr/bin/swiftc is not usable). Removed any previous binary."
fi

if [[ ! -f "$src" ]]; then
  skip "skipping Ready Room document helper (source missing). Removed any previous binary."
fi

arch="$(uname -m)"
case "$arch" in
  arm64 | x86_64) ;;
  *)
    skip "skipping Ready Room document helper (unsupported architecture ${arch}). Removed any previous binary."
    ;;
esac

tmp="$(mktemp "$root/.ready-room/read-document.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

if ! /usr/bin/swiftc \
  -O \
  -parse-as-library \
  -target "${arch}-apple-macos13.0" \
  -framework Foundation \
  -framework AppKit \
  -framework PDFKit \
  -framework Vision \
  -framework ImageIO \
  -framework CoreGraphics \
  -o "$tmp" \
  "$src"
then
  rm -f "$out"
  echo "warning: Ready Room document helper failed to compile. Removed any previous binary." >&2
  exit 1
fi

chmod 755 "$tmp"
mv -f "$tmp" "$out"
trap - EXIT
