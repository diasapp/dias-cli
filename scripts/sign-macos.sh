#!/bin/bash
# Signs release/darwin-*/dias, and has Apple notarize them. Runs on a Mac, after
# build-binaries.mjs.
#
# With the five APPLE_* variables (set as secrets by set-release-secrets.sh): signs with the
# Developer ID certificate and waits for Apple's answer. With none of them: signs ad hoc, which
# Apple silicon needs to run a program at all, but which names no developer. With only some of
# them it stops, so a mistyped secret can't turn into an unsigned release.
#
# Writes "developer-id" or "ad-hoc" to release/signing.txt.
set -euo pipefail
cd "$(dirname "$0")/.."

IDENTIFIER=travel.dias.cli
BINARIES=(release/darwin-arm64/dias release/darwin-x64/dias)
NAMES=(APPLE_CERTIFICATE_P12 APPLE_CERTIFICATE_PASSWORD APPLE_API_KEY_P8 APPLE_API_KEY_ID APPLE_API_ISSUER_ID)

for binary in "${BINARIES[@]}"; do
  [ -f "$binary" ] || { echo "$binary is missing. Run: npm run build:binaries" >&2; exit 1; }
done

missing=()
for name in "${NAMES[@]}"; do
  [ -n "${!name:-}" ] || missing+=("$name")
done

if [ "${#missing[@]}" -eq "${#NAMES[@]}" ]; then
  echo "No signing secrets: signing ad hoc. These binaries are not notarized."
  codesign --force --sign - --identifier "$IDENTIFIER" --options runtime \
    --entitlements scripts/entitlements.plist "${BINARIES[@]}"
  codesign --verify --strict --verbose=2 "${BINARIES[@]}"
  echo ad-hoc > release/signing.txt
  exit 0
fi
if [ "${#missing[@]}" -gt 0 ]; then
  echo "Some signing secrets are set, but not: ${missing[*]}" >&2
  exit 1
fi

work=$(mktemp -d)
keychain="$work/signing.keychain-db"
cleanup() {
  security delete-keychain "$keychain" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

# The certificate lives in a keychain of its own that this script deletes.
printf '%s' "$APPLE_CERTIFICATE_P12" | base64 --decode > "$work/certificate.p12"
printf '%s\n' "$APPLE_API_KEY_P8" > "$work/key.p8"
password=$(uuidgen)
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$work/certificate.p12" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign \
  -f pkcs12 -k "$keychain"
# Without this, codesign would open a dialog to ask for the key.
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" > /dev/null
# codesign only looks in keychains on this list. On a GitHub runner the machine is thrown away
# afterwards; anywhere else, changing it would hide the user's own keychains.
if [ "${GITHUB_ACTIONS:-}" = true ]; then security list-keychains -d user -s "$keychain"; fi

identity=$(security find-identity -p codesigning "$keychain" | awk '$2 ~ /^[0-9A-F]{40}$/ { print $2; exit }')
[ -n "$identity" ] || { echo "APPLE_CERTIFICATE_P12 holds no certificate with its private key" >&2; exit 1; }

codesign --force --sign "$identity" --keychain "$keychain" --identifier "$IDENTIFIER" \
  --options runtime --timestamp --entitlements scripts/entitlements.plist "${BINARIES[@]}"
codesign --verify --strict --verbose=2 "${BINARIES[@]}"
for binary in "${BINARIES[@]}"; do
  # Another kind of certificate signs just as well, and then Apple refuses to notarize it.
  codesign --display --verbose=2 "$binary" 2>&1 | grep '^Authority=Developer ID Application: ' ||
    { echo "$binary is not signed with a Developer ID Application certificate" >&2; exit 1; }
done

# notarytool takes an archive. The answer covers the programs inside, by their signatures.
mkdir "$work/dias"
for binary in "${BINARIES[@]}"; do
  cp "$binary" "$work/dias/$(basename "$(dirname "$binary")")"
done
ditto -c -k "$work/dias" "$work/dias.zip"
api=(--key "$work/key.p8" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER_ID")
# notarytool's exit code is about the upload, not about the verdict.
xcrun notarytool submit "$work/dias.zip" "${api[@]}" --wait --timeout 30m --output-format json > "$work/result.json" ||
  { cat "$work/result.json"; exit 1; }
status=$(plutil -extract status raw -o - "$work/result.json")
echo "Apple's answer: $status"
if [ "$status" != Accepted ]; then
  xcrun notarytool log "$(plutil -extract id raw -o - "$work/result.json")" "${api[@]}"
  exit 1
fi

# A bare program can't carry Apple's ticket (stapler takes apps, packages and disk images only),
# so a Mac that wants to see it asks Apple. This asks the same question.
codesign --verify --strict --check-notarization -R='notarized' --verbose=2 "${BINARIES[@]}"
echo developer-id > release/signing.txt
