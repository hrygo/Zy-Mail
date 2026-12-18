#!/bin/sh
set -eu

JSON_MODE=0
HAS_PACKAGE=0
MANAGED_MODE=0
ONLINE_MODE=0
for argument in "$@"; do
  case "$argument" in
    --agent|--json) JSON_MODE=1 ;;
    --package) HAS_PACKAGE=1 ;;
    --managed-context|--managed-context=*) MANAGED_MODE=1 ;;
    --online) ONLINE_MODE=1 ;;
  esac
done

emit_failure() {
  phase=$1
  code=$2
  message=$3
  exit_code=$4
  human_message=${5:-}
  if [ "$JSON_MODE" -eq 1 ]; then
    printf '{"schema_version":1,"status":"failed","phase":"%s","error":{"code":"%s","message":"%s"},"next_actions":[],"retryable":true,"exit_code":%s}\n' \
      "$phase" "$code" "$message" "$exit_code"
  elif [ -n "$human_message" ]; then
    # The English message above is the machine contract and stays in --json.
    # A person gets the state, the reason, and one thing to do next.
    printf '%s\n' "$human_message" >&2
  else
    echo "（技术详情）$message" >&2
  fi
  exit "$exit_code"
}

# BEGIN ONLINE LAUNCHER
online_install() {
  for online_argument in "$@"; do
    if [ "$online_argument" = --json ]; then
      printf '%s\n' '{"schema_version":1,"status":"failed","code":"UPDATE_LAUNCHER_NOT_BUILT","message":"请使用管理员下发的独立 Zy-Mail 在线安装脚本。","data":{},"exit_code":1}'
      return 1
    fi
  done
  printf '%s\n' '请使用管理员下发的独立 Zy-Mail 在线安装脚本。' >&2
  return 1
}
# END ONLINE LAUNCHER

if [ "$ONLINE_MODE" -eq 1 ]; then
  online_install "$@"
  exit $?
fi

INSTALL_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "$MANAGED_MODE" -eq 1 ] && [ "$HAS_PACKAGE" -ne 1 ]; then
  emit_failure preflight UPDATE_CONTEXT_INVALID "Managed installation requires an absolute context and package path." 20 "受管安装任务缺少签名制品。
下一步：请联系管理员重新下发完整的安装任务。"
fi
# `--package` (or a sibling offline payload fallback) can install without npm,
# though online installation via npm is preferred when npm is available.
has_offline_payload() {
  candidate_node=${1:-$NODE_BIN}
  [ -n "$candidate_node" ] || return 1
  expected_offline=$("$candidate_node" -e 'const fs = require("node:fs"); const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); process.stdout.write(`${p.name}-${p.version}-offline.tgz`);' "$INSTALL_ROOT/package.json" 2>/dev/null || true)
  [ -n "$expected_offline" ] || return 1
  for candidate in \
    "$INSTALL_ROOT/packages/$expected_offline" \
    "$INSTALL_ROOT/dist/$expected_offline" \
    "$INSTALL_ROOT/dist/offline/$expected_offline"
  do
    if [ -f "$candidate" ]; then return 0; fi
  done
  return 1
}

npm_required() {
  [ "$HAS_PACKAGE" -eq 0 ] && ! has_offline_payload
}

NODE_BIN=$(command -v node 2>/dev/null || true)
NPM_BIN=$(command -v npm 2>/dev/null || true)

discover_node_toolchain() {
  [ -n "${HOME:-}" ] || return 0
  if [ -n "$NODE_BIN" ] && { [ "$HAS_PACKAGE" -eq 1 ] || [ -n "$NPM_BIN" ]; } && "$NODE_BIN" "$INSTALL_ROOT/scripts/check-node.js" --check >/dev/null 2>&1; then
    return 0
  fi
  for pass_require_npm in 1 0; do
    if [ "$pass_require_npm" -eq 0 ] && [ -n "$NODE_BIN" ] && "$NODE_BIN" "$INSTALL_ROOT/scripts/check-node.js" --check >/dev/null 2>&1; then
      if [ "$HAS_PACKAGE" -eq 1 ] || has_offline_payload "$NODE_BIN"; then
        return 0
      fi
    fi
    for candidate_dir in \
      /opt/homebrew/bin \
      /usr/local/bin \
      "$HOME/.local/share/mise/shims" \
      "$HOME/.volta/bin" \
      "$HOME/.asdf/shims" \
      "$HOME/.fnm/current/bin" \
      "$HOME/.local/bin"
    do
      if [ -x "$candidate_dir/node" ] && { [ "$pass_require_npm" -eq 0 ] || [ -x "$candidate_dir/npm" ]; } && "$candidate_dir/node" "$INSTALL_ROOT/scripts/check-node.js" --check >/dev/null 2>&1; then
        if [ "$pass_require_npm" -eq 1 ] || [ "$HAS_PACKAGE" -eq 1 ] || has_offline_payload "$candidate_dir/node"; then
          PATH="$candidate_dir:$PATH"
          export PATH
          NODE_BIN="$candidate_dir/node"
          if [ -x "$candidate_dir/npm" ]; then NPM_BIN="$candidate_dir/npm"; fi
          return 0
        fi
      fi
    done
    if [ -d "$HOME/.nvm/versions/node" ]; then
      matched_nvm_bin=""
      for nvm_bin in "$HOME/.nvm/versions/node"/v*/bin; do
        if [ -x "$nvm_bin/node" ] && { [ "$pass_require_npm" -eq 0 ] || [ -x "$nvm_bin/npm" ]; } && "$nvm_bin/node" "$INSTALL_ROOT/scripts/check-node.js" --check >/dev/null 2>&1; then
          if [ "$pass_require_npm" -eq 1 ] || [ "$HAS_PACKAGE" -eq 1 ] || has_offline_payload "$nvm_bin/node"; then
            matched_nvm_bin="$nvm_bin"
          fi
        fi
      done
      if [ -n "$matched_nvm_bin" ]; then
        PATH="$matched_nvm_bin:$PATH"
        export PATH
        NODE_BIN="$matched_nvm_bin/node"
        if [ -x "$matched_nvm_bin/npm" ]; then NPM_BIN="$matched_nvm_bin/npm"; fi
        return 0
      fi
    fi
  done
}

if [ "$MANAGED_MODE" -eq 0 ]; then discover_node_toolchain; fi

# A distro package manager is the first thing a Linux user reaches for, and on
# older enterprise releases it installs something far below the floor. Point at a
# path that actually works there instead of leaving them to guess.
linux_tarball_hint() {
  [ "${OS_NAME:-}" = "Linux" ] || return 0
  case "${MACHINE_ARCH:-}" in
    aarch64|arm64) printf 'linux-arm64' ;;
    x86_64|amd64) printf 'linux-x64' ;;
    *) return 0 ;;
  esac
}

OS_NAME=$(uname -s 2>/dev/null || true)
MACHINE_ARCH=$(uname -m 2>/dev/null || true)

if [ -z "$NODE_BIN" ]; then
  NODE_HINT=$(linux_tarball_hint)
  if [ -n "$NODE_HINT" ]; then
    emit_failure preflight NODE_MISSING "Node.js >=22.16.0 is required; latest Node.js 24 LTS is recommended: https://nodejs.org (this looks like $OS_NAME/$MACHINE_ARCH: the distro package is usually older than the floor, so use the official node-v24.*-$NODE_HINT tarball and put its bin/ on PATH)." 20 "没找到 Node.js，暂时装不了 Zy-Mail。

下一步：打开 https://nodejs.org 下载并安装 Node.js 24 LTS，然后重新运行 ./install.sh。
（Linux 软件源里自带的版本通常太旧，建议下载官网的 $NODE_HINT 压缩包，解压后把 bin 目录加入 PATH 再重跑。）"
  else
    emit_failure preflight NODE_MISSING "Node.js >=22.16.0 is required; latest Node.js 24 LTS is recommended: https://nodejs.org" 20 "没找到 Node.js，暂时装不了 Zy-Mail。

下一步：打开 https://nodejs.org 下载并安装 Node.js 24 LTS，然后重新运行 ./install.sh。"
  fi
fi
NODE_FOUND=$("$NODE_BIN" -v 2>/dev/null || true)
# A JSON consumer reads stderr as the failure signal: a passing verdict does not
# belong there. A failing one still has to say why, so its text is forwarded.
CHECK_OUTPUT=$("$NODE_BIN" "$INSTALL_ROOT/scripts/check-node.js" --check 2>&1) || {
  if [ "$JSON_MODE" -eq 1 ]; then printf '%s\n' "$CHECK_OUTPUT" >&2; else printf '%s\n\n' "$CHECK_OUTPUT"; fi
  emit_failure preflight NODE_VERSION_UNSUPPORTED "Node.js must be >=22.16.0 before installing Zy-Mail; found ${NODE_FOUND:-an unsupported version}. Pick a newer runtime, then re-run this installer." 20 "当前 Node.js 版本太旧（${NODE_FOUND:-无法识别}），暂时装不了 Zy-Mail。

下一步：升级到 Node.js 24 LTS 后重新运行 ./install.sh。已完成的配置可复用。"
}
# The verdict is a block of its own: the installer's own "正在安装…" line follows
# and reads as part of it without the blank line. Command substitution strips the
# trailing newlines the preflight already printed.
if [ "$JSON_MODE" -eq 0 ]; then printf '%s\n\n' "$CHECK_OUTPUT"; fi

if [ -z "$NPM_BIN" ] && npm_required; then
  emit_failure preflight NPM_MISSING "npm is required and is normally bundled with Node.js." 20 "没找到 npm（它通常随 Node.js 一起安装），暂时装不了 Zy-Mail。

下一步：打开 https://nodejs.org 重装 Node.js 24 LTS，再运行 ./install.sh。"
fi

if [ "$HAS_PACKAGE" -eq 0 ]; then
  EXPECTED_OFFLINE=$("$NODE_BIN" -e 'const fs = require("node:fs"); const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); process.stdout.write(`${p.name}-${p.version}-offline.tgz`);' "$INSTALL_ROOT/package.json")
  EXPECTED_PACKAGE=$("$NODE_BIN" -e 'const fs = require("node:fs"); const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); process.stdout.write(`${p.name}-${p.version}.tgz`);' "$INSTALL_ROOT/package.json")
  PACKAGE_PATH=""
  # Online npm tarball is preferred first; when npm or network is unavailable,
  # scripts/install.js automatically falls back to the sibling offline payload.
  # If only the offline payload is present, use it directly.
  for candidate in \
    "$INSTALL_ROOT/packages/$EXPECTED_PACKAGE" \
    "$INSTALL_ROOT/dist/$EXPECTED_PACKAGE" \
    "$INSTALL_ROOT/packages/$EXPECTED_OFFLINE" \
    "$INSTALL_ROOT/dist/$EXPECTED_OFFLINE" \
    "$INSTALL_ROOT/dist/offline/$EXPECTED_OFFLINE"
  do
    if [ -f "$candidate" ]; then PACKAGE_PATH=$candidate; break; fi
  done
  if [ -z "$PACKAGE_PATH" ]; then
    emit_failure install PACKAGE_INTEGRITY_FAILED "Bundled Zy-Mail package is missing; download a user release bundle." 21 "安装包里缺少 Zy-Mail 程序文件，很可能是解压不完整或只复制了单个文件。

下一步：重新下载完整安装包，解压到本机文件夹后运行 ./install.sh。"
  fi
  set -- --package "$PACKAGE_PATH" "$@"
fi

# The loader warns "no config yet, run onboard" before the installer's own
# onboarding asks for exactly that. Suppress the duplicate, not the wizard.
ZYMAIL_NO_CONFIG_WARNING=1
export ZYMAIL_NO_CONFIG_WARNING

# `node:sqlite` is behind a flag and announces itself as experimental on every
# process that loads it. That line lands in the middle of the first prompt, so
# the shipped entry points ask Node to keep the noise out of the user's
# terminal; developers running the CLI directly still see it.
exec "$NODE_BIN" --disable-warning=ExperimentalWarning "$INSTALL_ROOT/scripts/install.js" "$@"
