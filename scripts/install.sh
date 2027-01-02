#!/usr/bin/env sh
set -eu

REPO="vicscott/VicBot"
INSTALL_DIR="${VICBOT_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${VICBOT_VERSION:-latest}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"

case "$OS" in
  linux) PLATFORM="linux" ;;
  darwin) PLATFORM="darwin" ;;
  *)
    echo "Unsupported OS: $OS (Windows users can download Setup.exe from GitHub Releases)" >&2
    exit 1
    ;;
esac

case "$ARCH" in
  x86_64|amd64) CPU="x64" ;;
  arm64|aarch64) CPU="arm64" ;;
  *)
    echo "Unsupported CPU architecture: $ARCH" >&2
    exit 1
    ;;
esac

ASSET="vicbot-${PLATFORM}-${CPU}"
if [ "$VERSION" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading ${ASSET} from ${BASE_URL}..."
curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"
curl -fsSL "${BASE_URL}/SHA256SUMS" -o "${TMP_DIR}/SHA256SUMS"

EXPECTED="$(grep "  ${ASSET}\$" "${TMP_DIR}/SHA256SUMS" | awk '{print $1}')"
if [ -z "$EXPECTED" ]; then
  echo "Checksum entry for ${ASSET} not found in SHA256SUMS." >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "${TMP_DIR}/${ASSET}" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ASSET}" | awk '{print $1}')"
else
  echo "Neither sha256sum nor shasum found; cannot verify download." >&2
  exit 1
fi

if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "Checksum mismatch for ${ASSET} (expected ${EXPECTED}, got ${ACTUAL})." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
mv "${TMP_DIR}/${ASSET}" "${INSTALL_DIR}/vicbot"
chmod +x "${INSTALL_DIR}/vicbot"
ln -sf "${INSTALL_DIR}/vicbot" "${INSTALL_DIR}/vic"

echo "Installed VicBot to ${INSTALL_DIR}/vicbot (alias: vic)."
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo "Add ${INSTALL_DIR} to your PATH:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
echo "Start VicBot with: vicbot start"
