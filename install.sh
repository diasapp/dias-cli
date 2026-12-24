#!/bin/sh
# Installs or upgrades the dias command on macOS and Linux:
#
#   curl -fsSL https://dias.travel/install.sh | sh
#
# DIAS_VERSION=0.2.0      installs that version, not the latest
# DIAS_INSTALL_DIR=<dir>  installs there, not in ~/.local/bin
#
# It downloads one archive from https://github.com/julianbialowas/dias-cli/releases, checks it
# against the release's checksums, and copies one file. It never asks for sudo.
set -eu

say() { printf '%s\n' "$*"; }
fail() {
  printf 'dias install: %s\n' "$*" >&2
  exit 1
}

# -f: an error page is a failure, not a file. An https address may not redirect to plain http.
# No --retry: with it, the curl that macOS ships (8.14.1) reports success after a 404.
fetch() {
  case $1 in
    https://*) curl -fsSL --proto '=https' --proto-redir '=https' -o "$2" "$1" ;;
    *) curl -fsSL -o "$2" "$1" ;;
  esac
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    fail "sha256sum or shasum is needed to check the download"
  fi
}

main() {
  # Tests point this at a local server.
  releases=${DIAS_RELEASES_URL:-https://github.com/julianbialowas/dias-cli/releases}
  npm_hint="Install with npm: npm install -g @bialowas/dias-cli"

  for tool in curl tar; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed"
  done

  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "there is no binary for $(uname -s). $npm_hint" ;;
  esac
  case $(uname -m) in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "there is no binary for $(uname -m). $npm_hint" ;;
  esac
  # A shell under Rosetta says x86_64 on an Apple silicon Mac.
  if [ "$os" = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then arch=arm64; fi
  if [ "$os" = linux ]; then
    for loader in /lib/ld-musl-*; do
      if [ -e "$loader" ]; then fail "there is no binary for Alpine and other musl systems. $npm_hint"; fi
    done
  fi

  if [ -n "${DIAS_INSTALL_DIR:-}" ]; then
    dir=$DIAS_INSTALL_DIR
  else
    [ -n "${HOME:-}" ] || fail "HOME is not set. Set DIAS_INSTALL_DIR"
    dir=$HOME/.local/bin
  fi

  version=${DIAS_VERSION:-}
  version=${version#v}
  case $version in
    *[!0-9A-Za-z.+-]*) fail "DIAS_VERSION must look like 0.2.0" ;;
  esac

  tmp=$(mktemp -d)
  staged=
  trap 'rm -rf "$tmp"; if [ -n "$staged" ]; then rm -f "$staged"; fi' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP

  # The checksums name the archives, so they also say which version is the latest.
  if [ -n "$version" ]; then sums="$releases/download/v$version/checksums.txt"; else sums="$releases/latest/download/checksums.txt"; fi
  fetch "$sums" "$tmp/checksums.txt" || fail "couldn't download $sums"
  line=$(grep -E "^[0-9a-f]{64}  dias-[0-9A-Za-z.+-]+-$os-$arch\.tar\.gz\$" "$tmp/checksums.txt") ||
    fail "that release has no binary for $os-$arch. $npm_hint"
  expected=${line%% *}
  archive=${line##* }
  found=${archive#dias-}
  found=${found%"-$os-$arch.tar.gz"}
  if [ -n "$version" ] && [ "$found" != "$version" ]; then fail "the checksums are for $found, not $version"; fi

  say "Downloading dias $found for $os-$arch"
  # Named by version, not "latest": a release published since the line above can't mix with it.
  fetch "$releases/download/v$found/$archive" "$tmp/$archive" || fail "couldn't download $archive"
  actual=$(sha256 "$tmp/$archive")
  [ "$actual" = "$expected" ] || fail "$archive does not match its checksum. Nothing was installed"
  tar -xzf "$tmp/$archive" -C "$tmp" dias || fail "couldn't unpack $archive"

  mkdir -p "$dir" || fail "couldn't create $dir. Set DIAS_INSTALL_DIR to a folder you can write to"
  # Relative folders would give a wrong PATH line below.
  dir=$(CDPATH='' cd -- "$dir" && pwd) || fail "couldn't open $dir"
  [ ! -d "$dir/dias" ] || fail "$dir/dias is a folder"
  # Copied next to the target and renamed, so a running dias is never half overwritten.
  staged="$dir/.dias-install-$$"
  cp "$tmp/dias" "$staged" 2>/dev/null || fail "couldn't write to $dir. Set DIAS_INSTALL_DIR to a folder you can write to"
  first_time=1
  if [ -e "$dir/dias" ]; then first_time=; fi
  chmod 755 "$staged"
  "$staged" --version >/dev/null 2>&1 || fail "dias $found doesn't run on this system. $npm_hint"
  mv -f "$staged" "$dir/dias"
  staged=

  say "Installed dias $found in $dir"
  case ":${PATH:-}:" in
    *":$dir:"*)
      first=$(command -v dias || true)
      if [ -n "$first" ] && [ "$first" != "$dir/dias" ]; then
        say "Another dias comes first on your PATH: $first"
      fi
      ;;
    *) say "Add it to your PATH: export PATH=\"$dir:\$PATH\"" ;;
  esac
  if [ -n "$first_time" ]; then say "Next: dias login"; fi
}

# The last line, so a download that was cut off defines functions and runs nothing.
main
