#!/bin/sh
# Standalone installer for Prozen — zero Bun or Node.js required.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/arnold-c/prozen/main/scripts/install.sh | sh
#
# Optional environment variables:
#   PROZEN_VERSION      Specific tag to install (e.g. "v0.1.0"); defaults to latest release
#   PROZEN_INSTALL_DIR  Destination directory (default: "$HOME/.local/bin")
#   PROZEN_REPO         GitHub repository (default: "arnold-c/prozen")

set -eu

REPO="${PROZEN_REPO:-arnold-c/prozen}"
VERSION="${PROZEN_VERSION:-latest}"
INSTALL_DIR="${PROZEN_INSTALL_DIR:-$HOME/.local/bin}"

detect_os() {
  case "$(uname -s)" in
    Darwin) echo "darwin" ;;
    Linux)  echo "linux" ;;
    *)
      echo "Error: unsupported OS '$(uname -s)'. Download manually from https://github.com/${REPO}/releases" >&2
      exit 1
      ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    arm64|aarch64) echo "arm64" ;;
    x86_64|amd64)  echo "x64" ;;
    *)
      echo "Error: unsupported architecture '$(uname -m)'. Download manually from https://github.com/${REPO}/releases" >&2
      exit 1
      ;;
  esac
}

verify_sha256() {
  archive_path="$1"
  sums_path="$2"
  archive_name="$3"

  expected="$(awk -v name="$archive_name" '$2 == name || $2 == ("*" name) { print $1; exit }' "$sums_path")"
  if [ -z "$expected" ]; then
    echo "Warning: checksum entry for ${archive_name} not found in SHA256SUMS.txt; skipping verification." >&2
    return 0
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$archive_path" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$archive_path" | awk '{ print $1 }')"
  else
    echo "Warning: neither sha256sum nor shasum found; skipping checksum verification." >&2
    return 0
  fi

  if [ "$actual" != "$expected" ]; then
    echo "Error: SHA-256 mismatch for ${archive_name}!" >&2
    echo "  expected: ${expected}" >&2
    echo "  actual:   ${actual}" >&2
    exit 1
  fi
}

main() {
  if ! command -v curl >/dev/null 2>&1; then
    echo "Error: 'curl' is required to install prozen." >&2
    exit 1
  fi

  os="$(detect_os)"
  arch="$(detect_arch)"
  archive="prozen-${os}-${arch}.tar.gz"

  if [ "$VERSION" = "latest" ]; then
    base_url="https://github.com/${REPO}/releases/latest/download"
  else
    case "$VERSION" in
      v*) tag="$VERSION" ;;
      *)  tag="v${VERSION}" ;;
    esac
    base_url="https://github.com/${REPO}/releases/download/${tag}"
  fi

  tmpdir="$(mktemp -d)"
  trap 'rm -rf "$tmpdir"' EXIT INT TERM

  echo "Downloading ${archive} (${VERSION}) from ${REPO}..."
  curl -fsSL "${base_url}/${archive}" -o "${tmpdir}/${archive}"

  if curl -fsSL "${base_url}/SHA256SUMS.txt" -o "${tmpdir}/SHA256SUMS.txt" 2>/dev/null; then
    verify_sha256 "${tmpdir}/${archive}" "${tmpdir}/SHA256SUMS.txt" "$archive"
  fi

  mkdir -p "$INSTALL_DIR"
  tar -xzf "${tmpdir}/${archive}" -C "$tmpdir"
  chmod +x "${tmpdir}/prozen"
  mv "${tmpdir}/prozen" "${INSTALL_DIR}/prozen"

  echo "Installed $("${INSTALL_DIR}/prozen" --version 2>/dev/null || echo 'prozen') -> ${INSTALL_DIR}/prozen"

  case ":${PATH}:" in
    *":${INSTALL_DIR}:"*) ;;
    *)
      echo ""
      echo "Add ${INSTALL_DIR} to your PATH to run 'prozen' from anywhere:"
      echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
      ;;
  esac
}

main "$@"
