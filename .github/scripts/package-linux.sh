#!/usr/bin/env bash
# Run from apps/stage-tamagotchi. The Flatpak manifest reads the original unpacked directory.
set -euo pipefail

arch=$1
target=$2
case "$arch" in
  arm64) unpacked=dist/linux-arm64-unpacked ;;
  x64) unpacked=dist/linux-unpacked ;;
  *) exit 1 ;;
esac

work=$(mktemp -d "$RUNNER_TEMP/linux.XXXXXXXX")
flatpak_name=$(pnpm exec tsx scripts/artifacts-metadata.ts "$target" --get-output-filename flatpak)
pnpm exec electron-builder build --linux dir "--$arch" --publish=never
test -x "$unpacked/airi"

package_flatpak() {
  flatpak-builder --user --install-deps-from=flathub --state-dir="$work/state" "$work/flatpak" ai.moeru.airi.flatpak.yml
  flatpak build-export "$work/repo" "$work/flatpak"
  flatpak build-bundle "$work/repo" "dist/$flatpak_name" ai.moeru.airi
}

package_formats() {
  local group=$1
  shift
  # FpmTarget writes package-type and the AppArmor profile into resources. Each writer needs its own copy.
  cp -a --reflink=auto "$unpacked" "$work/$group"
  pnpm exec electron-builder build --linux "$@" "--$arch" --publish=never \
    --prepackaged "$work/$group" --config.directories.output="dist/$group"
}

package_flatpak &
flatpak_pid=$!
package_formats primary AppImage deb rpm &
primary_pid=$!
package_formats archlinux pacman &
archlinux_pid=$!

status=0
for pid in "$flatpak_pid" "$primary_pid" "$archlinux_pid"; do
  wait "$pid" || status=1
done
if ((status)); then
  exit 1
fi

mv dist/primary/*.AppImage dist/primary/*.deb dist/primary/*.rpm dist/archlinux/*.pacman dist/
node ../../.github/scripts/merge-linux-feeds.ts dist/primary/latest*.yml dist/archlinux/latest*.yml
