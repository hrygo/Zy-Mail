#!/bin/bash
# Test: simulate 500 synthetic emails without writing into the repository or a
# user's mailbox/vault.
set -euo pipefail

cd "$(dirname "$0")/.."

TEST_HOME="$(mktemp -d "${TMPDIR:-/tmp}/zymail-bulk-test.XXXXXX")"
export ZYMAIL_HOME="${TEST_HOME}/.zymail"
export BATCH="batch-test-bulk-$(date +%Y-%m-%dT%H-%M-%S)"
BATCH_DIR="${ZYMAIL_HOME}/data/inbox/${BATCH}"
trap 'rm -rf "$TEST_HOME"' EXIT INT TERM

mkdir -p "$BATCH_DIR"

echo "=== Generating 500 synthetic .eml files ==="

for i in $(seq 1 500); do
  if [ $((i % 50)) -eq 0 ]; then
    TO="Example User <user@example.invalid>"
    SUBJECT="P0 test message-${i}-action-needed"
  elif [ $((i % 10)) -eq 0 ]; then
    TO="Example Team <team@example.invalid>"
    SUBJECT="P1 watched-sender message-${i}"
  else
    TO="Example Team <team@example.invalid>"
    SUBJECT="Routine update-${i}"
  fi

  FROM="Test Sender ${i}<sender${i}@example.invalid>"
  MSGID="<synthetic-message-${i}@example.invalid>"

  cat > "${BATCH_DIR}/email-${i}.eml" << EMLEOF
From: ${FROM}
To: ${TO}
Subject: ${SUBJECT}
Date: Sat, 7 Jun 2026 10:00:00 +0800
Message-ID: ${MSGID}
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8

Synthetic test message #${i}.
This body contains no production mailbox data.
EMLEOF
done

echo "Created 500 .eml files in ${BATCH_DIR}"

node --input-type=module -e '
import { readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const home = process.env.ZYMAIL_HOME;
const batch = process.env.BATCH;
const dir = resolve(home, "data", "inbox", batch);
const emlFiles = readdirSync(dir).filter((file) => file.endsWith(".eml"));
const emails = emlFiles.map((file, index) => ({
  file,
  from: `Test Sender ${index + 1}<sender${index + 1}@example.invalid>`,
  to: (index + 1) % 50 === 0 ? "Example User <user@example.invalid>" : "Example Team <team@example.invalid>",
  cc: "",
  subject: file.replace(".eml", ""),
  date: "2026-06-07T10:00:00.000Z",
  text: "Synthetic test message body",
  attachments: [],
}));

const output = resolve(home, "data", `unread-${batch}.json`);
writeFileSync(output, JSON.stringify(emails, null, 2), "utf8");
console.log(`Wrote ${emails.length} synthetic messages to ${output}`);
'

echo ""
echo "=== Running local pipeline smoke test ==="
node scripts/pipeline/run-all.js --skip-fetch --date 2026-06-07 2>&1 || true

echo ""
echo "=== Verifying temporary SQLite ==="
node --input-type=module -e '
import { getDb, initSchema } from "./src/db/index.js";

const db = getDb();
initSchema(db);
console.log("DB state:");
console.log("  emails:", db.prepare("SELECT COUNT(*) as c FROM emails").get().c);
console.log("  classifications:", db.prepare("SELECT COUNT(*) as c FROM classifications").get().c);
console.log("  action_items:", db.prepare("SELECT COUNT(*) as c FROM action_items").get().c);
db.close();
'

echo ""
echo "=== Verifying temporary analysis output ==="
find "${ZYMAIL_HOME}/data/obsidian-output" -maxdepth 1 -type f -print 2>/dev/null || true

echo ""
echo "Temporary bulk-test data will be removed on exit."
