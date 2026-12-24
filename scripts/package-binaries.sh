#!/bin/bash
# Packs release/<target>/ into release/archives/dias-<version>-<target>.tar.gz and writes the
# checksums. Runs on a Mac, after sign-macos.sh: packing first would ship unsigned programs.
#
# install.sh and the Homebrew tap depend on these names and on the format of checksums.txt.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f release/signing.txt ] || { echo "Run scripts/sign-macos.sh first" >&2; exit 1; }
version=$(node -p 'JSON.parse(require("fs").readFileSync("package.json", "utf8")).version')
rm -rf release/archives
mkdir -p release/archives

for target in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
  cp LICENSE "release/$target/LICENSE"
  chmod 755 "release/$target/dias"
  # Without these options the archive carries this Mac's user, and ._ files with its attributes.
  COPYFILE_DISABLE=1 tar --no-xattrs --uid 0 --gid 0 --uname root --gname root \
    -czf "release/archives/dias-$version-$target.tar.gz" \
    -C "release/$target" dias LICENSE THIRD_PARTY_LICENSES.md
done
cp install.sh release/archives/install.sh

cd release/archives
shasum -a 256 dias-*.tar.gz install.sh > checksums.txt
cat checksums.txt
