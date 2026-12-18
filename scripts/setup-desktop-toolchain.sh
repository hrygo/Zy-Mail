#!/usr/bin/env bash
set -euo pipefail

# Idempotent local macOS packaging toolchain bootstrap for Zy-Mail (Tauri 2).
# Installs:
#   1. Xcode Command Line Tools check
#   2. Rust stable (>= 1.80) + clippy + rustfmt
#   3. Tauri CLI v2 (`cargo-tauri`)
#   4. Official portable standalone Node 24 LTS binary cached in `desktop/.cache/node/darwin-<arch>/`
#      (zero Homebrew dylib dependencies, required for portable release DMGs)

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ARCH="$(uname -m)"
if [ "$ARCH" = "arm64" ]; then
  NODE_ARCH="arm64"
else
  NODE_ARCH="x64"
fi
TARGET_ID="darwin-${NODE_ARCH}"
NODE_CACHE_DIR="${REPO_ROOT}/desktop/.cache/node/${TARGET_ID}"

echo "==> 1. Checking Xcode Command Line Tools..."
if ! xcode-select -p >/dev/null 2>&1; then
  echo "Xcode Command Line Tools not found. Triggering installer..."
  xcode-select --install
  echo "Please finish the Xcode CLT installation dialog and re-run this script."
  exit 1
fi
echo "✔ Xcode CLT: $(xcode-select -p)"

echo "==> 2. Checking Rust toolchain (rustup / cargo / rustc)..."
if ! command -v cargo >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    echo "Installing rustup via Homebrew..."
    brew install rustup
    "$(brew --prefix rustup)/bin/rustup-init" -y --default-toolchain stable --profile default
  else
    echo "Installing rustup via official rustup-init..."
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable
  fi
  export PATH="$HOME/.cargo/bin:/opt/homebrew/opt/rustup/bin:$PATH"
fi

if command -v rustup >/dev/null 2>&1; then
  rustup toolchain install stable
  rustup default stable
  rustup component add clippy rustfmt
fi

echo "✔ rustc: $(rustc --version)"
echo "✔ cargo: $(cargo --version)"

echo "==> 3. Checking Tauri CLI v2 (cargo-tauri)..."
if ! cargo tauri --version >/dev/null 2>&1; then
  echo "Installing tauri-cli v2..."
  cargo install tauri-cli --version "^2" --locked
fi
echo "✔ tauri-cli: $(cargo tauri --version)"

echo "==> 4. Caching official portable Node 24 LTS (${TARGET_ID})..."
if [ ! -x "${NODE_CACHE_DIR}/bin/node" ]; then
  SHASUMS="$(curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt)"
  TARBALL="$(printf '%s\n' "$SHASUMS" | awk "/darwin-${NODE_ARCH}\.tar\.gz$/ {print \$2; exit}")"
  EXPECTED_SHA="$(printf '%s\n' "$SHASUMS" | awk "/darwin-${NODE_ARCH}\.tar\.gz$/ {print \$1; exit}")"
  if [ -z "$TARBALL" ] || [ -z "$EXPECTED_SHA" ]; then
    echo "Failed to resolve latest Node 24 LTS tarball for ${TARGET_ID}" >&2
    exit 1
  fi
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  echo "Downloading https://nodejs.org/dist/latest-v24.x/${TARBALL} ..."
  curl -fsSL "https://nodejs.org/dist/latest-v24.x/${TARBALL}" -o "${TMP_DIR}/${TARBALL}"
  ACTUAL_SHA="$(shasum -a 256 "${TMP_DIR}/${TARBALL}" | awk '{print $1}')"
  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    echo "SHA-256 mismatch for ${TARBALL}: expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}" >&2
    exit 1
  fi
  mkdir -p "${NODE_CACHE_DIR}/bin"
  tar -xzf "${TMP_DIR}/${TARBALL}" -C "$TMP_DIR"
  EXTRACTED_DIR="${TMP_DIR}/${TARBALL%.tar.gz}"
  cp "${EXTRACTED_DIR}/bin/node" "${NODE_CACHE_DIR}/bin/node"
  chmod 755 "${NODE_CACHE_DIR}/bin/node"
fi
echo "✔ Portable Node 24 LTS: $("${NODE_CACHE_DIR}/bin/node" --version) (${NODE_CACHE_DIR}/bin/node)"

echo "==> 5. Running Zy-Mail local desktop doctor..."
cd "$REPO_ROOT"
node scripts/desktop-local-build.mjs doctor
