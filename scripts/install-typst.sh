#!/usr/bin/env bash
# Install the pinned typst binary. This file is the ONE place the version lives.
#
# latexmk, pandoc and pdftoppm are apt lines — one in the Dockerfile, one in
# APT_PKGS in .github/workflows/ci.yml — and apt keeps the two honest. typst
# has no apt line to add: it is not packaged for Debian or Ubuntu (both carry
# pandoc's haskell-typst LIBRARIES, not the CLI), and ships as a single
# static-musl release binary instead. So every consumer has to fetch and
# unpack it for itself, and three consumers each spelling out a version is
# three chances to drift apart with nothing reporting the difference. Hence a
# script rather than three recipes: the Dockerfile's typst stage runs it, CI
# runs it before the jobs that compile, and a host install runs it.
#
#   scripts/install-typst.sh [DESTDIR]      # DESTDIR defaults to /usr/local/bin
#
# /usr/local/bin is not a preference. compile/sandbox.js binds /usr read-only
# into the compile namespace, so a binary under it is executable inside the
# sandbox with no change there at all. compile/typst.js does bind one that
# falls OUTSIDE /usr as an extra read-only mount, and TEXFLEET_TYPST_BIN names
# it — that is the escape hatch for an operator who already has typst
# somewhere, not the shape a deployment should aim for.
#
# VERIFICATION. Upstream publishes no checksums and no signatures beside its
# release tarballs — only the tarballs themselves — so a hand-pinned digest is
# the only verification available. Both below were computed from the
# downloaded files on 2026-08-31; the x86_64 tarball unpacks to a binary
# byte-identical to the one this feature was developed against (sha256
# 29273eaa04f6d00edd0c2bec578f565fc9c65be856bfbffc894567c68ed0b237, reporting
# `typst 0.15.1 (9dfd3a08)`).
#
# ghcr.io/typst/typst:0.15.1 is the same release by another route — a genuine
# multi-arch index (verified: linux/amd64 + linux/arm64, index digest
# sha256:032e292249bcd378480cc7c142cfa324b63ef8aadeb88d7e7230320c4c9c422f),
# binary at /bin/typst — and would collapse the Dockerfile side of this to one
# `COPY --from=` line. It is deliberately not used: that line would carry a
# version and a digest of its own, sitting beside the copies here, which is
# the single failure this script exists to prevent. It is no more trustworthy
# either; both are "whatever upstream published", pinned.
#
# To upgrade: change TYPST_VERSION, download both tarballs, replace both
# digests. Nothing else in this repository names a typst version.
set -euo pipefail

TYPST_VERSION=0.15.1
SHA256_amd64=a6d077d0a95eed5a2eba715b2dae06be954f624ccbf85758a03f389ded33118c
SHA256_arm64=5aa8d74a3d906e60ea12a66ac2f37f8eef1b14cbad7182a745e393a10c23dcee

dest="${1:-/usr/local/bin}"

# Docker's word first when Docker is offering one: buildx sets TARGETARCH to
# the architecture of the image being BUILT, which is not necessarily the one
# this stage runs on. A hardcoded x86_64 URL is the failure that replaces —
# it produces a perfectly healthy-looking arm64 image whose typst cannot exec,
# and `docker compose up --build` on an Apple Silicon laptop is a real case.
arch="${TARGETARCH:-}"
if [ -z "$arch" ]; then
  case "$(uname -m)" in
    x86_64|amd64)  arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) echo "install-typst: upstream publishes no typst build for $(uname -m)" >&2; exit 1 ;;
  esac
fi
case "$arch" in
  amd64) triple=x86_64-unknown-linux-musl;  want=$SHA256_amd64 ;;
  arm64) triple=aarch64-unknown-linux-musl; want=$SHA256_arm64 ;;
  *) echo "install-typst: upstream publishes no typst build for TARGETARCH=$arch" >&2; exit 1 ;;
esac

# Whether this machine can RUN what it is about to install. Same-arch is the
# normal case and earns a real `--version` assertion at the end. A cross-build
# (buildx targeting arm64 with this stage running unemulated on an amd64 host)
# cannot exec the binary at all, and there the sha256 is the whole check.
native=other
case "$(uname -m)" in x86_64|amd64) native=amd64 ;; aarch64|arm64) native=arm64 ;; esac

# Safe to re-run from a deploy runbook: an already-correct binary costs no
# download. The check is the same one made after installing, so it concedes
# nothing.
have="$([ -x "$dest/typst" ] && "$dest/typst" --version 2>/dev/null || true)"
case "$have" in
  "typst $TYPST_VERSION"*) echo "install-typst: $dest/typst is already $have"; exit 0 ;;
esac

url="https://github.com/typst/typst/releases/download/v${TYPST_VERSION}/typst-${triple}.tar.xz"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "install-typst: fetching $url"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL --retry 3 --retry-delay 2 -o "$tmp/typst.tar.xz" "$url"
elif command -v wget >/dev/null 2>&1; then
  wget -q -O "$tmp/typst.tar.xz" "$url"
else
  echo "install-typst: neither curl nor wget is available" >&2; exit 1
fi

# The digest is the only verification there is, so it is a hard stop and it
# prints both sides: a mismatch right after a version bump means the pin was
# not updated with it, and a mismatch without one means something else.
got="$(sha256sum < "$tmp/typst.tar.xz" | cut -d' ' -f1)"
if [ "$got" != "$want" ]; then
  echo "install-typst: sha256 mismatch — refusing to install" >&2
  echo "  url      $url" >&2
  echo "  expected $want" >&2
  echo "  got      $got" >&2
  exit 1
fi

# tar -J needs xz, which node:22-trixie-slim does not have (it has tar and
# sha256sum, and neither xz nor curl nor wget) — which is exactly why the
# Dockerfile runs this in a throwaway stage that apt-installs the two rather
# than adding ~15 MiB of fetch tooling to the runtime image for one download.
tar -xJf "$tmp/typst.tar.xz" -C "$tmp" "typst-${triple}/typst"
install -D -m 0755 "$tmp/typst-${triple}/typst" "$dest/typst"

if [ "$arch" != "$native" ]; then
  echo "install-typst: installed $dest/typst ($TYPST_VERSION, $triple) — cross-install onto $native, so the sha256 is the only check that could run here"
  exit 0
fi
have="$("$dest/typst" --version 2>&1)" \
  || { echo "install-typst: $dest/typst will not run: $have" >&2; exit 1; }
case "$have" in
  "typst $TYPST_VERSION"*) ;;
  *) echo "install-typst: $dest/typst reports '$have', expected typst $TYPST_VERSION" >&2; exit 1 ;;
esac
echo "install-typst: $dest/typst — $have"
