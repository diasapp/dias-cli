#!/bin/bash
# Gets a Developer ID Application certificate and stores the signing secrets, without Keychain
# Access and without a password to type:
#
#   scripts/developer-id.sh request
#       Makes a private key and a certificate request. Upload the request to Apple.
#   scripts/developer-id.sh store <developerID_application.cer> <AuthKey.p8>
#       Packs Apple's certificate with the key and hands over to set-release-secrets.sh.
#
# The key, the .p12 and its generated password stay in DEVELOPER_ID_DIR (~/.secrets/dias by
# default), readable by you only. Set APPLE_API_ISSUER_ID to skip the last question.
set -euo pipefail
export LC_ALL=C
umask 077

# The system LibreSSL writes a .p12 that `security import` reads.
OPENSSL=/usr/bin/openssl
dir=${DEVELOPER_ID_DIR:-$HOME/.secrets/dias}
key="$dir/developer-id.key"
p12="$dir/developer-id.p12"
password_file="$dir/developer-id.p12.password"
request="$HOME/Desktop/DiasDeveloperID.certSigningRequest"

fail() {
  echo "$*" >&2
  exit 1
}

case "${1:-}" in
  request)
    [ ! -e "$key" ] || fail "$key exists. Move it away first: a new key does not fit an older certificate"
    mkdir -p "$dir"
    "$OPENSSL" genrsa -out "$key" 2048 2> /dev/null
    "$OPENSSL" req -new -key "$key" -out "$request" -subj "/CN=Dias Developer ID/C=US"
    cat << EOF
The request is on your Desktop: DiasDeveloperID.certSigningRequest

1. Open https://developer.apple.com/account/resources/certificates/add
2. Choose Developer ID Application, then G2 Sub-CA, and upload that file.
3. Download the certificate. It is named developerID_application.cer.
4. Run the store step with that file and your App Store Connect key file:
   scripts/developer-id.sh store ~/Downloads/developerID_application.cer path/to/AuthKey.p8
EOF
    ;;
  store)
    [ "$#" -eq 3 ] || fail "Usage: scripts/developer-id.sh store <developerID_application.cer> <AuthKey.p8>"
    certificate=$2
    api_key=$3
    [ -f "$certificate" ] || fail "No file at $certificate"
    [ -f "$api_key" ] || fail "No file at $api_key"
    [ -f "$key" ] || fail "No key at $key. Run: scripts/developer-id.sh request"

    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    "$OPENSSL" x509 -inform DER -in "$certificate" -out "$work/leaf.pem" 2> /dev/null ||
      "$OPENSSL" x509 -inform PEM -in "$certificate" -out "$work/leaf.pem" 2> /dev/null ||
      fail "$certificate is not a certificate"
    subject=$("$OPENSSL" x509 -in "$work/leaf.pem" -noout -subject)
    [[ $subject == *"Developer ID Application"* ]] ||
      fail "$certificate is not a Developer ID Application certificate"
    [ "$("$OPENSSL" x509 -in "$work/leaf.pem" -noout -modulus)" = "$("$OPENSSL" rsa -in "$key" -noout -modulus)" ] ||
      fail "$certificate was not made from the request of $key"

    # codesign needs Apple's intermediate to build the chain on a machine that lacks it.
    issuer=$("$OPENSSL" x509 -in "$work/leaf.pem" -noout -issuer)
    intermediate=DeveloperIDCA.cer
    [[ $issuer != *G2* ]] || intermediate=DeveloperIDG2CA.cer
    chain=()
    if curl -fsSL "https://www.apple.com/certificateauthority/$intermediate" -o "$work/intermediate.cer" &&
      "$OPENSSL" x509 -inform DER -in "$work/intermediate.cer" -out "$work/intermediate.pem" 2> /dev/null; then
      chain=(-certfile "$work/intermediate.pem")
    else
      echo "Could not fetch Apple's intermediate certificate; going on without it" >&2
    fi

    "$OPENSSL" rand -hex 24 > "$password_file"
    "$OPENSSL" pkcs12 -export -inkey "$key" -in "$work/leaf.pem" ${chain[@]+"${chain[@]}"} \
      -name "Developer ID Application" -out "$p12" -passout "file:$password_file"
    echo "Packed $p12"

    # Apple names the file AuthKey_<key id>.p8.
    key_id=$(basename "$api_key" .p8)
    key_id=${key_id##*[-_]}
    if [[ $key_id =~ ^[A-Z0-9]{10,}$ ]]; then
      export APPLE_API_KEY_ID=${APPLE_API_KEY_ID:-$key_id}
    fi
    export P12_PASSWORD_FILE=$password_file
    exec "$(dirname "$0")/set-release-secrets.sh" "$p12" "$api_key"
    ;;
  *)
    fail "Usage: scripts/developer-id.sh request | store <developerID_application.cer> <AuthKey.p8>"
    ;;
esac
