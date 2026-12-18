#!/bin/bash
# Builds the Video Trimmer installers for macOS and Windows, all from this Mac.
#
#   ./build.sh        → dist/VideoTrimmer-<version>-Intel.dmg          (Macs with an Intel chip)
#                       dist/VideoTrimmer-<version>-AppleSilicon.dmg   (Macs with M1, M2, M3, M4…)
#                       dist/VideoTrimmer-Setup-<version>.exe          (Windows 10/11, 64-bit)
#   ./build.sh mac    → only the two Mac disk images
#   ./build.sh win    → only the Windows installer
#   SKIP_TESTS=1 ./build.sh
#
# Needs: Node.js 20 or newer. The first build downloads Electron and ffmpeg
# (about 450 MB, kept in .cache/ and vendor/ for later builds).
set -euo pipefail
cd "$(dirname "$0")"

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$1"; }

TARGET="${1:-all}"
case "$TARGET" in
  all) PLATFORMS="darwin-x64 darwin-arm64 win32-x64"; BUILDER_ARGS="--mac --win" ;;
  mac) PLATFORMS="darwin-x64 darwin-arm64"; BUILDER_ARGS="--mac" ;;
  win) PLATFORMS="win32-x64"; BUILDER_ARGS="--win" ;;
  *) echo "usage: ./build.sh [all|mac|win]"; exit 1 ;;
esac
HOST="$(node -p 'process.platform + "-" + process.arch')"

if [[ ! -d node_modules/electron-builder ]]; then
  step "Installing build tools"
  npm install --ignore-scripts
fi
VERSION="$(node -p "require('./package.json').version")"
ELECTRON="$(node -p "require('./node_modules/electron/package.json').version")"

# Downloads $1 to $2, resuming after dropped connections.
fetch() {
  local url="$1" dest="$2"
  [[ -s "$dest" ]] && return 0
  for _ in $(seq 1 100); do
    if curl -fsSL -C - --connect-timeout 20 --speed-time 30 --speed-limit 2000 -o "$dest.part" "$url"; then
      mv "$dest.part" "$dest"
      return 0
    fi
    sleep 2
  done
  echo "Could not download $url" >&2
  return 1
}

step "Getting ffmpeg"
node scripts/fetch-ffmpeg.js $PLATFORMS "$HOST"

step "Getting Electron $ELECTRON"
mkdir -p .cache/electron
ELECTRON_URL="${ELECTRON_URL:-https://github.com/electron/electron/releases/download/v{version}/{file}}"
url_for() { local u="${ELECTRON_URL//\{version\}/$ELECTRON}"; echo "${u//\{file\}/$1}"; }
SUMS=".cache/electron/SHASUMS256-$ELECTRON.txt"
fetch "https://github.com/electron/electron/releases/download/v$ELECTRON/SHASUMS256.txt" "$SUMS"
for p in $PLATFORMS; do
  zip="electron-v$ELECTRON-$p.zip"
  fetch "$(url_for "$zip")" ".cache/electron/$zip"
  want="$(grep " \*\{0,1\}$zip\$" "$SUMS" | cut -d' ' -f1)"
  got="$(shasum -a 256 ".cache/electron/$zip" | cut -d' ' -f1)"
  if [[ -z "$want" || "$want" != "$got" ]]; then
    echo "Checksum mismatch for $zip; deleting it. Run the build again." >&2
    rm -f ".cache/electron/$zip"
    exit 1
  fi
  echo "$zip ok"
done

if [[ "${SKIP_TESTS:-0}" != "1" ]]; then
  step "Running tests"
  HOST_FFMPEG="vendor/ffmpeg/$HOST/ffmpeg"
  [[ "$HOST" == win32-* ]] && HOST_FFMPEG="$HOST_FFMPEG.exe"
  VIDEO_TRIMMER_FFMPEG="${VIDEO_TRIMMER_FFMPEG:-$PWD/$HOST_FFMPEG}" npm test
fi

if [[ ! -f build/icon.png ]]; then
  step "Drawing the icon"
  npx electron scripts/make-icon.js
fi

step "Packaging"
mkdir -p dist
[[ "$TARGET" != win ]] && rm -rf dist/mac dist/mac-arm64 dist/*.dmg
[[ "$TARGET" != mac ]] && rm -rf dist/win-unpacked dist/*.exe
npx electron-builder $BUILDER_ARGS --publish never -c.electronDist=.cache/electron

step "Checking each app carries the right ffmpeg"
check() { # app-dir expected-description
  local f="$1"
  if [[ ! -f "$f" ]]; then echo "missing: $f" >&2; exit 1; fi
  if ! file "$f" | grep -q "$2"; then echo "wrong ffmpeg in $f: $(file -b "$f")" >&2; exit 1; fi
  echo "ok  $f"
}
[[ -d dist/mac ]] && check "dist/mac/Video Trimmer.app/Contents/Resources/ffmpeg/ffmpeg" "Mach-O 64-bit executable x86_64"
[[ -d dist/mac-arm64 ]] && check "dist/mac-arm64/Video Trimmer.app/Contents/Resources/ffmpeg/ffmpeg" "Mach-O 64-bit executable arm64"
[[ -d dist/win-unpacked ]] && check "dist/win-unpacked/resources/ffmpeg/ffmpeg.exe" "PE32+ executable.*x86-64"

if [[ "$TARGET" != win ]]; then
  step "Checking the Mac apps stay out of the Dock"
  for a in "dist/mac/Video Trimmer.app" "dist/mac-arm64/Video Trimmer.app"; do
    if [[ "$(/usr/libexec/PlistBuddy -c 'Print :LSUIElement' "$a/Contents/Info.plist" 2>/dev/null)" != true ]]; then
      echo "LSUIElement is not set in $a" >&2; exit 1
    fi
    echo "ok  $a"
  done
fi

step "Tidying up"
cd dist
[[ -f "VideoTrimmer-$VERSION-x64.dmg" ]] && mv "VideoTrimmer-$VERSION-x64.dmg" "VideoTrimmer-$VERSION-Intel.dmg"
[[ -f "VideoTrimmer-$VERSION-arm64.dmg" ]] && mv "VideoTrimmer-$VERSION-arm64.dmg" "VideoTrimmer-$VERSION-AppleSilicon.dmg"
rm -f ./*.blockmap builder-debug.yml builder-effective-config.yaml
echo
ls -lh ./*.dmg ./*.exe 2>/dev/null | awk '{print "  " $5 "\t" $9}'
