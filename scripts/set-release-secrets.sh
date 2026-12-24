#!/bin/bash
# Stores the five signing secrets that sign-macos.sh reads, in the GitHub repository. Run it on
# your Mac, once, and again when the certificate or the key changes:
#
#   scripts/set-release-secrets.sh <certificate.p12> <AuthKey.p8>
#
# It checks the values with Apple's own tools first. It prints no secret and passes none to
# GitHub on a command line. docs/RELEASING.md says how to get the two files.
#
# It asks for the .p12 password, the key ID and the issuer ID. P12_PASSWORD_FILE,
# APPLE_API_KEY_ID and APPLE_API_ISSUER_ID answer those in advance (developer-id.sh sets them).
set -euo pipefail
export LC_ALL=C

REPO=julianbialowas/dias-cli

fail() {
  echo "$*" >&2
  exit 1
}

[ "$#" -eq 2 ] || fail "Usage: scripts/set-release-secrets.sh <certificate.p12> <AuthKey.p8>"
certificate=$1
key=$2
[ -f "$certificate" ] || fail "No file at $certificate"
[ -f "$key" ] || fail "No file at $key"
[ "$(head -n 1 "$key")" = "-----BEGIN PRIVATE KEY-----" ] || fail "$key is not an App Store Connect API key (.p8)"
gh auth status --hostname github.com > /dev/null 2>&1 || fail "Sign in to GitHub first: gh auth login"

if [ -n "${P12_PASSWORD_FILE:-}" ]; then
  password=$(cat "$P12_PASSWORD_FILE")
else
  read -r -s -p "Password of the .p12 file: " password
  echo
fi
[ -n "$password" ] || fail "A password is needed. Export the certificate again with one"

# Apple names the file AuthKey_<key id>.p8.
suggested=$(basename "$key" .p8)
suggested=${suggested##*[-_]}
key_id=${APPLE_API_KEY_ID:-}
if [ -z "$key_id" ]; then
  read -r -p "Key ID [$suggested]: " key_id
  key_id=${key_id:-$suggested}
fi
[[ $key_id =~ ^[A-Z0-9]{10,}$ ]] || fail "A key ID is 10 or more capital letters and digits"

issuer_id=${APPLE_API_ISSUER_ID:-}
[ -n "$issuer_id" ] || read -r -p "Issuer ID: " issuer_id
[[ $issuer_id =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || fail "An issuer ID looks like 01234567-89ab-cdef-0123-456789abcdef"

work=$(mktemp -d)
keychain="$work/check.keychain-db"
cleanup() {
  security delete-keychain "$keychain" 2> /dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

echo "Checking the certificate"
keychain_password=$(uuidgen)
security create-keychain -p "$keychain_password" "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$certificate" -P "$password" -f pkcs12 -k "$keychain" > /dev/null 2>&1 ||
  fail "The password is wrong, or $certificate is not a .p12 file"
identities=$(security find-identity -p codesigning "$keychain")
[[ $identities == *'"Developer ID Application: '* ]] ||
  fail "$certificate has no Developer ID Application certificate with its private key"

echo "Checking the API key with Apple"
xcrun notarytool history --key "$key" --key-id "$key_id" --issuer "$issuer_id" > /dev/null ||
  fail "Apple did not accept the key, the key ID and the issuer ID together"

echo "Storing the secrets in $REPO"
base64 < "$certificate" | gh secret set APPLE_CERTIFICATE_P12 --repo "$REPO"
printf '%s' "$password" | gh secret set APPLE_CERTIFICATE_PASSWORD --repo "$REPO"
gh secret set APPLE_API_KEY_P8 --repo "$REPO" < "$key"
printf '%s' "$key_id" | gh secret set APPLE_API_KEY_ID --repo "$REPO"
printf '%s' "$issuer_id" | gh secret set APPLE_API_ISSUER_ID --repo "$REPO"

echo "Done. Try them without a release: gh workflow run release.yml --repo $REPO"
