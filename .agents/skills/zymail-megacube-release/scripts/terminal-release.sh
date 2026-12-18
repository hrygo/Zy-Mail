#!/bin/sh
set -eu
umask 077

# Terminal helper for MegaCube development channel operations.
# Prompts interactively for ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD if absent from env without echoing to terminal or logs.

usage() {
  printf '%s\n' \
    'Usage: terminal-release.sh --mode stage|status|promote|verify|latest|deliver|rollback --release-root <absolute directory>' \
    '       stage: --version X.Y.Z --expected-dev W.Y.Z|absent' \
    '       status, promote, verify: use the version and original dev from staged.json' \
    '       verify an older four-package release: --version X.Y.Z --historical-four-pack' \
    '       latest, rollback: --env-file <latest environment> --authorize <accepted index SHA-256>' \
    '       deliver: --env-file <latest environment> --evidence <native write-readback receipt>' \
    '       stage, promote, verify: --key-id <id> or ZYMAIL_MEGACUBE_SIGNING_KEY_ID from the protected environment'
}

MODE=""
RELEASE_ROOT=""
VERSION=""
EXPECTED_DEV=""
KEY_ID="${ZYMAIL_MEGACUBE_SIGNING_KEY_ID:-}"
HISTORICAL_FOUR_PACK=""
ENV_FILE=""
AUTHORIZE=""
EVIDENCE=""

while [ "$#" -gt 0 ]; do
  if [ "$1" = --help ]; then
    usage
    exit 0
  fi
  if [ "$1" = --historical-four-pack ]; then
    HISTORICAL_FOUR_PACK=1
    shift
    continue
  fi
  if [ "$#" -lt 2 ]; then
    printf 'Missing value for %s\n' "$1" >&2
    exit 2
  fi
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --release-root) RELEASE_ROOT="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --expected-dev) EXPECTED_DEV="$2"; shift 2 ;;
    --key-id) KEY_ID="$2"; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --authorize) AUTHORIZE="$2"; shift 2 ;;
    --evidence) EVIDENCE="$2"; shift 2 ;;
    --launcher-base|--latest-launcher-build|--latest-launcher-directory|--latest-acceptance-directory)
      printf '%s\n' 'Prepare and verify the official latest release with scripts/release-private.js' >&2; exit 2 ;;
    *) printf 'Unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

case "$MODE" in
  stage|status|promote|verify|latest|deliver|rollback) ;;
  *) usage >&2; exit 2 ;;
esac

if [ -z "$RELEASE_ROOT" ]; then
  printf 'Expected --release-root\n' >&2
  exit 2
fi
case "$RELEASE_ROOT" in
  /*) ;;
  *) printf '%s\n' 'Expected an absolute --release-root path' >&2; exit 2 ;;
esac
if [ "$MODE" = stage ] && { [ -z "$VERSION" ] || [ -z "$EXPECTED_DEV" ]; }; then
  printf 'Expected --version and --expected-dev for stage\n' >&2
  exit 2
fi
if [ -n "$HISTORICAL_FOUR_PACK" ] && { [ "$MODE" != verify ] || [ -z "$VERSION" ]; }; then
  printf '%s\n' '--historical-four-pack requires --mode verify --version' >&2
  exit 2
fi
case "$MODE" in
  latest|rollback)
    if [ -z "$ENV_FILE" ] || [ -z "$AUTHORIZE" ] || [ -n "$EVIDENCE" ]; then
      printf '%s\n' 'Expected --env-file and --authorize for latest or rollback' >&2
      exit 2
    fi
    ;;
  deliver)
    if [ -z "$ENV_FILE" ] || [ -z "$EVIDENCE" ] || [ -n "$AUTHORIZE" ]; then
      printf '%s\n' 'Expected --env-file and --evidence for deliver' >&2
      exit 2
    fi
    ;;
  *)
    if [ -n "$ENV_FILE$AUTHORIZE$EVIDENCE" ]; then usage >&2; exit 2; fi
    ;;
esac

if { [ "$MODE" = stage ] || [ "$MODE" = promote ] || [ "$MODE" = verify ]; } && [ -z "$KEY_ID" ]; then
  DEFAULT_ENV_FILE="${ZYMAIL_MEGACUBE_ENV_FILE:-$HOME/.config/zymail/megacube-release.env}"
  if [ -f "$DEFAULT_ENV_FILE" ]; then
    KEY_ID=$(node -e '
      const fs = require("node:fs");
      for (const raw of fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/u)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq > 0 && line.slice(0, eq).trim() === "ZYMAIL_MEGACUBE_SIGNING_KEY_ID") {
          let v = line.slice(eq + 1).trim();
          if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) v = v.slice(1, -1);
          process.stdout.write(v);
          break;
        }
      }
    ' "$DEFAULT_ENV_FILE")
  fi
  if [ -z "$KEY_ID" ]; then
    printf '%s\n' 'Expected --key-id or ZYMAIL_MEGACUBE_SIGNING_KEY_ID in the protected environment' >&2
    exit 2
  fi
fi
REPO_ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../../../.." && pwd -P)
SCRIPT_DIR="$REPO_ROOT/.agents/skills/zymail-megacube-release/scripts"
CA_FILE="$RELEASE_ROOT/trust/ca.pem"
STAGED="$RELEASE_ROOT/staged.json"
PROOFS="$RELEASE_ROOT/native-proofs"

run_reader() (
  unset ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD ZYMAIL_MEGACUBE_READER_PASSWORD CREDENTIALS_DIRECTORY
  node "$SCRIPT_DIR/publish.mjs" --ca-file "$CA_FILE" "$@"
)

run_status() {
  set -- --status --staged-release "$STAGED" --acceptance-directory "$PROOFS" --directory "$RELEASE_ROOT/candidate"
  if [ -n "$VERSION" ]; then set -- "$@" --version "$VERSION"; fi
  if [ -n "$EXPECTED_DEV" ]; then set -- "$@" --expected-dev "$EXPECTED_DEV"; fi
  run_reader "$@"
}

if [ "$MODE" = status ]; then
  run_status
  exit
fi

if { [ "$MODE" = promote ] && { [ -e "$STAGED" ] || [ -z "$VERSION" ] || [ -z "$EXPECTED_DEV" ]; }; } ||
   { [ "$MODE" = verify ] && [ -z "$VERSION" ]; }; then
  if ! inspection=$(run_status); then
    printf '%s\n' "$inspection" >&2
    exit 1
  fi
  selection=$(printf '%s\n' "$inspection" | node -e '
    const {version, expected_dev, next_action, acceptance} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    console.log(version, expected_dev ?? "absent", next_action, acceptance.status);
  ')
  IFS=' ' read -r VERSION EXPECTED_DEV next_action acceptance_status <<EOF
$selection
EOF
  if [ "$MODE" = promote ]; then
    case "$next_action:$acceptance_status" in
      promote:accepted|verify:accepted) ;;
      *) printf '%s\n' "$inspection" >&2; exit 1 ;;
    esac
  fi
fi

if [ "$MODE" = deliver ]; then
  unset ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD ZYMAIL_MEGACUBE_READER_PASSWORD CREDENTIALS_DIRECTORY
  exec node "$REPO_ROOT/scripts/release-private.js" deliver --release-root "$RELEASE_ROOT" \
    --env-file "$ENV_FILE" --expected-index-tag latest --evidence "$EVIDENCE"
fi

if { [ "$MODE" = stage ] || [ "$MODE" = promote ] || [ "$MODE" = latest ] || [ "$MODE" = rollback ]; } && [ -z "${ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD:-}" ]; then
  DEFAULT_ENV_FILE="${ZYMAIL_MEGACUBE_ENV_FILE:-$HOME/.config/zymail/megacube-release.env}"
  if [ -f "$DEFAULT_ENV_FILE" ]; then
    ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD=$(node -e '
      const fs = require("node:fs");
      for (const raw of fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/u)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq > 0 && line.slice(0, eq).trim() === "ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD") {
          let v = line.slice(eq + 1).trim();
          if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) v = v.slice(1, -1);
          process.stdout.write(v);
          break;
        }
      }
    ' "$DEFAULT_ENV_FILE")
    if [ -n "$ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD" ]; then
      export ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD
    fi
  fi
fi

if { [ "$MODE" = stage ] || [ "$MODE" = promote ] || [ "$MODE" = latest ] || [ "$MODE" = rollback ]; } && [ -z "${ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD:-}" ]; then
  if [ ! -t 0 ]; then
    printf 'ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD is not set (checked %s) and stdin is not a TTY.\n' "${ZYMAIL_MEGACUBE_ENV_FILE:-$HOME/.config/zymail/megacube-release.env}" >&2
    exit 10
  fi
  printf 'Enter ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD: ' >&2
  tty_state=$(stty -g)
  trap 'stty "$tty_state"' 0
  trap 'exit 130' HUP INT TERM
  stty -echo
  IFS= read -r ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD || exit 10
  stty "$tty_state"
  trap - 0 HUP INT TERM
  printf '\n' >&2
  export ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD
fi

run_locked_publisher() {
  swift "$SCRIPT_DIR/macos-release.swift" "$@"
}

run_swift() {
  run_locked_publisher \
    --directory "$RELEASE_ROOT/candidate" \
    --version "$VERSION" \
    --key-id "$KEY_ID" \
    --public-key "$RELEASE_ROOT/trust/signing-public.pem" \
    --ca-file "$CA_FILE" \
    --launcher-directory "$RELEASE_ROOT/launcher-originals" \
    --launcher-readback-directory "$RELEASE_ROOT/launcher-readback" \
    "$@"
}

case "$MODE" in
  stage)
    pending=$(mktemp "$RELEASE_ROOT/staged.pending.XXXXXX")
    if run_swift --expected-dev "$EXPECTED_DEV" --stage-only > "$pending"; then
      mv "$pending" "$STAGED"
      cat "$STAGED"
    else
      stage_status=$?
      cat "$pending" >&2
      rm -f "$pending"
      exit "$stage_status"
    fi
    ;;
  promote)
    run_dir=$(mktemp -d "$RELEASE_ROOT/terminal-promotion.XXXXXX")
    if ! run_swift --expected-dev "$EXPECTED_DEV" --acceptance-directory "$PROOFS" > "$run_dir/promotion.json"; then
      cat "$run_dir/promotion.json" >&2
      exit 1
    fi
    printf 'Promotion receipt saved to %s\n' "$run_dir/promotion.json" >&2
    unset ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD
    if ! run_reader --read-dev > "$run_dir/public-readback.json"; then
      cat "$run_dir/public-readback.json" >&2
      exit 1
    fi
    if ! node -e '
      const {dev} = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      if (dev !== process.argv[2]) process.exit(1);
    ' "$run_dir/public-readback.json" "$VERSION"; then
      printf 'MEGACUBE_DEV_READBACK_FAILED\n' >&2
      cat "$run_dir/public-readback.json" >&2
      exit 1
    fi
    cat "$run_dir/promotion.json"
    ;;
  verify)
    if [ -n "$HISTORICAL_FOUR_PACK" ]; then set -- --historical-four-pack; else set --; fi
    run_swift --verify-only "$@"
    ;;
  latest|rollback)
    release_phase="$MODE"
    if [ "$MODE" = latest ]; then release_phase=promote; fi
    exec node "$REPO_ROOT/scripts/release-private.js" "$release_phase" --release-root "$RELEASE_ROOT" \
      --env-file "$ENV_FILE" --expected-index-tag latest --authorize "$AUTHORIZE"
    ;;
esac
